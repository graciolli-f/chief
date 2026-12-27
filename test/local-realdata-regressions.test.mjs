import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { invokeTool } from '../src/tools.mjs';
import { extractWorkspaceHintsFromText, isPlausibleWorkspaceHint } from '../src/transcript.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '..', 'src', 'server.mjs');

async function getSqliteIfAvailable() {
  const origEmitWarning = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const msg = typeof warning === 'string' ? warning : warning?.message || '';
    const type = typeof args[0] === 'string' ? args[0] : args[0]?.type || warning?.name || '';
    if (type === 'ExperimentalWarning' && /SQLite/i.test(msg)) return;
    return origEmitWarning.call(process, warning, ...args);
  };
  try {
    const mod = await import('node:sqlite');
    return typeof mod?.DatabaseSync === 'function' ? mod : null;
  } catch {
    return null;
  } finally {
    process.emitWarning = origEmitWarning;
  }
}

function withTempGemini(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-reg-'));
  const geminiHome = path.join(base, '.gemini');
  fs.mkdirSync(geminiHome, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ base, geminiHome, env: { AGY_GEMINI_HOME: geminiHome } }))
    .finally(() => fs.rmSync(base, { recursive: true, force: true }));
}

function createSqliteSummariesFixture(DatabaseSync, dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT "",
        preview text NOT NULL DEFAULT "",
        step_count integer NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL,
        workspace_uris text NOT NULL,
        status text NOT NULL DEFAULT "",
        source text NOT NULL DEFAULT "",
        project_id text NOT NULL DEFAULT "",
        agent_name text NOT NULL DEFAULT "",
        parent_conversation_id text NOT NULL DEFAULT "",
        nesting_depth integer NOT NULL DEFAULT 0
      );
    `);
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, project_id, agent_name,
        parent_conversation_id, nesting_depth
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of rows) {
      insert.run(
        r.conversation_id,
        r.title ?? '',
        r.preview ?? '',
        r.step_count ?? 0,
        r.last_modified_time ?? '2026-12-27 22:00:00.123456+00:00',
        r.workspace_uris ?? '[]',
        r.status ?? 'CASCADE_RUN_STATUS_IDLE',
        r.source ?? '',
        r.project_id ?? '',
        r.agent_name ?? '',
        r.parent_conversation_id ?? '',
        r.nesting_depth ?? 0
      );
    }
  } finally {
    db.close();
  }
}

describe('local real-data regressions (Categories A-D)', () => {
  it('Category A & C: loads conversation_summaries.db read-only, filters subagents by default, ignores tempmediaStorage, and exposes archived/subagent metadata', async (t) => {
    const sqlite = await getSqliteIfAvailable();
    if (!sqlite) {
      t.skip('node:sqlite unavailable on this Node runtime');
      return;
    }

    await withTempGemini(async ({ geminiHome, env }) => {
      const agyDir = path.join(geminiHome, 'antigravity');
      const brainDir = path.join(agyDir, 'brain');
      const projectsDir = path.join(geminiHome, 'config', 'projects');
      const annDir = path.join(agyDir, 'annotations');
      fs.mkdirSync(brainDir, { recursive: true });
      fs.mkdirSync(projectsDir, { recursive: true });
      fs.mkdirSync(annDir, { recursive: true });

      fs.writeFileSync(
        path.join(projectsDir, 'proj-chief.json'),
        JSON.stringify({
          id: 'proj-chief',
          name: 'chief',
          projectResources: { resources: [{ folderUri: 'file:///Users/dev/chief' }] },
        })
      );

      // Non-session internal folder that must be skipped
      fs.mkdirSync(path.join(brainDir, 'tempmediaStorage'), { recursive: true });
      fs.writeFileSync(path.join(brainDir, 'tempmediaStorage', 'preview.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // Primary session whose transcript contains a misleading tool output file:///path/to/workspace
      const primaryLogs = path.join(brainDir, 'sess-primary', '.system_generated', 'logs');
      fs.mkdirSync(primaryLogs, { recursive: true });
      const primaryTranscript = path.join(primaryLogs, 'transcript_full.jsonl');
      fs.writeFileSync(
        primaryTranscript,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            created_at: '2026-12-27T20:00:00Z',
            content: '<USER_REQUEST>ship local test fixes for chief</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'GENERIC',
            created_at: '2026-12-27T20:01:00Z',
            content: 'Read SKILL.md example: file:///path/to/workspace',
          }),
        ].join('\n') + '\n'
      );
      const tPrimary = new Date('2026-12-27T20:01:00Z');
      fs.utimesSync(primaryTranscript, tPrimary, tPrimary);

      // Archived primary session
      const archivedLogs = path.join(brainDir, 'sess-archived', '.system_generated', 'logs');
      fs.mkdirSync(archivedLogs, { recursive: true });
      const archivedTranscript = path.join(archivedLogs, 'transcript.jsonl');
      fs.writeFileSync(
        archivedTranscript,
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-25T10:00:00Z',
          content: '<USER_REQUEST>older archived work</USER_REQUEST>',
        }) + '\n'
      );
      const tArchived = new Date('2026-12-25T10:00:00Z');
      fs.utimesSync(archivedTranscript, tArchived, tArchived);
      fs.writeFileSync(
        path.join(annDir, 'sess-archived.pbtxt'),
        'title:"Archived Session"  archived:true\n'
      );

      // Subagent worker session (empty title, agent_name + parent_conversation_id)
      const subLogs = path.join(brainDir, 'sess-worker-1', '.system_generated', 'logs');
      fs.mkdirSync(subLogs, { recursive: true });
      fs.writeFileSync(
        path.join(subLogs, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          created_at: '2026-12-27T20:02:00Z',
          content: 'Worker log referencing workerOnlyKeywordChief and file:///Users/dev/.gemini/antigravity/brain/sess-worker-1/.system_generated/tasks/task-5.log',
        }) + '\n'
      );

      createSqliteSummariesFixture(sqlite.DatabaseSync, path.join(agyDir, 'conversation_summaries.db'), [
        {
          conversation_id: 'sess-primary',
          title: 'Chief Local Dev',
          preview: 'Chief Local Dev',
          step_count: 2,
          last_modified_time: '2026-12-27 22:08:57.761346+00:00',
          workspace_uris: '["file:///Users/dev/chief"]',
          project_id: 'proj-chief',
        },
        {
          conversation_id: 'sess-archived',
          title: 'Archived Session',
          preview: 'Archived Session',
          step_count: 1,
          last_modified_time: '2026-12-25 10:00:00.000000+00:00',
          workspace_uris: '["file:///Users/dev/chief"]',
          project_id: 'proj-chief',
        },
        {
          conversation_id: 'sess-worker-1',
          title: '',
          preview: '',
          step_count: 1,
          last_modified_time: '2026-12-27 22:09:10.906642+00:00',
          workspace_uris: '["file:///Users/dev/chief"]',
          project_id: 'proj-chief',
          agent_name: 'coder-1',
          parent_conversation_id: 'sess-primary',
          nesting_depth: 1,
        },
      ]);

      // 1. list_projects: only real configured project, no tempmediaStorage, no inferred garbage, counts only primary sessions
      const projs = await invokeTool('list_projects', {}, { env });
      assert.equal(projs.totalProjects, 1);
      assert.equal(projs.unassignedSessionCount, 0);
      assert.equal(projs.projects[0].name, 'chief');
      assert.equal(projs.projects[0].sessionCount, 2);

      // 2. list_sessions default: excludes subagent worker & tempmediaStorage, exposes archived flag
      const sessDefault = await invokeTool('list_sessions', { project: 'chief' }, { env });
      assert.equal(sessDefault.totalSessions, 2);
      assert.equal(sessDefault.sessions.some((s) => s.conversationId === 'tempmediaStorage'), false);
      assert.equal(sessDefault.sessions.some((s) => s.conversationId === 'sess-worker-1'), false);
      assert.equal(sessDefault.sessions[0].conversationId, 'sess-primary');
      assert.equal(sessDefault.sessions[0].title, 'Chief Local Dev');
      assert.equal(sessDefault.sessions[0].updatedAt, '2026-12-27T22:08:57.761Z');
      assert.equal(sessDefault.sessions[1].archived, true);

      // 3. list_sessions(includeInternal: true): includes subagent with clean fallback title & parent metadata
      const sessWithInt = await invokeTool(
        'list_sessions',
        { project: 'chief', includeInternal: true },
        { env }
      );
      assert.equal(sessWithInt.totalSessions, 3);
      const worker = sessWithInt.sessions.find((s) => s.conversationId === 'sess-worker-1');
      assert.ok(worker);
      assert.equal(worker.title, '[subagent: coder-1]');
      assert.equal(worker.isSubagent, true);
      assert.equal(worker.agentName, 'coder-1');
      assert.equal(worker.parentConversationId, 'sess-primary');

      // 4. search_sessions excludes subagent by default, includes when includeInternal: true
      const searchDefault = await invokeTool(
        'search_sessions',
        { query: 'workerOnlyKeywordChief' },
        { env }
      );
      assert.equal(searchDefault.matchCount, 0);

      const searchInternal = await invokeTool(
        'search_sessions',
        { query: 'workerOnlyKeywordChief', includeInternal: true },
        { env }
      );
      assert.equal(searchInternal.matchCount, 1);
      assert.equal(searchInternal.matches[0].conversationId, 'sess-worker-1');

      // 5. read_session can always inspect a subagent directly by conversationId
      const readWorker = await invokeTool(
        'read_session',
        { conversationId: 'sess-worker-1', mode: 'summary' },
        { env }
      );
      assert.equal(readWorker.session.agentName, 'coder-1');
      assert.equal(readWorker.session.parentConversationId, 'sess-primary');

      // 6. AGY_DISABLE_SQLITE=1 fallback degrades gracefully without throwing
      const fallbackProjs = await invokeTool(
        'list_projects',
        {},
        { env: { ...env, AGY_DISABLE_SQLITE: '1' } }
      );
      assert.equal(fallbackProjs.geminiHomeExists, true);
      // Even without SQLite, Category B prevents /path/to/workspace or task-5.log from becoming projects!
      assert.equal(fallbackProjs.projects.some((p) => p.name === 'workspace'), false);
      assert.equal(fallbackProjs.projects.some((p) => p.name === 'task-5.log'), false);
    });
  });

  it('Category A security & hygiene: rejects symlinked conversation_summaries.db, handles corrupt DB, and emits zero stderr over stdio', async (t) => {
    const sqlite = await getSqliteIfAvailable();
    if (!sqlite) {
      t.skip('node:sqlite unavailable on this Node runtime');
      return;
    }

    await withTempGemini(async ({ base, geminiHome, env }) => {
      const agyDir = path.join(geminiHome, 'antigravity');
      const brainLogs = path.join(agyDir, 'brain', 'sess-1', '.system_generated', 'logs');
      fs.mkdirSync(brainLogs, { recursive: true });
      fs.writeFileSync(
        path.join(brainLogs, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          content: '<USER_REQUEST>Stdio sqlite check</USER_REQUEST>',
        }) + '\n'
      );

      // 1. Symlinked DB outside ~/.gemini must be rejected
      const outsideDb = path.join(base, 'outside.db');
      createSqliteSummariesFixture(sqlite.DatabaseSync, outsideDb, [
        {
          conversation_id: 'sess-1',
          title: 'LEAKED_OUTSIDE_TITLE',
          workspace_uris: '["file:///outside/repo"]',
        },
      ]);
      const dbLink = path.join(agyDir, 'conversation_summaries.db');
      fs.symlinkSync(outsideDb, dbLink);

      const resSym = await invokeTool('list_sessions', {}, { env });
      assert.equal(resSym.sessions[0].title, 'Stdio sqlite check');
      assert.notEqual(resSym.sessions[0].title, 'LEAKED_OUTSIDE_TITLE');
      fs.unlinkSync(dbLink);

      // 2. Corrupt DB degrades cleanly without throwing
      fs.writeFileSync(dbLink, 'NOT A VALID SQLITE DATABASE');
      const resCorrupt = await invokeTool('list_sessions', {}, { env });
      assert.equal(resCorrupt.totalSessions, 1);
      fs.unlinkSync(dbLink);

      // 3. Valid DB over real MCP stdio process emits ZERO bytes to stderr (no ExperimentalWarning leak!)
      createSqliteSummariesFixture(sqlite.DatabaseSync, dbLink, [
        {
          conversation_id: 'sess-1',
          title: 'Clean Stdio Title',
          workspace_uris: '["file:///Users/dev/app"]',
        },
      ]);

      const { code, stderr, outLines } = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SERVER_PATH], {
          env: { ...process.env, AGY_GEMINI_HOME: geminiHome },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderrBuf = '';
        child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
        child.stderr.on('data', (c) => (stderrBuf += c.toString('utf8')));
        child.on('error', reject);
        child.on('close', (exitCode) =>
          resolve({
            code: exitCode,
            stderr: stderrBuf,
            outLines: stdout.split('\n').filter(Boolean),
          })
        );
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'list_sessions', arguments: {} },
          }) + '\n'
        );
        child.stdin.end();
      });

      assert.equal(code, 0);
      assert.equal(stderr, '');
      const resp = JSON.parse(outLines[0]);
      const payload = JSON.parse(resp.result.content[0].text);
      assert.equal(payload.sessions[0].title, 'Clean Stdio Title');
    });
  });

  it('Category B: filters out internal session paths, log/code files, and prose file:// links while keeping real workspaces', () => {
    // Rejects bogus paths
    for (const bad of [
      'file:///Users/dev/.gemini/antigravity/brain/abc/.system_generated/steps/4/output.txt',
      'file:///Users/dev/.gemini/antigravity/brain/abc/.system_generated/tasks/task-5.log',
      '/Users/dev/.gemini/antigravity/brain/abc/.system_generated/steps/11101/output.txt./n/nHere',
      '/Users/dev/repo/src/hook.ts',
      '/Users/dev/repo/README.md',
    ]) {
      assert.equal(isPlausibleWorkspaceHint(bad), false, `Should reject non-workspace path: ${bad}`);
    }

    // Preserves real repo directories including dotted domain/repo names
    for (const good of [
      '/Users/dev/chief',
      '/Users/dev/chief.dev',
      '/Users/dev/example.com',
      'file:///C:/Users/Dev/alpha-web',
    ]) {
      assert.equal(isPlausibleWorkspaceHint(good), true, `Should accept real workspace path: ${good}`);
    }

    // Ignores bare file:// links outside metadata blocks
    const prose = 'See docs at file:///path/to/workspace or file:///Users/dev/notes.txt for examples.';
    assert.deepEqual(extractWorkspaceHintsFromText(prose), []);

    // Extracts structured workspace metadata
    const meta = [
      '<ADDITIONAL_METADATA>',
      'Command Working Directory: /Users/dev/chief.dev',
      'Active Workspaces:',
      '- file:///Users/dev/alpha-web',
      '- /Users/dev/.gemini/antigravity/brain/abc/.system_generated/steps/1/output.txt',
      '</ADDITIONAL_METADATA>',
    ].join('\n');
    assert.deepEqual(extractWorkspaceHintsFromText(meta), [
      '/Users/dev/chief.dev',
      'file:///Users/dev/alpha-web',
    ]);
  });

  it('Category D: keeps get_project_overview compact JSON within maxChars budget', async () => {
    await withTempGemini(async ({ geminiHome, env }) => {
      fs.mkdirSync(path.join(geminiHome, 'config', 'projects'), { recursive: true });
      fs.writeFileSync(
        path.join(geminiHome, 'config', 'projects', 'p1.json'),
        JSON.stringify({
          id: 'p1',
          name: 'Strict Budget Repo',
          projectResources: { resources: [{ folderUri: 'file:///Users/dev/strict-budget' }] },
        })
      );

      for (let i = 0; i < 6; i++) {
        const sessDir = path.join(geminiHome, 'antigravity', 'brain', `sess-b-${i}`);
        const logsDir = path.join(sessDir, '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        fs.writeFileSync(
          path.join(logsDir, 'transcript_full.jsonl'),
          [
            JSON.stringify({
              step_index: 0,
              source: 'USER_EXPLICIT',
              type: 'USER_INPUT',
              created_at: `2026-12-2${i}T10:00:00Z`,
              content: `<USER_REQUEST>Session ${i} prompt ${'A'.repeat(260)}</USER_REQUEST>\n<ADDITIONAL_METADATA>Active Workspaces:\n- /Users/dev/strict-budget\n</ADDITIONAL_METADATA>`,
            }),
            JSON.stringify({
              step_index: 1,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              created_at: `2026-12-2${i}T10:05:00Z`,
              content: `Session ${i} reply ${'B'.repeat(300)}`,
            }),
          ].join('\n') + '\n'
        );
        for (let a = 0; a < 4; a++) {
          fs.writeFileSync(path.join(sessDir, `art_${a}.md`), `Artifact ${a} body ${'C'.repeat(200)}\n`);
        }
      }

      const ov = await invokeTool(
        'get_project_overview',
        { project: 'p1', maxSessionsPerProject: 6, maxArtifactsPerSession: 4, maxChars: 3000 },
        { env }
      );
      const projectsPayloadLen = JSON.stringify(ov.projects).length;
      assert.ok(
        projectsPayloadLen <= 3000,
        `Expected projects payload <= 3000 chars, got ${projectsPayloadLen}`
      );
      assert.equal(ov.truncated, true);
    });
  });
});
