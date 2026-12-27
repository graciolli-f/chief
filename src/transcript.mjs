import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { jsonLength, trimStringToJsonBudget } from './budget.mjs';
import { looksBinaryBuffer, normalizeWorkspacePath, safeReaddir, safeResolvePath } from './paths.mjs';
import {
  PEM_BEGIN_RE,
  PEM_END_RE,
  redactObjectStrings,
  redactSecrets,
} from './redact.mjs';

export const DEFAULT_MAX_LINE_BYTES = 512 * 1024; // 512 KiB cap per JSONL line
export const DEFAULT_MAX_SCAN_BYTES = 256 * 1024 * 1024; // 256 MiB safety cap per file

const CHUNK_FILE_RE = /^(\d+)\.jsonl$/;
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const METADATA_BLOCK_RE =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)>/gi;

const BOOKKEEPING_TYPES = new Set([
  'SYSTEM_MESSAGE',
  'CONVERSATION_HISTORY',
  'CHECKPOINT',
]);

const TOOL_RESULT_TYPES = new Set([
  'GENERIC',
  'RUN_COMMAND',
  'VIEW_FILE',
  'LIST_DIRECTORY',
  'GREP_SEARCH',
  'SEARCH_WEB',
  'CODE_ACTION',
  'FIND_BY_NAME',
  'VIEW_FILE_OUTLINE',
  'VIEW_CODE_ITEM',
  'WRITE_TO_FILE',
  'REPLACE_FILE_CONTENT',
  'MULTI_REPLACE_FILE_CONTENT',
  'COMMAND_STATUS',
  'READ_URL_CONTENT',
  'BROWSER_SUBAGENT',
  'MCP_TOOL_RESULT',
]);

/**
 * List numeric chunk files under a confined chunks/<variant> directory in numeric order.
 */
function listChunkFiles(geminiRealRoot, sessionRealDir, chunkDirPath) {
  const { dirRealPath, entries } = safeReaddir(geminiRealRoot, sessionRealDir, chunkDirPath);
  if (!dirRealPath || entries.length === 0) return { files: [], totalBytes: 0 };

  const numbered = [];
  for (const entry of entries) {
    const match = CHUNK_FILE_RE.exec(entry.name);
    if (!match) continue;
    const candidate = path.join(dirRealPath, entry.name);
    const resolved = safeResolvePath(geminiRealRoot, sessionRealDir, candidate, {
      allowDirectory: false,
      allowFile: true,
    });
    if (!resolved) continue;
    numbered.push({
      index: Number.parseInt(match[1], 10),
      realPath: resolved.realPath,
      size: resolved.stat.size,
      mtimeMs: resolved.stat.mtimeMs,
    });
  }

  numbered.sort((a, b) => a.index - b.index);
  let totalBytes = 0;
  let latestMtimeMs = 0;
  for (const item of numbered) {
    totalBytes += item.size;
    if (item.mtimeMs > latestMtimeMs) latestMtimeMs = item.mtimeMs;
  }

  return {
    files: numbered.map((item) => item.realPath),
    totalBytes,
    latestMtimeMs,
  };
}

/**
 * Resolve transcript file sources inside brain/<conversationId>/.system_generated/logs/.
 */
export function resolveTranscriptSources(geminiRealRoot, sessionRealDir) {
  const logsDirPath = path.join(sessionRealDir, '.system_generated', 'logs');
  const logsDir = safeResolvePath(geminiRealRoot, sessionRealDir, logsDirPath, {
    allowDirectory: true,
    allowFile: false,
  });

  if (!logsDir) {
    return {
      fullSource: null,
      fastSource: null,
      sizeBytes: 0,
      latestMtimeMs: 0,
    };
  }

  const rawFullFile = safeResolvePath(
    geminiRealRoot,
    sessionRealDir,
    path.join(logsDir.realPath, 'transcript_full.jsonl')
  );
  const rawCompactFile = safeResolvePath(
    geminiRealRoot,
    sessionRealDir,
    path.join(logsDir.realPath, 'transcript.jsonl')
  );
  const fullFile = rawFullFile && rawFullFile.stat.size > 0 ? rawFullFile : null;
  const compactFile = rawCompactFile && rawCompactFile.stat.size > 0 ? rawCompactFile : null;

  let fullSource = null;
  let fastSource = null;

  if (fullFile && compactFile) {
    // Prefer transcript_full.jsonl unless transcript.jsonl is strictly larger (compaction edge case).
    const preferCompactForFull = compactFile.stat.size > fullFile.stat.size;
    const chosenFull = preferCompactForFull ? compactFile : fullFile;
    fullSource = {
      files: [chosenFull.realPath],
      totalBytes: chosenFull.stat.size,
      latestMtimeMs: chosenFull.stat.mtimeMs,
      isCompact: preferCompactForFull,
      isChunked: false,
    };
    const chosenFast = compactFile.stat.size > 0 ? compactFile : fullFile;
    fastSource = {
      files: [chosenFast.realPath],
      totalBytes: chosenFast.stat.size,
      latestMtimeMs: chosenFast.stat.mtimeMs,
      isCompact: chosenFast === compactFile,
      isChunked: false,
    };
  } else if (fullFile) {
    fullSource = {
      files: [fullFile.realPath],
      totalBytes: fullFile.stat.size,
      latestMtimeMs: fullFile.stat.mtimeMs,
      isCompact: false,
      isChunked: false,
    };
    fastSource = fullSource;
  } else if (compactFile) {
    fullSource = {
      files: [compactFile.realPath],
      totalBytes: compactFile.stat.size,
      latestMtimeMs: compactFile.stat.mtimeMs,
      isCompact: true,
      isChunked: false,
    };
    fastSource = fullSource;
  } else {
    // Chunked fallback
    const chunkFull = listChunkFiles(
      geminiRealRoot,
      sessionRealDir,
      path.join(logsDir.realPath, 'chunks', 'transcript_full')
    );
    const chunkCompact = listChunkFiles(
      geminiRealRoot,
      sessionRealDir,
      path.join(logsDir.realPath, 'chunks', 'transcript')
    );

    if (chunkFull.files.length > 0) {
      fullSource = {
        files: chunkFull.files,
        totalBytes: chunkFull.totalBytes,
        latestMtimeMs: chunkFull.latestMtimeMs,
        isCompact: false,
        isChunked: true,
      };
    } else if (chunkCompact.files.length > 0) {
      fullSource = {
        files: chunkCompact.files,
        totalBytes: chunkCompact.totalBytes,
        latestMtimeMs: chunkCompact.latestMtimeMs,
        isCompact: true,
        isChunked: true,
      };
    }

    if (chunkCompact.files.length > 0) {
      fastSource = {
        files: chunkCompact.files,
        totalBytes: chunkCompact.totalBytes,
        latestMtimeMs: chunkCompact.latestMtimeMs,
        isCompact: true,
        isChunked: true,
      };
    } else {
      fastSource = fullSource;
    }
  }

  const sizeBytes = Math.max(fullSource?.totalBytes || 0, fastSource?.totalBytes || 0);
  const latestMtimeMs = Math.max(fullSource?.latestMtimeMs || 0, fastSource?.latestMtimeMs || 0);

  return { fullSource, fastSource, sizeBytes, latestMtimeMs };
}

/**
 * Stream lines sequentially across one or more files (seamlessly stitching chunk boundaries).
 * Caps per-line memory at maxLineBytes so a 50MB single line cannot OOM the process.
 */
export async function streamBoundedLines(
  filePaths,
  onLine,
  {
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxTotalBytes = DEFAULT_MAX_SCAN_BYTES,
    onOverflowChunk = null,
  } = {}
) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { totalBytesRead: 0, totalLines: 0, stoppedEarly: false, hitByteCap: false };
  }

  let totalBytesRead = 0;
  let lineIndex = 0;
  let lineChunks = [];
  let lineBufferedBytes = 0;
  let lineTotalBytes = 0;
  let lineOversized = false;
  let stoppedEarly = false;
  let hitByteCap = false;

  async function flushCurrentLine(fromNewline) {
    if (!fromNewline && lineTotalBytes === 0 && lineChunks.length === 0) return true;
    let buf =
      lineChunks.length === 0
        ? Buffer.alloc(0)
        : lineChunks.length === 1
          ? lineChunks[0]
          : Buffer.concat(lineChunks, lineBufferedBytes);
    // Strip trailing CR if CRLF
    if (!lineOversized && buf.length > 0 && buf[buf.length - 1] === 0x0d) {
      buf = buf.subarray(0, buf.length - 1);
    }
    const text = buf.toString('utf8');
    const info = {
      lineIndex,
      text,
      oversized: lineOversized,
      byteLength: lineTotalBytes,
    };
    lineIndex++;
    lineChunks = [];
    lineBufferedBytes = 0;
    lineTotalBytes = 0;
    lineOversized = false;

    const keepGoing = await onLine(info);
    if (keepGoing === false) {
      stoppedEarly = true;
      return false;
    }
    return true;
  }

  function appendSegment(seg) {
    if (seg.length === 0) return;
    lineTotalBytes += seg.length;
    if (!lineOversized) {
      if (lineBufferedBytes + seg.length <= maxLineBytes) {
        lineChunks.push(seg);
        lineBufferedBytes += seg.length;
      } else {
        const remaining = maxLineBytes - lineBufferedBytes;
        if (remaining > 0) {
          lineChunks.push(seg.subarray(0, remaining));
          lineBufferedBytes += remaining;
        }
        lineOversized = true;
        if (onOverflowChunk) {
          const overflowPart = remaining > 0 ? seg.subarray(remaining) : seg;
          const prefixBuf =
            lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBufferedBytes);
          onOverflowChunk(overflowPart, lineIndex, { isFirstOverflow: true, prefixBuf });
        }
      }
    } else if (onOverflowChunk) {
      onOverflowChunk(seg, lineIndex, { isFirstOverflow: false, prefixBuf: null });
    }
  }

  outer: for (const filePath of filePaths) {
    let stream;
    try {
      stream = fs.createReadStream(filePath, { highWaterMark: 64 * 1024 });
    } catch {
      continue;
    }

    try {
      for await (const rawChunk of stream) {
        let chunk = rawChunk;
        if (totalBytesRead + chunk.length > maxTotalBytes) {
          const allowed = maxTotalBytes - totalBytesRead;
          if (allowed <= 0) {
            hitByteCap = true;
            stream.destroy();
            break outer;
          }
          chunk = chunk.subarray(0, allowed);
          hitByteCap = true;
        }
        totalBytesRead += chunk.length;

        let start = 0;
        while (start < chunk.length) {
          const nlPos = chunk.indexOf(0x0a, start);
          if (nlPos === -1) {
            appendSegment(chunk.subarray(start));
            break;
          }
          appendSegment(chunk.subarray(start, nlPos));
          const ok = await flushCurrentLine(true);
          if (!ok) {
            stream.destroy();
            break outer;
          }
          start = nlPos + 1;
        }

        if (hitByteCap) {
          stream.destroy();
          break outer;
        }
      }
    } catch {
      // Unreadable/truncated stream error: degrade safely without crashing
      if (stream && !stream.destroyed) {
        stream.destroy();
      }
    }
  }

  if (!stoppedEarly && (lineTotalBytes > 0 || lineChunks.length > 0)) {
    await flushCurrentLine(false);
  }

  return {
    totalBytesRead,
    totalLines: lineIndex,
    stoppedEarly,
    hitByteCap,
  };
}

/**
 * Unwrap <USER_REQUEST>...</USER_REQUEST> and strip metadata tags from USER_INPUT content.
 */
export function extractUserRequestText(rawContent) {
  if (typeof rawContent !== 'string') return '';
  const match = USER_REQUEST_RE.exec(rawContent);
  if (match) {
    return match[1].trim();
  }
  return rawContent.replace(METADATA_BLOCK_RE, '').trim();
}

const INTERNAL_SESSION_PATH_RE =
  /(?:^|\/)(?:\.system_generated|antigravity(?:-(?:cli|ide))?\/brain)(?:\/|$)/i;

const NON_WORKSPACE_FILE_EXT_RE =
  /\.(?:txt|log|jsonl|json|md|pbtxt|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|c|cc|cpp|h|hpp|html|htm|css|scss|svg|png|jpg|jpeg|gif|webp|pdf|db|sqlite|sqlite3|sh|bash|zsh|yml|yaml|toml|xml|csv|lock)$/i;

/**
 * Filter out obvious non-workspace paths when inferring workspaces from transcript text
 * (e.g. internal Antigravity brain/.system_generated artifacts or individual source/log files).
 */
export function isPlausibleWorkspaceHint(candidate) {
  const norm = normalizeWorkspacePath(candidate);
  if (!norm) return false;
  if (INTERNAL_SESSION_PATH_RE.test(norm)) return false;
  if (NON_WORKSPACE_FILE_EXT_RE.test(norm)) return false;
  // Reject mangled escaped-newline fragments like "...output.txt./n/nHere"
  if (/\.[a-z0-9]{1,8}\.?\/n(?:\/n|$)/i.test(norm)) return false;
  return true;
}

/**
 * Extract best-effort workspace path hints from structured system/user metadata text.
 * Excludes untrusted <USER_REQUEST> bodies and prioritizes explicit metadata blocks.
 */
export function extractWorkspaceHintsFromText(rawContent) {
  if (typeof rawContent !== 'string' || rawContent.length === 0) return [];
  const hints = [];
  const seen = new Set();

  const add = (candidate) => {
    const cleaned = candidate
      .replace(/<\/[A-Za-z0-9_:-]+>[\s\S]*$/, '')
      .trim()
      .replace(/[.,;:'")\]}>]+$/, '');
    if (!cleaned || cleaned.length > 500 || seen.has(cleaned)) return;
    if (!isPlausibleWorkspaceHint(cleaned)) return;
    seen.add(cleaned);
    hints.push(cleaned);
  };

  const scanStructuredLabels = (text, includeFileUris = false) => {
    const cwdRe = /Command Working Directory:\s*([^\r\n]+)/gi;
    let m;
    while ((m = cwdRe.exec(text)) !== null) {
      add(m[1]);
      if (hints.length >= 10) return;
    }

    const activeBlockRe = /Active Workspaces:\s*\r?\n((?:\s*-\s*[^\r\n]+\r?\n?){1,5})/gi;
    while ((m = activeBlockRe.exec(text)) !== null) {
      for (const line of m[1].split(/\r?\n/)) {
        const item = line
          .replace(/^\s*-\s*/, '')
          .replace(/<\/[A-Za-z0-9_:-]+>[\s\S]*$/, '')
          .trim();
        if (item && (item.startsWith('/') || /^[A-Za-z]:[\\/]/.test(item) || /^file:\/\//i.test(item))) {
          add(item);
          if (hints.length >= 10) return;
        }
      }
    }

    if (includeFileUris) {
      const uriRe = /file:\/\/\/[^\s"'<>]+/gi;
      let u;
      while ((u = uriRe.exec(text)) !== null) {
        add(u[0]);
        if (hints.length >= 10) return;
      }
    }
  };

  // Strip untrusted <USER_REQUEST> content so pasted logs never displace host metadata
  const nonUserContent = rawContent.replace(/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/gi, '');

  // 1. Prioritize explicit Antigravity metadata blocks
  const metaBlockRe =
    /<(?:ADDITIONAL_METADATA|user_information)>([\s\S]*?)<\/(?:ADDITIONAL_METADATA|user_information)>/gi;
  let blockMatch;
  while ((blockMatch = metaBlockRe.exec(nonUserContent)) !== null) {
    scanStructuredLabels(blockMatch[1], true);
    if (hints.length >= 10) return hints;
  }

  // 2. Fallback to structured labels in remaining non-user-request system text
  scanStructuredLabels(nonUserContent, false);

  return hints;
}

function capShortMeta(value, maxLen = 64, fallback = undefined) {
  if (typeof value !== 'string') return fallback;
  const trimmed = redactSecrets(value.trim());
  if (!trimmed) return fallback;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 3)}...` : trimmed;
}

function serializeRedactedToolArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return '';
  if (typeof rawArgs === 'string') {
    // If rawArgs is JSON-serialized (e.g. arguments_json), parse & redact real strings first
    const trimmed = rawArgs.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        const parsed = JSON.parse(trimmed);
        return redactSecrets(JSON.stringify(redactObjectStrings(parsed)));
      } catch {
        return redactSecrets(rawArgs);
      }
    }
    return redactSecrets(rawArgs);
  }
  try {
    return redactSecrets(JSON.stringify(redactObjectStrings(rawArgs)));
  } catch {
    return redactSecrets(String(rawArgs));
  }
}

/**
 * Normalize a tool_calls array entry across args / arguments / arguments_json variants,
 * redacting all string values BEFORE JSON serialization and enforcing total character budgets.
 */
export function normalizeToolCalls(rawToolCalls, maxArgChars = 400, { maxCalls = 50, maxTotalChars = Infinity } = {}) {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return [];
  const normalized = [];
  let usedChars = 0;

  for (const call of rawToolCalls.slice(0, maxCalls)) {
    if (!call || typeof call !== 'object') continue;
    const name = capShortMeta(call.name, 128, 'unknown_tool');
    const id = capShortMeta(call.id, 128, undefined);
    const rawArgs =
      call.args !== undefined
        ? call.args
        : call.arguments !== undefined
          ? call.arguments
          : call.arguments_json;

    const redacted = serializeRedactedToolArgs(rawArgs);
    const remainingForCall = Number.isFinite(maxTotalChars)
      ? Math.max(0, maxTotalChars - usedChars - name.length - (id ? id.length : 0) - 24)
      : maxArgChars;

    if (Number.isFinite(maxTotalChars) && usedChars + name.length + 16 > maxTotalChars && normalized.length > 0) {
      break;
    }

    const effectiveArgCap = Math.min(maxArgChars, remainingForCall);
    let argsPreview = '';
    if (redacted && effectiveArgCap > 12) {
      argsPreview =
        redacted.length > effectiveArgCap
          ? `${redacted.slice(0, Math.max(0, effectiveArgCap - 3))}...`
          : redacted;
    }

    const entry = { name };
    if (id) entry.id = id;
    if (argsPreview) entry.args = argsPreview;
    const entryLen = JSON.stringify(entry).length;
    if (Number.isFinite(maxTotalChars) && usedChars + entryLen > maxTotalChars && normalized.length > 0) {
      break;
    }
    normalized.push(entry);
    usedChars += entryLen;
  }
  return normalized;
}

/**
 * Normalize error field (string or structured object) to a single readable string.
 */
export function normalizeErrorField(rawError) {
  if (!rawError) return '';
  if (typeof rawError === 'string') return rawError.trim();
  if (typeof rawError === 'object') {
    const parts = [];
    if (typeof rawError.user_error_message === 'string' && rawError.user_error_message.trim()) {
      parts.push(rawError.user_error_message.trim());
    }
    if (typeof rawError.short_error === 'string' && rawError.short_error.trim()) {
      if (!parts.includes(rawError.short_error.trim())) {
        parts.push(rawError.short_error.trim());
      }
    }
    if (parts.length === 0 && typeof rawError.full_error === 'string' && rawError.full_error.trim()) {
      parts.push(rawError.full_error.trim());
    }
    if (parts.length === 0 && typeof rawError.message === 'string' && rawError.message.trim()) {
      parts.push(rawError.message.trim());
    }
    if (parts.length > 0) return parts.join(' | ');
    try {
      return JSON.stringify(redactObjectStrings(rawError));
    } catch {
      return 'Unknown error';
    }
  }
  return String(rawError);
}

function coerceContentString(rawContent) {
  if (typeof rawContent === 'string') return rawContent;
  if (rawContent === null || rawContent === undefined) return '';
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        try {
          return JSON.stringify(redactObjectStrings(part));
        } catch {
          return '';
        }
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof rawContent === 'object') {
    if (typeof rawContent.text === 'string') return rawContent.text;
    try {
      return JSON.stringify(redactObjectStrings(rawContent));
    } catch {
      return '';
    }
  }
  return String(rawContent);
}

/**
 * Extract a JSON string value starting right after its opening quote up to maxRawChars,
 * stopping at an unescaped closing quote and decoding standard JSON escapes.
 */
function extractJsonStringPrefix(src, startIdx, maxRawChars = 8192) {
  const limit = Math.min(src.length, startIdx + maxRawChars);
  let out = '';
  for (let i = startIdx; i < limit; i++) {
    const ch = src[i];
    if (ch === '"') break;
    if (ch === '\\' && i + 1 < limit) {
      const next = src[i + 1];
      if (next === 'n') {
        out += '\n';
        i++;
      } else if (next === 'r') {
        out += '\r';
        i++;
      } else if (next === 't') {
        out += '\t';
        i++;
      } else if (next === '"' || next === '\\' || next === '/') {
        out += next;
        i++;
      } else {
        out += next;
        i++;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Extract lightweight step header metadata from the opening prefix of an oversized JSONL line.
 */
function parseLineHeaderMeta(prefixText, lineIndex) {
  const head = prefixText.length > 4096 ? prefixText.slice(0, 4096) : prefixText;
  const stepMatch = /"step_index"\s*:\s*(-?\d+)/.exec(head);
  const sourceMatch = /"source"\s*:\s*"([^"\\]{1,64})"/.exec(head);
  const typeMatch = /"type"\s*:\s*"([^"\\]{1,64})"/.exec(head);
  const statusMatch = /"status"\s*:\s*"([^"\\]{1,64})"/.exec(head);
  const createdMatch = /"created_at"\s*:\s*"([^"\\]{1,64})"/.exec(head);
  return {
    stepIndex: stepMatch ? Number.parseInt(stepMatch[1], 10) : lineIndex,
    source: capShortMeta(sourceMatch?.[1], 64, 'UNKNOWN'),
    type: capShortMeta(typeMatch?.[1], 64, 'UNKNOWN'),
    status: capShortMeta(statusMatch?.[1], 64, undefined),
    createdAt: capShortMeta(createdMatch?.[1], 64, undefined),
  };
}

/**
 * Best-effort lightweight field extraction from an oversized JSONL line prefix.
 * Redacts a wide unescaped window (8 KiB) BEFORE truncating to 600 chars so secrets near
 * the truncation boundary are never partially leaked.
 */
function parseOversizedLinePrefix(prefixText, lineIndex, byteLength) {
  const meta = parseLineHeaderMeta(prefixText, lineIndex);

  let preview = `[Oversized transcript line (${byteLength} bytes) truncated to stay within memory limits]`;
  const contentStart = prefixText.indexOf('"content"');
  if (contentStart !== -1) {
    const colonIdx = prefixText.indexOf(':', contentStart + 9);
    const quoteIdx = colonIdx !== -1 ? prefixText.indexOf('"', colonIdx + 1) : -1;
    if (quoteIdx !== -1) {
      const wideUnescaped = extractJsonStringPrefix(prefixText, quoteIdx + 1, 8192);
      const redactedWide = redactSecrets(wideUnescaped).trim();
      if (redactedWide) {
        const clipped = redactedWide.length > 600 ? redactedWide.slice(0, 600) : redactedWide;
        preview = `${clipped}... [truncated oversized line: ${byteLength} bytes]`;
      }
    }
  }

  return {
    malformed: false,
    oversized: true,
    lineIndex,
    byteLength,
    stepIndex: meta.stepIndex,
    source: meta.source,
    type: meta.type,
    status: meta.status,
    createdAt: meta.createdAt,
    content: preview,
    rawContent: preview,
    thinking: '',
    toolCalls: [],
    error: '',
    truncatedFields: ['oversized_line'],
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
  };
}

/**
 * Parse a single JSONL line into a normalized step object, degrading safely on unknown shapes.
 */
export function parseStepLine({ lineIndex, text, oversized, byteLength }) {
  if (!text || !text.trim()) {
    return null;
  }

  if (oversized) {
    return parseOversizedLinePrefix(text, lineIndex, byteLength);
  }

  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return { malformed: true, lineIndex };
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { malformed: true, lineIndex };
  }

  const stepIndex =
    typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
      ? obj.step_index
      : lineIndex;
  const source = capShortMeta(obj.source, 64, 'UNKNOWN');
  const type = capShortMeta(obj.type, 64, 'UNKNOWN');
  const status = capShortMeta(obj.status, 64, undefined);
  const createdAt = capShortMeta(obj.created_at, 64, undefined);

  const rawContent = coerceContentString(obj.content);
  const content = type === 'USER_INPUT' ? extractUserRequestText(rawContent) : rawContent;
  const thinking = typeof obj.thinking === 'string' ? obj.thinking : '';
  const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
  const error = normalizeErrorField(obj.error);
  const truncatedFields = Array.isArray(obj.truncated_fields)
    ? obj.truncated_fields
        .filter((f) => typeof f === 'string')
        .slice(0, 20)
        .map((f) => f.slice(0, 64))
    : [];

  return {
    malformed: false,
    oversized: false,
    lineIndex,
    byteLength,
    stepIndex,
    source,
    type,
    status,
    createdAt,
    content,
    rawContent,
    thinking,
    toolCalls,
    error,
    truncatedFields,
    inputTokens:
      typeof obj.input_tokens === 'number' && Number.isFinite(obj.input_tokens) ? obj.input_tokens : 0,
    outputTokens:
      typeof obj.output_tokens === 'number' && Number.isFinite(obj.output_tokens)
        ? obj.output_tokens
        : 0,
    cacheReadTokens:
      typeof obj.cache_read_tokens === 'number' && Number.isFinite(obj.cache_read_tokens)
        ? obj.cache_read_tokens
        : 0,
  };
}

function isExplicitUserStep(step) {
  if (step.source === 'USER_IMPLICIT' || step.source === 'SYSTEM') return false;
  return step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT';
}

function isSystemStep(step) {
  return (
    step.source === 'SYSTEM' ||
    step.source === 'USER_IMPLICIT' ||
    BOOKKEEPING_TYPES.has(step.type)
  );
}

function isToolResultStep(step) {
  return TOOL_RESULT_TYPES.has(step.type);
}

function truncateText(text, maxChars) {
  if (!text || text.length <= maxChars) return { text: text || '', truncated: false };
  return { text: `${text.slice(0, Math.max(0, maxChars - 3))}...`, truncated: true };
}

/**
 * Fast bounded peek at the opening of a transcript for title fallback and workspace hints.
 */
export async function peekTranscriptInfo(source) {
  const result = {
    firstUserPrompt: '',
    firstTimestamp: null,
    workspaceHints: [],
  };
  if (!source || !source.files || source.files.length === 0) return result;

  const hintsSet = new Set();
  let linesExamined = 0;

  await streamBoundedLines(
    source.files,
    (lineInfo) => {
      linesExamined++;
      const step = parseStepLine(lineInfo);
      if (step && !step.malformed) {
        if (!result.firstTimestamp && step.createdAt) {
          result.firstTimestamp = step.createdAt;
        }
        if (
          step.rawContent &&
          hintsSet.size < 6 &&
          (isExplicitUserStep(step) || isSystemStep(step)) &&
          !isToolResultStep(step)
        ) {
          for (const h of extractWorkspaceHintsFromText(step.rawContent)) {
            hintsSet.add(h);
          }
        }
        if (!result.firstUserPrompt && isExplicitUserStep(step) && step.content) {
          const clean = redactSecrets(step.content).replace(/\s+/g, ' ').trim();
          if (clean) {
            result.firstUserPrompt = clean.slice(0, 300);
          }
        }
      }
      if ((result.firstUserPrompt && hintsSet.size > 0) || linesExamined >= 40) {
        return false;
      }
      return true;
    },
    { maxLineBytes: 128 * 1024, maxTotalBytes: 256 * 1024 }
  );

  result.workspaceHints = Array.from(hintsSet);
  return result;
}

/**
 * Build a token-budgeted summary of a session transcript in a single streaming pass (O(1) memory).
 */
export async function summarizeTranscript(source, { maxChars = 6000 } = {}) {
  const summary = {
    stepCount: 0,
    userTurnCount: 0,
    assistantTurnCount: 0,
    toolCallCount: 0,
    errorCount: 0,
    malformedLines: 0,
    oversizedLines: 0,
    hasTruncatedFields: false,
    firstTimestamp: null,
    lastTimestamp: null,
    tokenTotals: { input: 0, output: 0, cacheRead: 0 },
    topTools: [],
    firstUserPrompt: '',
    lastAssistantMessage: '',
    recentErrors: [],
  };

  if (!source || !source.files || source.files.length === 0) {
    return summary;
  }

  const toolCounts = new Map();
  const promptCap = Math.min(1200, Math.floor(maxChars * 0.25));
  const responseCap = Math.min(1500, Math.floor(maxChars * 0.3));
  const errTotalBudget = Math.min(1500, Math.floor(maxChars * 0.3));
  const rawRecentErrors = [];
  let bestUserOrder = null;
  let bestUserRaw = '';
  let bestAssistantOrder = null;
  let bestAssistantRaw = '';

  let firstTimestampMs = Infinity;
  let lastTimestampMs = -Infinity;

  await streamBoundedLines(source.files, (lineInfo) => {
    const step = parseStepLine(lineInfo);
    if (!step) return true;
    if (step.malformed) {
      summary.malformedLines++;
      return true;
    }

    summary.stepCount++;
    if (step.oversized) summary.oversizedLines++;
    if (step.truncatedFields.length > 0) summary.hasTruncatedFields = true;

    if (step.createdAt) {
      const parsedMs = Date.parse(step.createdAt);
      if (!Number.isNaN(parsedMs)) {
        if (parsedMs < firstTimestampMs) {
          firstTimestampMs = parsedMs;
          summary.firstTimestamp = step.createdAt;
        }
        if (parsedMs > lastTimestampMs) {
          lastTimestampMs = parsedMs;
          summary.lastTimestamp = step.createdAt;
        }
      } else {
        if (!summary.firstTimestamp || step.createdAt < summary.firstTimestamp) {
          summary.firstTimestamp = step.createdAt;
        }
        if (!summary.lastTimestamp || step.createdAt > summary.lastTimestamp) {
          summary.lastTimestamp = step.createdAt;
        }
      }
    }

    summary.tokenTotals.input += step.inputTokens;
    summary.tokenTotals.output += step.outputTokens;
    summary.tokenTotals.cacheRead += step.cacheReadTokens;

    if (isExplicitUserStep(step)) {
      summary.userTurnCount++;
      if (step.content && step.content.trim()) {
        if (
          !bestUserOrder ||
          step.stepIndex < bestUserOrder.stepIndex ||
          (step.stepIndex === bestUserOrder.stepIndex && step.lineIndex < bestUserOrder.lineIndex)
        ) {
          bestUserOrder = { stepIndex: step.stepIndex, lineIndex: step.lineIndex };
          bestUserRaw = step.content.length > 16384 ? step.content.slice(0, 16384) : step.content;
        }
      }
    } else if (
      step.type === 'PLANNER_RESPONSE' ||
      (step.source === 'MODEL' && step.type !== 'ERROR_MESSAGE' && !isToolResultStep(step))
    ) {
      summary.assistantTurnCount++;
      if (step.content && step.content.trim()) {
        if (
          !bestAssistantOrder ||
          step.stepIndex > bestAssistantOrder.stepIndex ||
          (step.stepIndex === bestAssistantOrder.stepIndex &&
            step.lineIndex >= bestAssistantOrder.lineIndex)
        ) {
          bestAssistantOrder = { stepIndex: step.stepIndex, lineIndex: step.lineIndex };
          bestAssistantRaw =
            step.content.length > 16384 ? step.content.slice(0, 16384) : step.content;
        }
      }
    }

    if (step.toolCalls.length > 0) {
      summary.toolCallCount += step.toolCalls.length;
      for (const call of step.toolCalls) {
        if (call && typeof call.name === 'string' && call.name.trim()) {
          const safeName = capShortMeta(call.name, 64, 'unknown_tool');
          toolCounts.set(safeName, (toolCounts.get(safeName) || 0) + 1);
        }
      }
    }

    if (step.error || step.type === 'ERROR_MESSAGE') {
      summary.errorCount++;
      const errText = redactSecrets(step.error || step.content || 'Error step').trim();
      if (errText) {
        rawRecentErrors.push(errText.length > 1024 ? errText.slice(0, 1024) : errText);
        if (rawRecentErrors.length > 5) {
          rawRecentErrors.shift();
        }
      }
    }

    return true;
  });

  if (bestUserRaw && promptCap > 0) {
    const cleanUser = redactSecrets(bestUserRaw).trim();
    if (cleanUser) summary.firstUserPrompt = truncateText(cleanUser, promptCap).text;
  }
  if (bestAssistantRaw && responseCap > 0) {
    const cleanAssistant = redactSecrets(bestAssistantRaw).trim();
    if (cleanAssistant) summary.lastAssistantMessage = truncateText(cleanAssistant, responseCap).text;
  }

  // Share errTotalBudget across all recentErrors so error text stays strictly within maxChars
  if (rawRecentErrors.length > 0 && errTotalBudget >= 8) {
    let errUsed = 0;
    const perErrCap = Math.min(300, Math.max(8, Math.floor(errTotalBudget / rawRecentErrors.length)));
    for (const rawErr of rawRecentErrors) {
      const remaining = errTotalBudget - errUsed;
      if (remaining < 8) break;
      const cap = Math.min(perErrCap, remaining);
      const clipped = truncateText(rawErr, cap).text;
      if (!clipped) break;
      summary.recentErrors.push(clipped);
      errUsed += clipped.length;
    }
  }

  const maxToolsToInclude = Math.min(15, Math.max(2, Math.floor(maxChars / 150)));
  summary.topTools = Array.from(toolCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxToolsToInclude)
    .map(([name, count]) => ({ name, count }));

  return summary;
}

/**
 * Read paginated, step_index-ordered turns from a transcript using bounded 2-pass streaming.
 */
export async function readTranscriptTurns(
  source,
  {
    offset = 0,
    limit = 20,
    maxChars = 12000,
    includeThinking = false,
    includeToolResults = true,
    includeSystem = false,
  } = {}
) {
  const empty = {
    totalSteps: 0,
    offset,
    limit,
    returnedCount: 0,
    hasMore: false,
    truncatedByBudget: false,
    malformedLines: 0,
    oversizedLines: 0,
    turns: [],
  };
  if (!source || !source.files || source.files.length === 0) return empty;

  // Pass 1: build lightweight step index, sort into logical step order, then pair FIFO tool calls
  const rawEntries = [];
  let malformedLines = 0;
  let oversizedLines = 0;

  await streamBoundedLines(source.files, (lineInfo) => {
    const step = parseStepLine(lineInfo);
    if (!step) return true;
    if (step.malformed) {
      malformedLines++;
      return true;
    }
    if (step.oversized) oversizedLines++;

    const toolCallNames =
      step.type === 'PLANNER_RESPONSE' && step.toolCalls.length > 0
        ? step.toolCalls
            .filter((tc) => tc && typeof tc.name === 'string')
            .map((tc) => tc.name)
        : null;

    let include = true;
    if (isSystemStep(step) && !includeSystem) {
      include = false;
    } else if (isToolResultStep(step) && !includeToolResults) {
      include = false;
    }

    rawEntries.push({
      stepIndex: step.stepIndex,
      lineIndex: step.lineIndex,
      include,
      isToolResult: isToolResultStep(step),
      toolCallNames,
    });
    return true;
  });

  // Stable sort by (stepIndex, lineIndex) BEFORE FIFO tool pairing
  rawEntries.sort((a, b) => a.stepIndex - b.stepIndex || a.lineIndex - b.lineIndex);

  const pendingToolNames = [];
  const indexEntries = [];
  for (const entry of rawEntries) {
    let pairedToolName;
    if (entry.toolCallNames) {
      for (const name of entry.toolCallNames) {
        pendingToolNames.push(name);
      }
    } else if (entry.isToolResult && pendingToolNames.length > 0) {
      pairedToolName = pendingToolNames.shift();
    }
    if (entry.include) {
      indexEntries.push({
        stepIndex: entry.stepIndex,
        lineIndex: entry.lineIndex,
        pairedToolName,
      });
    }
  }

  const totalSteps = indexEntries.length;
  const targetSlice = indexEntries.slice(offset, offset + limit);
  const targetMap = new Map(targetSlice.map((entry) => [entry.lineIndex, entry]));

  if (targetSlice.length === 0) {
    return {
      ...empty,
      totalSteps,
      malformedLines,
      oversizedLines,
    };
  }

  // Pass 2: materialize ONLY the lines needed for targetSlice
  const collected = new Map();
  await streamBoundedLines(source.files, (lineInfo) => {
    if (!targetMap.has(lineInfo.lineIndex)) return true;
    const step = parseStepLine(lineInfo);
    if (step && !step.malformed) {
      collected.set(lineInfo.lineIndex, step);
    }
    if (collected.size >= targetMap.size) {
      return false; // stop reading as soon as all requested lines are found
    }
    return true;
  });

  // Format turns strictly within maxChars serialized JSON budget (including JSON escaping and delimiters)
  const turns = [];
  let usedChars = 2; // outer "[]"
  let truncatedByBudget = false;
  const perTurnCap = Math.min(
    maxChars,
    Math.max(120, Math.ceil(maxChars / Math.min(targetSlice.length, 4)))
  );

  for (const meta of targetSlice) {
    const step = collected.get(meta.lineIndex);
    if (!step) continue;

    const commaCost = turns.length > 0 ? 1 : 0;
    const turnBudget = maxChars - usedChars - commaCost;
    if (turnBudget <= 80 && turns.length > 0) {
      truncatedByBudget = true;
      break;
    }

    const turnObj = {
      stepIndex: step.stepIndex,
      source: step.source,
      type: step.type,
    };
    if (step.status) turnObj.status = step.status;
    if (step.createdAt) turnObj.createdAt = step.createdAt;
    if (meta.pairedToolName) turnObj.pairedToolName = meta.pairedToolName;
    if (step.truncatedFields.length > 0) {
      turnObj.truncatedFields = step.truncatedFields;
    }
    if (step.oversized) {
      turnObj.oversized = true;
    }

    const turnCap = Math.min(turnBudget, perTurnCap);
    const remainingForFields = () => Math.max(0, turnBudget - jsonLength(turnObj));

    if (step.content) {
      const redactedContent = redactSecrets(step.content);
      const maxFieldJson = Math.min(turnCap, remainingForFields());
      // Full fit check: ,"content":<json>
      if (jsonLength(redactedContent) + 11 <= maxFieldJson) {
        turnObj.content = redactedContent;
      } else {
        // Truncated fit check: ,"content":<json>,"contentTruncated":true (11 + 24 = 35 overhead)
        const availForStr = maxFieldJson - 35;
        if (availForStr >= 6) {
          const contentRes = trimStringToJsonBudget(redactedContent, availForStr);
          if (contentRes.text) {
            turnObj.content = contentRes.text;
          }
        }
        turnObj.contentTruncated = true;
        truncatedByBudget = true;
      }
    }

    if (includeThinking && step.thinking) {
      const availForThink = Math.min(1000, remainingForFields() - 12); // ,"thinking":
      if (availForThink >= 20) {
        const redactedThinking = redactSecrets(step.thinking);
        const thinkRes = trimStringToJsonBudget(redactedThinking, availForThink);
        if (thinkRes.text) {
          turnObj.thinking = thinkRes.text;
        }
        if (thinkRes.truncated) truncatedByBudget = true;
      } else {
        truncatedByBudget = true;
      }
    }

    if (step.toolCalls.length > 0) {
      const toolBudget = remainingForFields() - 14; // ,"toolCalls":
      if (toolBudget >= 28) {
        const argCap = Math.min(
          400,
          Math.max(24, Math.floor(toolBudget / Math.min(step.toolCalls.length, 4)))
        );
        const normalizedCalls = normalizeToolCalls(step.toolCalls, argCap, {
          maxCalls: 50,
          maxTotalChars: toolBudget,
        });
        if (normalizedCalls.length > 0 && jsonLength(normalizedCalls) + 14 <= remainingForFields()) {
          turnObj.toolCalls = normalizedCalls;
        }
        if (!turnObj.toolCalls || turnObj.toolCalls.length < step.toolCalls.length) {
          turnObj.toolCallsTruncated = true;
          turnObj.totalToolCalls = step.toolCalls.length;
          truncatedByBudget = true;
        }
      } else {
        turnObj.toolCallsTruncated = true;
        turnObj.totalToolCalls = step.toolCalls.length;
        truncatedByBudget = true;
      }
    }

    if (step.error) {
      const availForErr = Math.min(800, remainingForFields() - 9); // ,"error":
      if (availForErr >= 12) {
        const redactedErr = redactSecrets(step.error);
        const errRes = trimStringToJsonBudget(redactedErr, availForErr);
        if (errRes.text) {
          turnObj.error = errRes.text;
        }
        if (errRes.truncated) truncatedByBudget = true;
      } else {
        truncatedByBudget = true;
      }
    }

    const finalTurnLen = jsonLength(turnObj);
    if (turns.length > 0 && usedChars + commaCost + finalTurnLen > maxChars) {
      truncatedByBudget = true;
      break;
    }

    turns.push(turnObj);
    usedChars += commaCost + finalTurnLen;
    if (usedChars >= maxChars) {
      if (turns.length < targetSlice.length) {
        truncatedByBudget = true;
      }
      break;
    }
  }

  const hasMore = offset + turns.length < totalSteps;

  return {
    totalSteps,
    offset,
    limit,
    returnedCount: turns.length,
    hasMore,
    truncatedByBudget,
    malformedLines,
    oversizedLines,
    turns,
  };
}

/**
 * Extract a bounded snippet around a match index inside text, strictly <= maxSnippetChars
 * while preserving the entire matched phrase whenever it fits within maxSnippetChars.
 */
export function buildSnippet(text, matchIndex, queryLength, maxSnippetChars = 240) {
  if (!text || maxSnippetChars <= 0) return '';
  const safeMatch = Math.max(0, Math.min(text.length, matchIndex));
  const safeQueryLen = Math.max(0, Math.min(text.length - safeMatch, queryLength));

  if (text.length <= maxSnippetChars) {
    return text.replace(/\s+/g, ' ').trim().slice(0, maxSnippetChars);
  }

  if (safeQueryLen >= maxSnippetChars) {
    return text.slice(safeMatch, safeMatch + maxSnippetChars).replace(/\s+/g, ' ').trim().slice(0, maxSnippetChars);
  }

  // Reserve room for leading/trailing ellipses first so the match itself is never clipped
  const ellipsisReserve = Math.min(6, Math.max(0, maxSnippetChars - safeQueryLen));
  const innerBudget = Math.max(safeQueryLen, maxSnippetChars - ellipsisReserve);
  const slack = Math.max(0, innerBudget - safeQueryLen);
  const lead = Math.floor(slack / 2);

  let start = Math.max(0, safeMatch - lead);
  let end = Math.min(text.length, start + innerBudget);
  start = Math.max(0, end - innerBudget);

  // If one side touches a text boundary, spend only the needed ellipsis reserve on the other side
  const needLead = start > 0;
  const needTrail = end < text.length;
  const actualReserve = (needLead ? 3 : 0) + (needTrail ? 3 : 0);
  const finalInnerCap = Math.max(safeQueryLen, maxSnippetChars - actualReserve);
  if (end - start > finalInnerCap) {
    const trimSlack = Math.max(0, finalInnerCap - safeQueryLen);
    const trimLead = Math.floor(trimSlack / 2);
    start = Math.max(0, safeMatch - trimLead);
    end = Math.min(text.length, start + finalInnerCap);
    start = Math.max(0, end - finalInnerCap);
  }

  let body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  const prefix = start > 0 && body.length + 3 <= maxSnippetChars ? '...' : '';
  const suffix = end < text.length && prefix.length + body.length + 3 <= maxSnippetChars ? '...' : '';
  const maxBodyLen = maxSnippetChars - prefix.length - suffix.length;
  if (body.length > maxBodyLen) {
    body = body.slice(0, Math.max(0, maxBodyLen));
  }
  return `${prefix}${body}${suffix}`;
}

/**
 * Strip PEM/PGP private key blocks across streaming chunk boundaries while maintaining block state.
 */
function stripStreamingPrivateKeyBlocks(chunkStr, inBlock) {
  let rest = chunkStr;
  let inside = inBlock;
  const safeParts = [];

  while (rest.length > 0) {
    if (inside) {
      const endMatch = PEM_END_RE.exec(rest);
      if (!endMatch) {
        return {
          safeText: safeParts.join(' '),
          nextInBlock: true,
          nextPemTail: rest.slice(-80),
        };
      }
      rest = rest.slice(endMatch.index + endMatch[0].length);
      inside = false;
    } else {
      const beginMatch = PEM_BEGIN_RE.exec(rest);
      if (!beginMatch) {
        safeParts.push(rest);
        return {
          safeText: safeParts.join(' '),
          nextInBlock: false,
          nextPemTail: '',
        };
      }
      if (beginMatch.index > 0) {
        safeParts.push(rest.slice(0, beginMatch.index));
      }
      rest = rest.slice(beginMatch.index + beginMatch[0].length);
      inside = true;
    }
  }

  return {
    safeText: safeParts.join(' '),
    nextInBlock: inside,
    nextPemTail: '',
  };
}

/**
 * Find a safe cut offset near targetCut in a long single-line string so we never bisect
 * PEM/PGP headers ("-----BEGIN ...-----") or non-delimiter secret tokens across chunk flushes.
 */
function findSafeChunkCut(str, targetCut) {
  let cut = Math.max(0, Math.min(str.length, targetCut));
  if (cut === 0 || cut >= str.length) return cut;

  // 1. Never bisect a PEM/PGP "-----BEGIN ..." or "-----END ..." marker
  const dashIdx = str.lastIndexOf('-----', cut);
  if (dashIdx !== -1 && cut - dashIdx <= 128) {
    cut = dashIdx;
  }

  // 2. Back up to a delimiter if a token straddles the cut (bounded lookback for zero-space blobs)
  let probe = cut;
  const minProbe = Math.max(0, cut - 512);
  while (probe > minProbe && !/[\s,;{}()[\]"']/.test(str[probe - 1])) {
    probe--;
  }
  if (probe > minProbe && probe < cut) {
    cut = probe;
  }

  return cut > 0 ? cut : targetCut;
}

/**
 * Create a reusable stateful PEM-aware chunked text matcher shared by oversized transcript lines
 * and long artifact lines. Scans arbitrarily large lines continuously from byte 0 in bounded 64 KiB
 * overlapping windows with zero blind spots and a trailing secret-guard window so tokens crossing
 * chunk boundaries are never matched before being seen complete and redacted.
 */
function createPemChunkSearcher(query, { caseSensitive = false, maxSnippetChars = 240 } = {}) {
  const needle = caseSensitive ? query : query.toLowerCase();
  const guardTail = 256;
  const overlapSize = Math.min(1536, Math.max(guardTail + 128, query.length + guardTail + 128));
  const windowSize = 64 * 1024;

  let inPrivateKeyBlock = false;
  let overlapTail = '';
  let pemTail = '';

  function matchRedactedText(rawText) {
    if (!rawText) return null;
    const rawHaystack = caseSensitive ? rawText : rawText.toLowerCase();
    if (rawHaystack.indexOf(needle) === -1) return null;

    const redacted = redactSecrets(rawText);
    const cleanHaystack = caseSensitive ? redacted : redacted.toLowerCase();
    const idx = cleanHaystack.indexOf(needle);
    if (idx === -1) return null;

    return buildSnippet(redacted, idx, query.length, maxSnippetChars);
  }

  function scanWindow(rawPiece) {
    const combined = (inPrivateKeyBlock ? pemTail : overlapTail) + rawPiece;
    const { safeText, nextInBlock, nextPemTail } = stripStreamingPrivateKeyBlocks(
      combined,
      inPrivateKeyBlock
    );
    inPrivateKeyBlock = nextInBlock;
    pemTail = nextPemTail;

    let snippet = null;
    if (safeText) {
      if (nextInBlock) {
        // safeText terminates cleanly at a PEM BEGIN header, so it is complete for matching
        snippet = matchRedactedText(safeText);
        overlapTail = '';
      } else {
        // Hold back trailing guardTail chars until the next window (or flush) so split secrets redact whole
        if (safeText.length > guardTail) {
          snippet = matchRedactedText(safeText.slice(0, safeText.length - guardTail));
        }
        overlapTail = safeText.length > overlapSize ? safeText.slice(-overlapSize) : safeText;
      }
    } else {
      overlapTail = '';
    }
    return snippet;
  }

  return {
    matchRedactedText,
    reset(initialInBlock = false) {
      inPrivateKeyBlock = Boolean(initialInBlock);
      overlapTail = '';
      pemTail = '';
    },
    isInPrivateKeyBlock() {
      return inPrivateKeyBlock;
    },
    flush() {
      if (inPrivateKeyBlock || !overlapTail) {
        overlapTail = '';
        return null;
      }
      const tail = overlapTail;
      overlapTail = '';
      return matchRedactedText(tail);
    },
    scanString(str, { stopOnMatch = true } = {}) {
      let found = null;
      for (let off = 0; off < str.length; off += windowSize) {
        const piece = str.slice(off, off + windowSize);
        const hit = scanWindow(piece);
        if (hit !== null && found === null) {
          found = hit;
          if (stopOnMatch) return found;
        }
      }
      return found;
    },
    scanBuffer(buf, { stopOnMatch = true } = {}) {
      if (!buf || buf.length === 0) return null;
      return this.scanString(buf.toString('utf8'), { stopOnMatch });
    },
  };
}

/**
 * Streaming search inside a single session transcript returning { matches, truncated }.
 * Suppresses matches inside redacted secrets and cross-chunk PEM blocks so search cannot act as an oracle.
 */
export async function searchTranscriptWithMeta(
  source,
  query,
  { caseSensitive = false, maxMatches = 3, maxSnippetChars = 240 } = {}
) {
  const matches = [];
  if (!source || !source.files || source.files.length === 0 || !query || maxMatches <= 0) {
    return { matches, truncated: false };
  }

  const probeLimit = maxMatches + 1;
  const scanner = createPemChunkSearcher(query, { caseSensitive, maxSnippetChars });
  let overflowHeader = null;
  let overflowMatchedLine = -1;
  let overflowActiveLine = -1;

  const streamRes = await streamBoundedLines(
    source.files,
    (lineInfo) => {
      const wasOverflowLine = overflowActiveLine === lineInfo.lineIndex;
      const savedHeader = overflowHeader;
      overflowActiveLine = -1;
      overflowHeader = null;

      if (
        (lineInfo.oversized || wasOverflowLine) &&
        overflowMatchedLine !== lineInfo.lineIndex &&
        matches.length < probeLimit
      ) {
        const tailHit = scanner.flush();
        if (tailHit !== null) {
          overflowMatchedLine = lineInfo.lineIndex;
          const hdr = savedHeader || {
            stepIndex: lineInfo.lineIndex,
            source: 'UNKNOWN',
            type: 'OVERSIZED_LINE',
            createdAt: null,
          };
          matches.push({
            stepIndex: hdr.stepIndex,
            source: hdr.source,
            type: hdr.type,
            createdAt: hdr.createdAt || null,
            snippet: tailHit,
          });
        }
      }
      scanner.reset(false);

      if (matches.length >= probeLimit) return false;
      if (lineInfo.oversized || wasOverflowLine || overflowMatchedLine === lineInfo.lineIndex) {
        return matches.length < probeLimit;
      }

      const step = parseStepLine(lineInfo);
      if (!step || step.malformed) return true;

      // Search content, error, tool calls, and thinking in priority order
      const candidates = [step.content, step.error];
      if (step.toolCalls.length > 0) {
        candidates.push(
          normalizeToolCalls(step.toolCalls, 800)
            .map((tc) => `${tc.name} ${tc.args || ''}`)
            .join('\n')
        );
      }
      if (step.thinking) {
        candidates.push(step.thinking);
      }

      for (const field of candidates) {
        const snippet = scanner.matchRedactedText(field);
        if (snippet !== null) {
          matches.push({
            stepIndex: step.stepIndex,
            source: step.source,
            type: step.type,
            createdAt: step.createdAt || null,
            snippet,
          });
          break;
        }
      }

      return matches.length < probeLimit;
    },
    {
      onOverflowChunk: (chunkBuf, currentLineIndex, meta = {}) => {
        if (matches.length >= probeLimit || overflowMatchedLine === currentLineIndex) return;

        if (meta.isFirstOverflow && meta.prefixBuf) {
          overflowActiveLine = currentLineIndex;
          const prefixStr = meta.prefixBuf.toString('utf8');
          overflowHeader = parseLineHeaderMeta(prefixStr, currentLineIndex);
          scanner.reset(false);

          // Scan the entire opening prefix continuously in 64 KiB windows so bytes 600..512 KiB are never missed
          const prefixHit = scanner.scanString(prefixStr, { stopOnMatch: true });
          if (prefixHit !== null) {
            overflowMatchedLine = currentLineIndex;
            matches.push({
              stepIndex: overflowHeader.stepIndex,
              source: overflowHeader.source,
              type: overflowHeader.type,
              createdAt: overflowHeader.createdAt || null,
              snippet: prefixHit,
            });
            return;
          }
        }

        const hit = scanner.scanBuffer(chunkBuf, { stopOnMatch: true });
        if (hit !== null) {
          overflowMatchedLine = currentLineIndex;
          const hdr = overflowHeader || {
            stepIndex: currentLineIndex,
            source: 'UNKNOWN',
            type: 'OVERSIZED_LINE',
            createdAt: null,
          };
          matches.push({
            stepIndex: hdr.stepIndex,
            source: hdr.source,
            type: hdr.type,
            createdAt: hdr.createdAt || null,
            snippet: hit,
          });
        }
      },
    }
  );

  const hitMatchLimit = matches.length > maxMatches;
  return {
    matches: hitMatchLimit ? matches.slice(0, maxMatches) : matches,
    truncated: hitMatchLimit || Boolean(streamRes.hitByteCap),
  };
}

/**
 * Streaming search inside a single session transcript (array-returning convenience wrapper).
 */
export async function searchTranscript(source, query, opts = {}) {
  const { matches } = await searchTranscriptWithMeta(source, query, opts);
  return matches;
}

/**
 * Streaming search inside a plain-text artifact file returning { matches, truncated }.
 * Uses the same shared PEM-aware chunked scanner across both normal and >256 KiB single lines.
 */
export async function searchTextFileWithMeta(
  filePath,
  artifactName,
  query,
  { caseSensitive = false, maxMatches = 3, maxSnippetChars = 240 } = {}
) {
  const matches = [];
  if (!filePath || !query || maxMatches <= 0) {
    return { matches, truncated: false };
  }

  const probeLimit = maxMatches + 1;
  const scanner = createPemChunkSearcher(query, { caseSensitive, maxSnippetChars });
  let inMultiLinePem = false;
  let overflowMatchedLine = -1;
  let overflowActiveLine = -1;

  const streamRes = await streamBoundedLines(
    [filePath],
    ({ lineIndex, text, oversized }) => {
      if (oversized || overflowActiveLine === lineIndex) {
        if (overflowMatchedLine !== lineIndex && matches.length < probeLimit) {
          const tailHit = scanner.flush();
          if (tailHit !== null) {
            overflowMatchedLine = lineIndex;
            matches.push({
              artifactName,
              lineNumber: lineIndex + 1,
              snippet: tailHit,
            });
          }
        }
        inMultiLinePem = scanner.isInPrivateKeyBlock();
        overflowActiveLine = -1;
        scanner.reset(inMultiLinePem);
        return matches.length < probeLimit;
      }

      if (matches.length >= probeLimit) return false;
      if (!text) return true;

      if (PEM_BEGIN_RE.test(text)) {
        if (!PEM_END_RE.test(text)) {
          inMultiLinePem = true;
        }
        return true;
      }
      if (inMultiLinePem) {
        if (PEM_END_RE.test(text)) {
          inMultiLinePem = false;
        }
        return true;
      }

      const snippet = scanner.matchRedactedText(text);
      if (snippet !== null) {
        matches.push({
          artifactName,
          lineNumber: lineIndex + 1,
          snippet,
        });
      }
      return matches.length < probeLimit;
    },
    {
      maxLineBytes: 256 * 1024,
      maxTotalBytes: 8 * 1024 * 1024,
      onOverflowChunk: (chunkBuf, currentLineIndex, meta = {}) => {
        if (matches.length >= probeLimit) return;

        if (meta.isFirstOverflow && meta.prefixBuf) {
          overflowActiveLine = currentLineIndex;
          scanner.reset(inMultiLinePem);
          const prefixHit = scanner.scanBuffer(meta.prefixBuf, {
            stopOnMatch: false,
          });
          if (prefixHit !== null && overflowMatchedLine !== currentLineIndex) {
            overflowMatchedLine = currentLineIndex;
            matches.push({
              artifactName,
              lineNumber: currentLineIndex + 1,
              snippet: prefixHit,
            });
          }
        }

        const hit = scanner.scanBuffer(chunkBuf, { stopOnMatch: false });
        if (hit !== null && overflowMatchedLine !== currentLineIndex && matches.length < probeLimit) {
          overflowMatchedLine = currentLineIndex;
          matches.push({
            artifactName,
            lineNumber: currentLineIndex + 1,
            snippet: hit,
          });
        }
      },
    }
  );

  const hitMatchLimit = matches.length > maxMatches;
  return {
    matches: hitMatchLimit ? matches.slice(0, maxMatches) : matches,
    truncated: hitMatchLimit || Boolean(streamRes.hitByteCap),
  };
}

/**
 * Stream a confined text file in O(1) memory with UTF-8 decoding and PEM/secret redaction,
 * returning a slice [charOffset, charOffset + maxChars) that guarantees pagination never stalls
 * with returnedChars === 0 && hasMore === true.
 */
export function readRedactedTextSlice(
  realPath,
  fileSizeBytes,
  { charOffset = 0, maxChars = 12000, maxScanBytes = 32 * 1024 * 1024 } = {}
) {
  const CHUNK_BYTES = 64 * 1024;
  const LINE_WINDOW_CHARS = 64 * 1024;
  const REDACT_TAIL_CHARS = 512;

  let fd = null;
  try {
    fd = fs.openSync(realPath, 'r');

    // Binary probe on first 8 KiB
    const probeLen = Math.min(fileSizeBytes, 8192);
    if (probeLen > 0) {
      const probe = Buffer.alloc(probeLen);
      const n = fs.readSync(fd, probe, 0, probeLen, 0);
      if (looksBinaryBuffer(probe.subarray(0, n), realPath)) {
        return {
          isBinary: true,
          sizeBytes: fileSizeBytes,
          content: null,
          hasMore: false,
          truncated: false,
          reachedScanLimit: false,
        };
      }
    }

    const decoder = new StringDecoder('utf8');
    const rawBuf = Buffer.alloc(CHUNK_BYTES);
    let totalBytesRead = 0;
    let reachedScanLimit = false;

    let inPrivateKeyBlock = false;
    let pendingLine = '';
    let redactedPos = 0;
    const outParts = [];
    let collectedChars = 0;
    let hasMoreText = false;

    function emitRedacted(str) {
      if (!str) return;
      const segStart = redactedPos;
      const segEnd = segStart + str.length;
      redactedPos = segEnd;

      const wantStart = charOffset;
      const wantEnd = charOffset + maxChars;

      if (segEnd > wantStart && segStart < wantEnd) {
        const localStart = Math.max(0, wantStart - segStart);
        const localEnd = Math.min(str.length, wantEnd - segStart);
        if (localEnd > localStart) {
          outParts.push(str.slice(localStart, localEnd));
          collectedChars += localEnd - localStart;
        }
      }
      if (segEnd > wantEnd) {
        hasMoreText = true;
      }
    }

    function processCompleteLine(lineText, trailingNl) {
      if (inPrivateKeyBlock) {
        if (PEM_END_RE.test(lineText)) {
          inPrivateKeyBlock = false;
        }
        return;
      }
      if (PEM_BEGIN_RE.test(lineText)) {
        if (!PEM_END_RE.test(lineText)) {
          inPrivateKeyBlock = true;
          emitRedacted(`[REDACTED_PRIVATE_KEY]${trailingNl}`);
          return;
        }
      }
      emitRedacted(`${redactSecrets(lineText)}${trailingNl}`);
    }

    function flushLongSingleLineChunk() {
      if (pendingLine.length <= LINE_WINDOW_CHARS) return;
      const targetCut = pendingLine.length - REDACT_TAIL_CHARS;
      const flushLen = findSafeChunkCut(pendingLine, targetCut);
      if (flushLen <= 0) return;
      const head = pendingLine.slice(0, flushLen);
      pendingLine = pendingLine.slice(flushLen);

      const { safeText, nextInBlock } = stripStreamingPrivateKeyBlocks(head, inPrivateKeyBlock);
      const enteredBlock = !inPrivateKeyBlock && nextInBlock;
      inPrivateKeyBlock = nextInBlock;
      if (safeText) {
        emitRedacted(redactSecrets(safeText));
      }
      if (enteredBlock) {
        emitRedacted('[REDACTED_PRIVATE_KEY]');
      }
    }

    function feedDecoded(str) {
      if (!str) return;
      pendingLine += str;
      let nlIdx;
      while ((nlIdx = pendingLine.indexOf('\n')) !== -1) {
        let line = pendingLine.slice(0, nlIdx);
        pendingLine = pendingLine.slice(nlIdx + 1);
        let trailingNl = '\n';
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
          trailingNl = '\r\n';
        }
        processCompleteLine(line, trailingNl);
        if (hasMoreText) return;
      }
      if (!hasMoreText && pendingLine.length > LINE_WINDOW_CHARS) {
        flushLongSingleLineChunk();
      }
    }

    while (!hasMoreText && totalBytesRead < maxScanBytes) {
      const toRead = Math.min(CHUNK_BYTES, maxScanBytes - totalBytesRead);
      const n = fs.readSync(fd, rawBuf, 0, toRead, totalBytesRead);
      if (n <= 0) break;
      totalBytesRead += n;
      feedDecoded(decoder.write(rawBuf.subarray(0, n)));
    }

    if (!hasMoreText) {
      if (totalBytesRead >= maxScanBytes && totalBytesRead < fileSizeBytes) {
        reachedScanLimit = true;
      }
      const tail = decoder.end();
      if (tail) feedDecoded(tail);
      if (!hasMoreText && pendingLine.length > 0) {
        processCompleteLine(pendingLine, '');
        pendingLine = '';
      }
    }

    const content = outParts.join('');
    // Invariant: NEVER return hasMore: true when returnedChars === 0 (prevents infinite pagination loops)
    const hasMore = collectedChars > 0 && hasMoreText;
    return {
      isBinary: false,
      sizeBytes: fileSizeBytes,
      content,
      hasMore,
      truncated: hasMore || reachedScanLimit,
      reachedScanLimit,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}
