import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SURFACES,
  hasBinaryExtension,
  isValidArtifactName,
  isValidSegmentId,
  normalizeWorkspacePath,
  resolveGeminiHome,
  safeReadBoundedText,
  safeReaddir,
  safeResolveDirectFile,
  safeResolvePath,
  workspaceBasename,
  workspaceCompareKey,
} from './paths.mjs';
import { redactSecrets } from './redact.mjs';
import { peekTranscriptInfo, resolveTranscriptSources } from './transcript.mjs';

const MAX_PROJECT_JSON_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_JSON_BYTES = 16 * 1024 * 1024;
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;
const MAX_PBTXT_BYTES = 64 * 1024;
const MAX_METADATA_JSON_BYTES = 64 * 1024;

// Known non-session internal storage directories that can appear directly under brain/
const IGNORED_BRAIN_DIRS = new Set(['tempmediastorage']);

let cachedSqliteModule;

/**
 * Lazily load Node's built-in node:sqlite module (Node >= 22.5) without emitting
 * ExperimentalWarning noise on stderr. Returns null on older Node runtimes.
 */
async function loadNodeSqlite(env = process.env) {
  if (env?.AGY_DISABLE_SQLITE === '1') return null;
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;

  const origEmitWarning = process.emitWarning;
  process.emitWarning = function filteredEmitWarning(warning, ...args) {
    const msg = typeof warning === 'string' ? warning : warning?.message || '';
    const type = typeof args[0] === 'string' ? args[0] : args[0]?.type || warning?.name || '';
    if (type === 'ExperimentalWarning' && /SQLite/i.test(msg)) {
      return;
    }
    return origEmitWarning.call(this, warning, ...args);
  };

  try {
    const mod = await import('node:sqlite');
    cachedSqliteModule = typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    cachedSqliteModule = null;
  } finally {
    process.emitWarning = origEmitWarning;
  }

  return cachedSqliteModule;
}

function parseWorkspaceUrisColumn(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const list = [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string') {
            const n = normalizeWorkspacePath(item);
            if (n) list.push(n);
          }
        }
      }
    } catch {
      // ignore malformed JSON array
    }
  } else {
    const n = normalizeWorkspacePath(trimmed);
    if (n) list.push(n);
  }
  return dedupeWorkspaces(list);
}

/**
 * Freshness-first declarative reducer for merging two session metadata records
 * (e.g. SQLite summary DB + legacy JSON cache). The newer record wins conflicting fields;
 * the older record fills missing fields and contributes unioned workspace paths.
 */
function mergeSessionMeta(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;

  const existingMs = existing.updatedAt ? Date.parse(existing.updatedAt) : -1;
  const incomingMs = incoming.updatedAt ? Date.parse(incoming.updatedAt) : -1;
  const safeExistingMs = Number.isNaN(existingMs) ? -1 : existingMs;
  const safeIncomingMs = Number.isNaN(incomingMs) ? -1 : incomingMs;

  const [primary, secondary] = safeIncomingMs > safeExistingMs ? [incoming, existing] : [existing, incoming];

  return {
    title: primary.title || secondary.title || '',
    preview: primary.preview || secondary.preview || '',
    projectId: primary.projectId || secondary.projectId || '',
    workspacePaths: dedupeWorkspaces([
      ...(primary.workspacePaths || []),
      ...(secondary.workspacePaths || []),
    ]),
    updatedAt: pickLatestIso(existing.updatedAt, incoming.updatedAt),
    numSteps: primary.numSteps ?? secondary.numSteps ?? null,
    isInternal: Boolean(existing.isInternal || incoming.isInternal),
    agentName: primary.agentName || secondary.agentName || '',
    parentConversationId: primary.parentConversationId || secondary.parentConversationId || '',
    nestingDepth: Math.max(existing.nestingDepth || 0, incoming.nestingDepth || 0),
  };
}

/**
 * Open a confined SQLite database strictly without creating -wal/-shm sidecar files:
 * - Closed WAL DB (no -wal file, or 0-byte -wal with no -shm): open via ?immutable=1 (zero writes).
 * - Actively open live WAL DB (both -wal and -shm already exist): open { readOnly: true } to see fresh commits.
 * - Unclean non-empty -wal without -shm: skip rather than creating a new -shm file on disk.
 */
function openSqliteReadOnlyNoWrite(sqlite, geminiRealRoot, surfaceRealDir, dbRealPath) {
  const walResolved = safeResolveDirectFile(geminiRealRoot, surfaceRealDir, `${dbRealPath}-wal`);
  const shmResolved = safeResolveDirectFile(geminiRealRoot, surfaceRealDir, `${dbRealPath}-shm`);

  if (!walResolved || (walResolved.stat.size === 0 && !shmResolved)) {
    const uri = `${pathToFileURL(dbRealPath).href}?immutable=1`;
    return new sqlite.DatabaseSync(uri, { readOnly: true });
  }
  if (shmResolved) {
    return new sqlite.DatabaseSync(dbRealPath, { readOnly: true, timeout: 1000 });
  }
  return null;
}

/**
 * Read authoritative session metadata from <surface>/conversation_summaries.db (read-only).
 * Degrades cleanly if the DB does not exist, is locked/corrupt, or node:sqlite is unavailable.
 */
async function loadSqliteSummaries(geminiRealRoot, surfaceRealDir, convMeta, env = process.env) {
  const dbPath = path.join(surfaceRealDir, 'conversation_summaries.db');
  const resolved = safeResolveDirectFile(geminiRealRoot, surfaceRealDir, dbPath);
  if (!resolved) return;

  const sqlite = await loadNodeSqlite(env);
  if (!sqlite) return;

  let db = null;
  try {
    db = openSqliteReadOnlyNoWrite(sqlite, geminiRealRoot, surfaceRealDir, resolved.realPath);
    if (!db) return;
    const tableInfo = db.prepare('PRAGMA table_info(conversation_summaries)').all();
    if (!Array.isArray(tableInfo) || tableInfo.length === 0) return;

    const availableCols = new Set(tableInfo.map((c) => c?.name).filter(Boolean));
    if (!availableCols.has('conversation_id')) return;

    const wantedCols = [
      'conversation_id',
      'title',
      'preview',
      'step_count',
      'last_modified_time',
      'workspace_uris',
      'project_id',
      'agent_name',
      'parent_conversation_id',
      'nesting_depth',
    ].filter((c) => availableCols.has(c));

    const sql = `SELECT ${wantedCols.join(', ')} FROM conversation_summaries`;
    const rows = db.prepare(sql).all();
    for (const row of rows) {
      const cid = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
      if (!isValidSegmentId(cid)) continue;

      const sqliteEntry = {
        title: typeof row.title === 'string' ? row.title.trim() : '',
        preview: typeof row.preview === 'string' ? row.preview.trim() : '',
        projectId: typeof row.project_id === 'string' ? row.project_id.trim() : '',
        workspacePaths: parseWorkspaceUrisColumn(row.workspace_uris),
        updatedAt: toIsoTimestamp(row.last_modified_time),
        numSteps:
          typeof row.step_count === 'number' && Number.isFinite(row.step_count) ? row.step_count : null,
        isInternal: false,
        agentName: typeof row.agent_name === 'string' ? row.agent_name.trim() : '',
        parentConversationId:
          typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '',
        nestingDepth:
          typeof row.nesting_depth === 'number' && Number.isFinite(row.nesting_depth)
            ? row.nesting_depth
            : 0,
      };
      convMeta.set(cid, mergeSessionMeta(convMeta.get(cid), sqliteEntry));
    }
  } catch {
    // Degrade safely on unreadable, locked, or malformed SQLite files
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    }
  }
}

function toIsoTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Distinguish seconds vs milliseconds epoch
    const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : null;
    if (ms === null) return null;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      return toIsoTimestamp(Number(trimmed));
    }
    // Normalize SQLite datetime strings ("YYYY-MM-DD HH:MM:SS.ffffff+00:00") to ISO-8601
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
      ? trimmed.replace(' ', 'T')
      : trimmed;
    const d = new Date(normalized);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function pickLatestIso(...candidates) {
  let latestMs = -1;
  let latestIso = null;
  for (const c of candidates) {
    const iso = toIsoTimestamp(c);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (ms > latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
  }
  return latestIso;
}

function unescapePbtxtString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') {
        out += '\n';
        i++;
      } else if (next === 'r') {
        out += '\r';
        i++;
      } else if (next === 't') {
        out += '\t';
        i++;
      } else if (next === '"' || next === '\\' || next === "'") {
        out += next;
        i++;
      } else {
        out += next;
        i++;
      }
    } else {
      out += raw[i];
    }
  }
  return out;
}

/**
 * Recursively collect all folderUri strings from a project JSON object with depth & cycle guards.
 */
function collectFolderUris(node, outSet, seen = new WeakSet(), depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (seen.has(node)) return;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) {
      collectFolderUris(item, outSet, seen, depth + 1);
    }
    return;
  }

  for (const [key, val] of Object.entries(node)) {
    if ((key === 'folderUri' || key === 'workspaceUri' || key === 'workspacePath') && typeof val === 'string') {
      const norm = normalizeWorkspacePath(val);
      if (norm) outSet.add(norm);
    } else if (key === 'workspaceUris' || key === 'WorkspaceURIs' || key === 'workspacePaths') {
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string') {
            const norm = normalizeWorkspacePath(item);
            if (norm) outSet.add(norm);
          }
        }
      }
    } else if (val && typeof val === 'object') {
      collectFolderUris(val, outSet, seen, depth + 1);
    }
  }
}

function dedupeWorkspaces(paths) {
  const result = [];
  const seenKeys = new Set();
  for (const p of paths) {
    const norm = normalizeWorkspacePath(p);
    if (!norm) continue;
    const key = workspaceCompareKey(norm);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      result.push(norm);
    }
  }
  return result;
}

/**
 * Load configured projects from <geminiHome>/config/projects/*.json.
 */
function loadConfigProjects(geminiRealRoot) {
  const projectsById = new Map();
  const projectsDirPath = path.join(geminiRealRoot, 'config', 'projects');
  const { dirRealPath, entries } = safeReaddir(geminiRealRoot, geminiRealRoot, projectsDirPath);
  if (!dirRealPath) return projectsById;

  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    const candidate = path.join(dirRealPath, entry.name);
    const data = safeReadBoundedText(geminiRealRoot, dirRealPath, candidate, MAX_PROJECT_JSON_BYTES);
    if (!data) continue;

    let parsed;
    try {
      parsed = JSON.parse(data.text);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

    const fallbackId = entry.name.slice(0, -'.json'.length);
    const id = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : fallbackId;
    const name =
      typeof parsed.name === 'string' && parsed.name.trim()
        ? redactSecrets(parsed.name.trim()).slice(0, 200)
        : id;

    const uriSet = new Set();
    collectFolderUris(parsed, uriSet);

    projectsById.set(id, {
      id,
      name,
      source: 'config',
      isWorkspaceOnly: Boolean(parsed.isWorkspaceOnly),
      workspacePaths: dedupeWorkspaces(Array.from(uriSet)),
    });
  }

  return projectsById;
}

/**
 * Parse SQLite summary database, plain-text caches, and history.jsonl under a single surface directory.
 */
async function loadSurfaceMetadata(geminiRealRoot, surfaceRealDir, env = process.env) {
  const convMeta = new Map(); // conversationId -> summary entry
  const lastConvWorkspaces = new Map(); // conversationId -> Set<normalizedWorkspace>
  const historyByConv = new Map(); // conversationId -> { workspaces: Set, firstDisplay, latestTimestamp }
  const workspaceToProjectId = new Map(); // compareKey -> projectId

  // 0. conversation_summaries.db (Desktop App authoritative SQLite metadata)
  await loadSqliteSummaries(geminiRealRoot, surfaceRealDir, convMeta, env);

  const cacheDirPath = path.join(surfaceRealDir, 'cache');
  const cacheDir = safeResolvePath(geminiRealRoot, surfaceRealDir, cacheDirPath, {
    allowDirectory: true,
    allowFile: false,
  });

  if (cacheDir) {
    // 1. cache/conversation_metadata.json
    const metaFile = safeReadBoundedText(
      geminiRealRoot,
      cacheDir.realPath,
      path.join(cacheDir.realPath, 'conversation_metadata.json'),
      MAX_CACHE_JSON_BYTES
    );
    if (metaFile) {
      try {
        const parsed = JSON.parse(metaFile.text);
        const convObj =
          parsed && typeof parsed === 'object' && parsed.conversations && typeof parsed.conversations === 'object'
            ? parsed.conversations
            : null;
        if (convObj) {
          for (const [cid, entry] of Object.entries(convObj)) {
            if (!isValidSegmentId(cid) || !entry || typeof entry !== 'object') continue;
            const summary = entry.summary && typeof entry.summary === 'object' ? entry.summary : {};
            const workspaces = [];
            if (Array.isArray(summary.WorkspaceURIs)) {
              for (const u of summary.WorkspaceURIs) {
                const n = normalizeWorkspacePath(u);
                if (n) workspaces.push(n);
              }
            }
            const jsonEntry = {
              title: typeof summary.Title === 'string' ? summary.Title.trim() : '',
              preview: typeof summary.Preview === 'string' ? summary.Preview.trim() : '',
              projectId: typeof summary.ProjectID === 'string' ? summary.ProjectID.trim() : '',
              workspacePaths: dedupeWorkspaces(workspaces),
              updatedAt: pickLatestIso(summary.UpdatedAt, entry.last_modified_time),
              numSteps: typeof summary.NumSteps === 'number' ? summary.NumSteps : null,
              isInternal: Boolean(entry.is_internal || summary.Internal),
              agentName: '',
              parentConversationId: '',
              nestingDepth: 0,
            };
            convMeta.set(cid, mergeSessionMeta(convMeta.get(cid), jsonEntry));
          }
        }
      } catch {
        // ignore malformed cache JSON
      }
    }

    // 2. cache/last_conversations.json
    const lastConvFile = safeReadBoundedText(
      geminiRealRoot,
      cacheDir.realPath,
      path.join(cacheDir.realPath, 'last_conversations.json'),
      4 * 1024 * 1024
    );
    if (lastConvFile) {
      try {
        const parsed = JSON.parse(lastConvFile.text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [wsRaw, cid] of Object.entries(parsed)) {
            if (typeof cid !== 'string' || !isValidSegmentId(cid)) continue;
            const norm = normalizeWorkspacePath(wsRaw);
            if (!norm) continue;
            if (!lastConvWorkspaces.has(cid)) lastConvWorkspaces.set(cid, new Set());
            lastConvWorkspaces.get(cid).add(norm);
          }
        }
      } catch {
        // ignore malformed JSON
      }
    }

    // 3. cache/projects.json (optional workspace -> project map)
    const projCacheFile = safeReadBoundedText(
      geminiRealRoot,
      cacheDir.realPath,
      path.join(cacheDir.realPath, 'projects.json'),
      4 * 1024 * 1024
    );
    if (projCacheFile) {
      try {
        const parsed = JSON.parse(projCacheFile.text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, val] of Object.entries(parsed)) {
            const normKey = normalizeWorkspacePath(key);
            if (normKey && typeof val === 'string' && val.trim()) {
              workspaceToProjectId.set(workspaceCompareKey(normKey), val.trim());
            } else if (normKey && val && typeof val === 'object' && typeof val.id === 'string') {
              workspaceToProjectId.set(workspaceCompareKey(normKey), val.id.trim());
            }
          }
        }
      } catch {
        // ignore malformed JSON
      }
    }
  }

  // 4. history.jsonl (CLI history)
  const historyFile = safeReadBoundedText(
    geminiRealRoot,
    surfaceRealDir,
    path.join(surfaceRealDir, 'history.jsonl'),
    MAX_HISTORY_BYTES
  );
  if (historyFile) {
    const lines = historyFile.text.split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      const cid = typeof obj.conversationId === 'string' ? obj.conversationId.trim() : '';
      if (!isValidSegmentId(cid)) continue;

      let rec = historyByConv.get(cid);
      if (!rec) {
        rec = { workspaces: new Set(), firstDisplay: '', latestTimestamp: null };
        historyByConv.set(cid, rec);
      }
      if (typeof obj.workspace === 'string') {
        const norm = normalizeWorkspacePath(obj.workspace);
        if (norm) rec.workspaces.add(norm);
      }
      if (!rec.firstDisplay && typeof obj.display === 'string' && obj.display.trim()) {
        rec.firstDisplay = obj.display.trim();
      }
      const ts = toIsoTimestamp(obj.timestamp);
      if (ts && (!rec.latestTimestamp || ts > rec.latestTimestamp)) {
        rec.latestTimestamp = ts;
      }
    }
  }

  // 5. annotations dir (for lazy .pbtxt title reads)
  const annotationsDir = safeResolvePath(
    geminiRealRoot,
    surfaceRealDir,
    path.join(surfaceRealDir, 'annotations'),
    { allowDirectory: true, allowFile: false }
  );

  return {
    convMeta,
    lastConvWorkspaces,
    historyByConv,
    workspaceToProjectId,
    annotationsRealDir: annotationsDir?.realPath || null,
  };
}

function readAnnotationInfo(geminiRealRoot, annotationsRealDir, conversationId) {
  if (!annotationsRealDir || !isValidSegmentId(conversationId)) {
    return { title: '', archived: false };
  }
  const pbtxtPath = path.join(annotationsRealDir, `${conversationId}.pbtxt`);
  const data = safeReadBoundedText(geminiRealRoot, annotationsRealDir, pbtxtPath, MAX_PBTXT_BYTES);
  if (!data) return { title: '', archived: false };
  const match = /(?:^|\s)title:\s*"((?:[^"\\]|\\.)*)"/m.exec(data.text);
  const title = match ? unescapePbtxtString(match[1]).trim() : '';
  const archived = /\barchived:\s*true\b/.test(data.text);
  return { title, archived };
}

/**
 * List direct artifacts inside a session brain directory (excluding system/metadata/resolved/sensitive files).
 */
export function listSessionArtifacts(geminiRealRoot, sessionRealDir, { includeMetadata = true } = {}) {
  const { dirRealPath, entries } = safeReaddir(geminiRealRoot, sessionRealDir, sessionRealDir);
  if (!dirRealPath || entries.length === 0) return [];

  const artifacts = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!isValidArtifactName(entry.name)) continue;
    const candidate = path.join(dirRealPath, entry.name);
    const resolved = safeResolveDirectFile(geminiRealRoot, sessionRealDir, candidate);
    if (!resolved) continue;

    let artifactType = null;
    let summary = null;
    let updatedAt = toIsoTimestamp(resolved.stat.mtimeMs);
    let userFacing = null;

    if (includeMetadata) {
      const sidecarPath = path.join(dirRealPath, `${entry.name}.metadata.json`);
      const sidecarResolved = safeResolveDirectFile(geminiRealRoot, sessionRealDir, sidecarPath);
      const sidecarData = sidecarResolved
        ? safeReadBoundedText(geminiRealRoot, sessionRealDir, sidecarResolved.realPath, MAX_METADATA_JSON_BYTES)
        : null;
      if (sidecarData) {
        try {
          const meta = JSON.parse(sidecarData.text);
          if (meta && typeof meta === 'object') {
            if (typeof meta.artifactType === 'string' && meta.artifactType.trim()) {
              const cleanType = redactSecrets(meta.artifactType.trim());
              artifactType = cleanType.length > 128 ? `${cleanType.slice(0, 125)}...` : cleanType;
            }
            if (typeof meta.summary === 'string' && meta.summary.trim()) {
              const cleanSummary = redactSecrets(meta.summary.trim());
              summary = cleanSummary.length > 400 ? `${cleanSummary.slice(0, 397)}...` : cleanSummary;
            }
            if (meta.updatedAt) {
              updatedAt = pickLatestIso(meta.updatedAt, updatedAt);
            }
            if (typeof meta.userFacing === 'boolean') {
              userFacing = meta.userFacing;
            }
          }
        } catch {
          // ignore malformed metadata sidecar
        }
      }
    }

    artifacts.push({
      name: entry.name,
      realPath: resolved.realPath,
      sizeBytes: resolved.stat.size,
      updatedAt,
      artifactType,
      summary,
      userFacing,
      isBinary: hasBinaryExtension(entry.name),
    });
  }

  artifacts.sort((a, b) => {
    const tA = a.updatedAt || '';
    const tB = b.updatedAt || '';
    if (tA !== tB) return tB.localeCompare(tA);
    return a.name.localeCompare(b.name);
  });

  return artifacts;
}

function makeInferredProjectId(compareKey) {
  const hash = crypto.createHash('sha256').update(compareKey).digest('hex').slice(0, 12);
  return `inferred-${hash}`;
}

/**
 * Match a session's workspace paths against configured projects (exact match, then longest prefix).
 */
function matchWorkspaceToConfigProject(workspacePaths, configProjects, extraWorkspaceMap) {
  if (!workspacePaths || workspacePaths.length === 0) return null;

  // Build exact and prefix lookup from config projects
  const wsEntries = [];
  for (const proj of configProjects.values()) {
    for (const wp of proj.workspacePaths) {
      wsEntries.push({
        projectId: proj.id,
        key: workspaceCompareKey(wp),
      });
    }
  }

  // 1. Exact workspace match
  for (const ws of workspacePaths) {
    const key = workspaceCompareKey(ws);
    for (const entry of wsEntries) {
      if (entry.key === key) return entry.projectId;
    }
    if (extraWorkspaceMap.has(key)) {
      const mappedId = extraWorkspaceMap.get(key);
      if (configProjects.has(mappedId)) return mappedId;
    }
  }

  // 2. Longest directory prefix match (session inside a subfolder of a configured project)
  let bestProjectId = null;
  let bestLen = -1;
  for (const ws of workspacePaths) {
    const key = workspaceCompareKey(ws);
    for (const entry of wsEntries) {
      if (!entry.key) continue;
      const prefix = entry.key.endsWith('/') ? entry.key : `${entry.key}/`;
      if (key.startsWith(prefix) && entry.key.length > bestLen) {
        bestLen = entry.key.length;
        bestProjectId = entry.projectId;
      }
    }
  }

  return bestProjectId;
}

function cleanTitle(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const singleLine = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  return singleLine.length > 200 ? `${singleLine.slice(0, 197)}...` : singleLine;
}

/**
 * Discover all local Antigravity projects and sessions under geminiHome.
 */
export async function discoverWorkspaceState({
  env = process.env,
  surfaceFilter = 'all',
  includeInternal = false,
} = {}) {
  const { configuredPath, realRoot: geminiRealRoot } = resolveGeminiHome(env);
  if (!geminiRealRoot) {
    return {
      geminiHomeConfigured: configuredPath,
      geminiHomeExists: false,
      geminiRealRoot: null,
      projects: [],
      sessions: [],
      unassignedSessionCount: 0,
    };
  }

  const configProjects = loadConfigProjects(geminiRealRoot);
  const extraWorkspaceToProjectId = new Map();
  const rawSessions = [];
  const visitedSessionDirs = new Set();

  const targetSurfaces =
    surfaceFilter && surfaceFilter !== 'all'
      ? SURFACES.filter((s) => s.name === surfaceFilter)
      : SURFACES;

  for (const surface of targetSurfaces) {
    const surfacePath = path.join(geminiRealRoot, surface.dirName);
    const surfaceResolved = safeResolvePath(geminiRealRoot, geminiRealRoot, surfacePath, {
      allowDirectory: true,
      allowFile: false,
    });
    if (!surfaceResolved) continue;

    const surfaceRealDir = surfaceResolved.realPath;
    const meta = await loadSurfaceMetadata(geminiRealRoot, surfaceRealDir, env);
    for (const [k, v] of meta.workspaceToProjectId.entries()) {
      if (!extraWorkspaceToProjectId.has(k)) {
        extraWorkspaceToProjectId.set(k, v);
      }
    }

    const brainDirPath = path.join(surfaceRealDir, 'brain');
    const { dirRealPath: brainRealDir, entries: brainEntries } = safeReaddir(
      geminiRealRoot,
      surfaceRealDir,
      brainDirPath
    );
    if (!brainRealDir) continue;

    for (const entry of brainEntries) {
      if (!entry.isDirectory()) continue;
      if (IGNORED_BRAIN_DIRS.has(entry.name.toLowerCase())) continue;
      if (!isValidSegmentId(entry.name)) continue;
      const conversationId = entry.name;
      const candidateDir = path.join(brainRealDir, conversationId);
      const sessionResolved = safeResolvePath(geminiRealRoot, brainRealDir, candidateDir, {
        allowDirectory: true,
        allowFile: false,
      });
      if (!sessionResolved) continue;

      const dedupKey = `${surface.name}:${sessionResolved.realPath}`;
      if (visitedSessionDirs.has(dedupKey)) continue;
      visitedSessionDirs.add(dedupKey);

      const sessionRealDir = sessionResolved.realPath;
      const convMetaEntry = meta.convMeta.get(conversationId) || null;
      const agentName = cleanTitle(convMetaEntry?.agentName || '') || null;
      const parentConversationId =
        typeof convMetaEntry?.parentConversationId === 'string' &&
        isValidSegmentId(convMetaEntry.parentConversationId)
          ? convMetaEntry.parentConversationId
          : null;
      const isSubagent = Boolean(
        agentName || parentConversationId || (convMetaEntry?.nestingDepth || 0) > 0
      );
      const isInternal = Boolean(convMetaEntry?.isInternal || isSubagent);
      if (isInternal && !includeInternal) continue;

      const histEntry = meta.historyByConv.get(conversationId) || null;
      const lastConvWs = meta.lastConvWorkspaces.get(conversationId) || null;

      const sources = resolveTranscriptSources(geminiRealRoot, sessionRealDir);
      const artifacts = listSessionArtifacts(geminiRealRoot, sessionRealDir, {
        includeMetadata: false,
      });

      const workspaceCandidates = [];
      if (convMetaEntry?.workspacePaths) workspaceCandidates.push(...convMetaEntry.workspacePaths);
      if (histEntry?.workspaces) workspaceCandidates.push(...histEntry.workspaces);
      if (lastConvWs) workspaceCandidates.push(...lastConvWs);

      const annotation = readAnnotationInfo(geminiRealRoot, meta.annotationsRealDir, conversationId);
      let title =
        cleanTitle(convMetaEntry?.title) ||
        cleanTitle(annotation.title) ||
        cleanTitle(convMetaEntry?.preview) ||
        cleanTitle(histEntry?.firstDisplay);

      let peeked = null;
      if ((!title || workspaceCandidates.length === 0) && sources.fastSource) {
        peeked = await peekTranscriptInfo(sources.fastSource);
        if (!title && peeked.firstUserPrompt) {
          title = cleanTitle(peeked.firstUserPrompt);
        }
        if (workspaceCandidates.length === 0 && peeked.workspaceHints.length > 0) {
          workspaceCandidates.push(...peeked.workspaceHints);
        }
      }

      if (!title && agentName) {
        title = `[subagent: ${agentName}]`;
      }

      const workspacePaths = dedupeWorkspaces(workspaceCandidates);
      const updatedAt =
        pickLatestIso(
          convMetaEntry?.updatedAt,
          histEntry?.latestTimestamp,
          sources.latestMtimeMs || null
        ) ||
        pickLatestIso(sessionResolved.stat.mtimeMs, peeked?.firstTimestamp || null);

      rawSessions.push({
        conversationId,
        title: title || '(untitled session)',
        surface: surface.name,
        sessionRealDir,
        sources,
        rawProjectId: convMetaEntry?.projectId || '',
        workspacePaths,
        updatedAt,
        artifactCount: artifacts.length,
        sizeBytes: sources.sizeBytes,
        numSteps: convMetaEntry?.numSteps ?? null,
        isInternal,
        isSubagent,
        agentName,
        parentConversationId,
        archived: annotation.archived,
      });
    }
  }

  // Assemble unified project map (config projects + inferred projects)
  const projectsById = new Map();
  for (const proj of configProjects.values()) {
    projectsById.set(proj.id, {
      id: proj.id,
      name: proj.name,
      source: 'config',
      workspacePaths: [...proj.workspacePaths],
      sessionCount: 0,
      surfacesSet: new Set(),
      lastActiveAt: null,
    });
  }

  const inferredByCompareKey = new Map();
  let unassignedSessionCount = 0;

  for (const session of rawSessions) {
    let assignedId = null;

    if (session.rawProjectId && projectsById.has(session.rawProjectId)) {
      assignedId = session.rawProjectId;
    } else {
      assignedId = matchWorkspaceToConfigProject(
        session.workspacePaths,
        configProjects,
        extraWorkspaceToProjectId
      );
    }

    if (!assignedId && session.workspacePaths.length > 0) {
      const primaryWs = session.workspacePaths[0];
      const key = workspaceCompareKey(primaryWs);
      let inferred = inferredByCompareKey.get(key);
      if (!inferred) {
        const inferredId = makeInferredProjectId(key);
        inferred = {
          id: inferredId,
          name: redactSecrets(workspaceBasename(primaryWs)).slice(0, 200),
          source: 'inferred',
          workspacePaths: [primaryWs],
          sessionCount: 0,
          surfacesSet: new Set(),
          lastActiveAt: null,
        };
        inferredByCompareKey.set(key, inferred);
        projectsById.set(inferredId, inferred);
      }
      assignedId = inferred.id;
    }

    if (assignedId) {
      const proj = projectsById.get(assignedId);
      session.project = proj.id;
      session.projectName = proj.name;
      proj.sessionCount++;
      proj.surfacesSet.add(session.surface);
      proj.lastActiveAt = pickLatestIso(proj.lastActiveAt, session.updatedAt);
    } else {
      session.project = null;
      session.projectName = null;
      unassignedSessionCount++;
    }
  }

  const projects = Array.from(projectsById.values())
    .map((p) => ({
      id: p.id,
      name: p.name,
      source: p.source,
      workspacePaths: p.workspacePaths,
      sessionCount: p.sessionCount,
      surfaces: Array.from(p.surfacesSet).sort(),
      lastActiveAt: p.lastActiveAt,
    }))
    .sort((a, b) => {
      const tA = a.lastActiveAt || '';
      const tB = b.lastActiveAt || '';
      if (tA !== tB) return tB.localeCompare(tA);
      if (a.sessionCount !== b.sessionCount) return b.sessionCount - a.sessionCount;
      return a.name.localeCompare(b.name);
    });

  rawSessions.sort((a, b) => {
    const tA = a.updatedAt || '';
    const tB = b.updatedAt || '';
    if (tA !== tB) return tB.localeCompare(tA);
    return a.conversationId.localeCompare(b.conversationId);
  });

  return {
    geminiHomeConfigured: configuredPath,
    geminiHomeExists: true,
    geminiRealRoot,
    projects,
    sessions: rawSessions,
    unassignedSessionCount,
  };
}

/**
 * Filter projects by user-supplied project query (ID, name, workspace path, or substring fallback).
 */
export function resolveMatchingProjects(projects, projectQuery) {
  if (!projectQuery || typeof projectQuery !== 'string' || !projectQuery.trim()) {
    return projects;
  }
  const q = projectQuery.trim();
  const qLower = q.toLowerCase();
  const normPath = normalizeWorkspacePath(q);
  const normKey = normPath ? workspaceCompareKey(normPath) : '';

  // 1. Exact ID or exact case-insensitive name or exact workspace path
  const exact = projects.filter((p) => {
    if (p.id.toLowerCase() === qLower) return true;
    if (p.name.toLowerCase() === qLower) return true;
    if (normKey && p.workspacePaths.some((wp) => workspaceCompareKey(wp) === normKey)) return true;
    return false;
  });
  if (exact.length > 0) return exact;

  // 2. Substring fallback on name or workspace paths
  return projects.filter((p) => {
    if (p.name.toLowerCase().includes(qLower)) return true;
    if (p.workspacePaths.some((wp) => wp.toLowerCase().includes(qLower))) return true;
    return false;
  });
}

/**
 * Locate a single session by conversationId (and optional surface).
 */
export async function findSessionById(conversationId, { surface = null, env = process.env } = {}) {
  if (!isValidSegmentId(conversationId)) {
    return { error: 'Invalid conversationId: must be a safe single path segment without traversal or special characters.' };
  }
  const state = await discoverWorkspaceState({
    env,
    surfaceFilter: surface || 'all',
    includeInternal: true,
  });
  if (!state.geminiHomeExists) {
    return { error: 'Local ~/.gemini directory not found.' };
  }

  const matches = state.sessions.filter((s) => s.conversationId === conversationId);
  if (matches.length === 0) {
    return { error: `Session not found: ${conversationId}` };
  }
  if (matches.length > 1 && !surface) {
    // Return most recently updated match and indicate other surfaces
    return {
      session: matches[0],
      geminiRealRoot: state.geminiRealRoot,
      otherSurfaces: matches.slice(1).map((m) => m.surface),
    };
  }
  return {
    session: matches[0],
    geminiRealRoot: state.geminiRealRoot,
    otherSurfaces: [],
  };
}
