import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '..', 'src', 'server.mjs');

function runMcpSession(linesToSend, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, ...envOverrides },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const outLines = stdout.split('\n').filter((l) => l.length > 0);
      resolve({ code, stdout, stderr, outLines });
    });

    for (const line of linesToSend) {
      child.stdin.write(line);
    }
    child.stdin.end();
  });
}

describe('MCP stdio server end-to-end JSON-RPC 2.0 compliance', () => {
  it('completes initialize, notifications/initialized, ping, tools/list, and tools/call with valid stdout-only frames', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-stdio-'));
    try {
      const geminiHome = path.join(tmp, '.gemini');
      const sessDir = path.join(geminiHome, 'antigravity', 'brain', 'stdio-sess-1');
      fs.mkdirSync(path.join(sessDir, '.system_generated', 'logs'), { recursive: true });
      fs.writeFileSync(
        path.join(sessDir, '.system_generated', 'logs', 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-26T10:00:00Z',
          content: '<USER_REQUEST>Check stdio MCP handshake</USER_REQUEST>',
        }) + '\n'
      );

      const requests = [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }) + '\r\n', // CRLF check
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n', // notification: NO response
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n',
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) + '\n',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'list_sessions', arguments: {} },
        }) + '\n',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'read_session', arguments: { conversationId: 'stdio-sess-1', mode: 'summary' } },
        }) + '\n',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'unknown_tool', arguments: {} },
        }) + '\n',
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'read_session', arguments: { conversationId: '../etc/passwd' } },
        }) + '\n',
        '{not valid json\n',
        JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'nonexistent/method' }) + '\n',
        JSON.stringify({ jsonrpc: '1.0', id: 9, method: 'ping' }) + '\n',
      ];

      const { code, stderr, outLines } = await runMcpSession(requests, {
        AGY_GEMINI_HOME: geminiHome,
      });

      assert.equal(code, 0);
      assert.equal(stderr, '');

      // Every single stdout line MUST parse as valid JSON-RPC 2.0
      const responses = outLines.map((line) => JSON.parse(line));
      assert.equal(responses.length, 10); // 11 messages minus 1 notification = 10 responses

      // 1: initialize
      assert.equal(responses[0].id, 1);
      assert.equal(responses[0].result.protocolVersion, '2024-11-05');
      assert.equal(responses[0].result.serverInfo.name, 'agy-sessions');

      // 2: ping
      assert.equal(responses[1].id, 2);
      assert.deepEqual(responses[1].result, {});

      // 3: tools/list
      assert.equal(responses[2].id, 3);
      const toolNames = responses[2].result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, [
        'list_projects',
        'list_sessions',
        'get_project_overview',
        'search_sessions',
        'read_session',
      ]);
      for (const tool of responses[2].result.tools) {
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
      }

      // 4: list_sessions
      assert.equal(responses[3].id, 4);
      const listPayload = JSON.parse(responses[3].result.content[0].text);
      assert.equal(listPayload.totalSessions, 1);
      assert.equal(listPayload.sessions[0].conversationId, 'stdio-sess-1');

      // 5: read_session
      assert.equal(responses[4].id, 5);
      const readPayload = JSON.parse(responses[4].result.content[0].text);
      assert.equal(readPayload.summary.firstUserPrompt, 'Check stdio MCP handshake');

      // 6: unknown tool -> -32602
      assert.equal(responses[5].id, 6);
      assert.equal(responses[5].error.code, -32602);

      // 7: path traversal -> isError: true
      assert.equal(responses[6].id, 7);
      assert.equal(responses[6].result.isError, true);

      // 8: parse error -> -32700
      assert.equal(responses[7].id, null);
      assert.equal(responses[7].error.code, -32700);

      // 9: method not found -> -32601
      assert.equal(responses[8].id, 8);
      assert.equal(responses[8].error.code, -32601);

      // 10: invalid JSON-RPC version -> -32600
      assert.equal(responses[9].id, 9);
      assert.equal(responses[9].error.code, -32600);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects oversized stdin frames cleanly without crashing', async () => {
    const hugeLine = '{"jsonrpc":"2.0","id":1,"method":"ping","pad":"' + 'A'.repeat(2.5 * 1024 * 1024) + '"}\n';
    const followUp = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n';
    const { code, stderr, outLines } = await runMcpSession([hugeLine, followUp]);

    assert.equal(code, 0);
    assert.equal(stderr, '');
    const responses = outLines.map((l) => JSON.parse(l));
    assert.equal(responses.length, 2);
    assert.equal(responses[0].error.code, -32600);
    assert.equal(responses[1].id, 2);
    assert.deepEqual(responses[1].result, {});
  });
});
