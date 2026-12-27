import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { handleJsonRpcLine } from '../src/mcp.mjs';
import { invokeTool } from '../src/tools.mjs';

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

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-arch-reg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { AGY_GEMINI_HOME: root };
  const sessionRel = 'antigravity/brain/s1';
  const logsRel = `${sessionRel}/.system_generated/logs`;
  const file = (rel) => path.join(root, rel);
  fs.mkdirSync(file(sessionRel), { recursive: true });

  const put = (rel, value) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const writeTranscript = (rows) =>
    put(`${logsRel}/transcript_full.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n'));
  const call = (name, args = {}) => invokeTool(name, args, { env });

  return { root, env, file, put, writeTranscript, call, sessionRel, logsRel };
}

describe('architectural pillars (Pillars 1-4)', () => {
  it('Pillar 1: streams large multi-byte UTF-8 artifacts without stalling and scans oversized lines with accurate step_index, line numbers, snippets, and truncation', async (t) => {
    const { put, writeTranscript, call, sessionRel } = createFixture(t);

    // 1. Multi-byte UTF-8 artifact > 4 MiB advances cleanly at offset 1,400,000
    put(`${sessionRel}/utf8-big.md`, '文'.repeat(1_500_000));
    const page = await call('read_session', {
      conversationId: 's1',
      mode: 'artifact_content',
      artifactName: 'utf8-big.md',
      offset: 1_400_000,
      maxChars: 200,
    });
    assert.equal(page.returnedChars, 200);
    assert.equal(page.hasMore, true);

    // 2. Physical blank lines counted accurately in Markdown artifact search
    put(`${sessionRel}/notes.md`, '# Notes\n\n\nTask: update dep\n\nReadItHere');
    const mdHit = await call('search_sessions', { query: 'ReadItHere', scope: 'artifacts' });
    assert.equal(mdHit.matches[0]?.lineNumber, 6);

    // 3. Single-line text artifact > 256 KiB is searched completely without silent drop
    put(`${sessionRel}/export.txt`, 'Normal text. '.repeat(34000) + 'BeneathTheFold');
    const longArtHit = await call('search_sessions', { query: 'BeneathTheFold', scope: 'artifacts' });
    assert.equal(longArtHit.matchCount, 1);

    // 4. Oversized transcript line (> 512 KiB): searches bytes 600..512 KiB AND preserves recorded step_index on tail hits
    writeTranscript([
      {
        step_index: 7,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `${'A'.repeat(3000)}MarkerInMiddle${'B'.repeat(600_000)}MarkerInTail`,
      },
      {
        step_index: 8,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'Please take notes',
      },
      {
        step_index: 9,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'Save notes',
      },
      {
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `${'a'.repeat(45)}correctlyLocalizedSearchResult${'b'.repeat(40)}`,
      },
    ]);

    const midHit = await call('search_sessions', { query: 'MarkerInMiddle', scope: 'transcripts' });
    assert.equal(midHit.matchCount, 1);
    assert.equal(midHit.matches[0].stepIndex, 7);

    const tailHit = await call('search_sessions', { query: 'MarkerInTail', scope: 'transcripts' });
    assert.equal(tailHit.matchCount, 1);
    assert.equal(tailHit.matches[0].stepIndex, 7);

    // 5. Last-session limit reports truncated: true when more matches exist
    const limHit = await call('search_sessions', { query: 'notes', scope: 'transcripts', limit: 1 });
    assert.equal(limHit.matchCount, 1);
    assert.equal(limHit.truncated, true);

    // 6. Snippet respects maxSnippetChars AND keeps full matching phrase when it fits
    const query = 'correctlyLocalizedSearchResult';
    const snipHit = await call('search_sessions', {
      query,
      scope: 'transcripts',
      maxSnippetChars: 40,
    });
    const snippet = snipHit.matches[0].snippet;
    assert.ok(snippet.length <= 40, `Snippet exceeded 40 chars: ${snippet.length}`);
    assert.ok(snippet.includes(query), `Snippet clipped query: ${snippet}`);
  });

  it('Pillar 2: emits compact MCP JSON and enforces Option A serialized content-payload budgets across all budgeted modes', async (t) => {
    const { env, put, writeTranscript, call, sessionRel } = createFixture(t);

    writeTranscript([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>Review my project</USER_REQUEST>\n<ADDITIONAL_METADATA>Active Workspaces:\n- /work/alpha\n</ADDITIONAL_METADATA>',
      },
      ...Array.from({ length: 5 }, (_, i) => ({
        step_index: i + 1,
        source: 'MODEL',
        type: 'ERROR_MESSAGE',
        error: 'file not found '.repeat(21),
      })),
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: 'console.log("Hello, World!")\n'.repeat(150),
      },
    ]);

    for (let i = 0; i < 12; i++) {
      const name = `${sessionRel}/report${i}.md`;
      put(name, 'Content');
      put(`${name}.metadata.json`, { summary: 'Text '.repeat(80) });
    }

    // 1. Compact MCP wire JSON matches serialized size with no pretty-print inflation
    const rpcReply = await handleJsonRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_project_overview', arguments: { maxChars: 1000, maxArtifactsPerSession: 0 } },
      }),
      { env }
    );
    const wireText = rpcReply.result.content[0].text;
    assert.equal(wireText, JSON.stringify(JSON.parse(wireText)));

    // 2. Option A: get_project_overview budgets serialized `projects` payload <= maxChars
    const ov500 = await call('get_project_overview', { maxChars: 500 });
    assert.ok(
      JSON.stringify(ov500.projects).length <= 500,
      `projects payload exceeded 500: ${JSON.stringify(ov500.projects).length}`
    );

    // 3. read_session(mode="artifacts") respects maxChars across summaries and preserves pagination
    const arts = await call('read_session', {
      conversationId: 's1',
      mode: 'artifacts',
      maxChars: 200,
    });
    assert.ok(JSON.stringify(arts.artifacts).length <= 200);
    assert.equal(arts.truncatedByBudget, true);
    assert.equal(arts.hasMore, true);

    // 4. read_session(mode="summary") shares budget across recentErrors
    const sum = await call('read_session', {
      conversationId: 's1',
      mode: 'summary',
      maxChars: 200,
    });
    assert.ok(sum.summary.recentErrors.join('').length <= 200);

    // 5. read_session(mode="turns") fits escaped JSON code turn within maxChars
    const turns = await call('read_session', {
      conversationId: 's1',
      mode: 'turns',
      offset: 6,
      limit: 1,
      maxChars: 200,
    });
    assert.ok(
      JSON.stringify(turns.turns).length <= 200,
      `turns payload exceeded 200: ${JSON.stringify(turns.turns).length}`
    );
  });

  it('Pillar 3: zero-write closed WAL SQLite, live WAL freshness, freshness-first merge, root workspacePaths, and SQLite step_count fallback', async (t) => {
    const sqlite = await getSqliteIfAvailable();
    if (!sqlite) {
      t.skip('node:sqlite unavailable on this Node runtime');
      return;
    }

    const { file, put, call } = createFixture(t);
    const dbPath = file('antigravity/conversation_summaries.db');

    // Create WAL DB and close cleanly (no -wal/-shm left behind)
    {
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        db.exec(`
          PRAGMA journal_mode = WAL;
          CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT,
            project_id TEXT,
            last_modified_time TEXT,
            step_count INTEGER,
            workspace_uris TEXT
          );
          INSERT INTO conversation_summaries VALUES
            ('s1', 'New title', 'proj2', '2026-11-01 20:00:01.123456+00:00', 16, '["file:///proj2"]');
        `);
      } finally {
        db.close();
      }
    }

    // 1. Closed WAL DB creates zero sidecar files (-wal / -shm)
    const before = fs.readdirSync(file('antigravity')).sort();
    await call('list_sessions');
    assert.deepEqual(fs.readdirSync(file('antigravity')).sort(), before);

    // 2. Top-level workspacePaths in config/projects/*.json + freshness-first merge against stale 2024 JSON cache
    put('config/projects/proj1.json', { id: 'proj1', workspacePaths: ['/proj1'] });
    put('config/projects/proj2.json', { id: 'proj2', workspacePaths: ['/proj2'] });
    put('antigravity/cache/conversation_metadata.json', {
      conversations: {
        s1: {
          summary: {
            Title: 'Stale title',
            ProjectID: 'proj1',
            UpdatedAt: '2024-01-01T00:00:00Z',
            WorkspaceURIs: ['file:///proj1'],
          },
        },
      },
    });
    const [sess] = (await call('list_sessions')).sessions;
    assert.equal(sess.project, 'proj2');
    assert.equal(sess.title, 'New title');

    // 3. SQLite step_count preserved in get_project_overview when no local transcript exists
    const ov = await call('get_project_overview', { project: 'proj2' });
    assert.equal(ov.projects[0].recentSessions[0].stepCount, 16);

    // 4. Live writer with active -wal/-shm still returns fresh uncommitted-to-main-db WAL updates
    const liveWriter = new sqlite.DatabaseSync(dbPath);
    try {
      liveWriter.exec("UPDATE conversation_summaries SET title = 'Live WAL Title' WHERE conversation_id = 's1'");
      const [liveSess] = (await call('list_sessions')).sessions;
      assert.equal(liveSess.title, 'Live WAL Title');
    } finally {
      liveWriter.close();
    }
  });

  it('Pillar 4: excludes user request from workspace hints, ignores 0-byte logs for chunks, sorts before FIFO tool pairing, and compares timestamps numerically', async (t) => {
    const { put, writeTranscript, call, logsRel } = createFixture(t);

    // 1. Zero-byte transcript_full.jsonl falls back to chunks/transcript_full/1.jsonl
    put(`${logsRel}/transcript_full.jsonl`, '');
    put(
      `${logsRel}/chunks/transcript_full/1.jsonl`,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>Explain this log.\nCommand Working Directory: /work/example\n</USER_REQUEST>\n<ADDITIONAL_METADATA>Active Workspaces:\n- /work/alpha\n</ADDITIONAL_METADATA>',
      }) + '\n'
    );

    const projs = await call('list_projects');
    assert.equal(projs.projects[0].name, 'alpha');

    const chunkTurns = await call('read_session', { conversationId: 's1', mode: 'turns' });
    assert.equal(chunkTurns.totalSteps, 1);

    // 2. Out-of-order steps pair FIFO tool names in logical step_index order + numeric fractional-second timestamp bounds
    writeTranscript([
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-07-01T12:00:00Z',
        tool_calls: [{ name: 'read_file' }],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-07-01T12:00:00.900Z',
        tool_calls: [{ name: 'list_directory' }],
      },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'List output' },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', content: 'File output' },
    ]);

    const orderedTurns = await call('read_session', { conversationId: 's1', mode: 'turns' });
    assert.deepEqual(
      orderedTurns.turns.filter((x) => x.type === 'GENERIC').map((x) => x.pairedToolName),
      ['list_directory', 'read_file']
    );

    const summary = await call('read_session', { conversationId: 's1', mode: 'summary' });
    assert.equal(Date.parse(summary.summary.firstTimestamp), Date.parse('2026-07-01T12:00:00Z'));
    assert.equal(Date.parse(summary.summary.lastTimestamp), Date.parse('2026-07-01T12:00:00.900Z'));
  });

  it('Streaming seam hardening: blocks PEM & token redaction bypasses across 64 KiB seams, blocks cross-window search oracle, and reports same-session artifact truncation', async (t) => {
    const { put, writeTranscript, call, sessionRel, logsRel } = createFixture(t);

    // 1. Secret oracle across exact 64 KiB boundary in an oversized (>512 KiB) JSONL line
    const linePrefix = '{"step_index":0,"source":"MODEL","type":"GENERIC","content":"';
    const splitLeft = 'ghp_SEAM';
    const pad1 = 65536 - Buffer.byteLength(linePrefix, 'utf8') - Buffer.byteLength(splitLeft, 'utf8');
    put(
      `${logsRel}/transcript_full.jsonl`,
      `${linePrefix}${'X'.repeat(pad1)} ${splitLeft}1234567890abcdefghijklmnop ${'Y'.repeat(550000)} TailEndMarker"}\n`
    );
    const oracleHit = await call('search_sessions', { query: 'ghp_SEAM', scope: 'transcripts' });
    assert.equal(oracleHit.matchCount, 0, 'Secret straddling 64 KiB window must not match');
    const tailHit = await call('search_sessions', { query: 'TailEndMarker', scope: 'transcripts' });
    assert.equal(tailHit.matchCount, 1, 'Legitimate match in final guard tail must still match via flush()');

    // 2. PEM private key and ghp_ token straddling exact 130,560 single-line flush seam in artifact_content
    const pemLeft = '-----BEGIN RSA ';
    const padPem = 130560 - pemLeft.length;
    put(
      `${sessionRel}/longpem.txt`,
      `${'A'.repeat(padPem)}${pemLeft}PRIVATE KEY-----\\nMIIE_SPLIT_SECRET_999999\\n-----END RSA PRIVATE KEY----- ${'B'.repeat(2000)}`
    );
    const pemSlice = await call('read_session', {
      conversationId: 's1',
      mode: 'artifact_content',
      artifactName: 'longpem.txt',
      offset: 130530,
      maxChars: 200,
    });
    assert.equal(pemSlice.content.includes('MIIE_SPLIT_SECRET_999999'), false);
    assert.ok(pemSlice.content.includes('[REDACTED_PRIVATE_KEY]'));

    const tokLeft = 'ghp_SPLIT';
    const padTok = 130560 - tokLeft.length;
    put(
      `${sessionRel}/longtok.txt`,
      `${'A'.repeat(padTok - 1)} ${tokLeft}1234567890abcdefghijklmnop ${'B'.repeat(2000)}`
    );
    const tokSlice = await call('read_session', {
      conversationId: 's1',
      mode: 'artifact_content',
      artifactName: 'longtok.txt',
      offset: 130530,
      maxChars: 200,
    });
    assert.equal(tokSlice.content.includes('ghp_SPLIT'), false);
    assert.ok(tokSlice.content.includes('[REDACTED]'));

    // 3. Same-session transcript + artifact hits with limit=1 reports truncated: true
    writeTranscript([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'uniqueKeywordInBoth',
      },
    ]);
    put(`${sessionRel}/art.md`, 'uniqueKeywordInBoth\n');
    const bothRes = await call('search_sessions', { query: 'uniqueKeywordInBoth', limit: 1 });
    assert.equal(bothRes.matchCount, 1);
    assert.equal(bothRes.truncated, true);
  });
});
