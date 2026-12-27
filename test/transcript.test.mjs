import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  readTranscriptTurns,
  resolveTranscriptSources,
  searchTranscript,
  summarizeTranscript,
} from '../src/transcript.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-transcript-test-'));
  return Promise.resolve()
    .then(() => fn(fs.realpathSync(dir)))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe('transcript: schema, ordering, chunking, malformed lines, and DoS limits', () => {
  it('parses Antigravity schema, unwraps USER_REQUEST, sorts non-monotonic step_index, and pairs FIFO tools', async () => {
    await withTempDir(async (root) => {
      const sessDir = path.join(root, 'antigravity', 'brain', 'sess-1');
      const logsDir = path.join(sessDir, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });

      const lines = [
        // Out-of-order step_index + CRLF + USER_IMPLICIT + unknown type + 3 tool_call arg variants
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-20T10:05:00Z',
          content: 'Finished refactoring the parser.',
          thinking: 'Private reasoning trace',
          input_tokens: 1000,
          output_tokens: 250,
          cache_read_tokens: 400,
        }),
        JSON.stringify({
          step_index: 0,
          source: 'USER_IMPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-20T10:00:00Z',
          content: 'Internal injected setup prompt',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-20T10:01:00Z',
          content:
            '<USER_REQUEST>Refactor the CSV parser for CRLF support</USER_REQUEST>\n<ADDITIONAL_METADATA>Active Workspaces:\n- /home/dev/csv-tool\n</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-20T10:02:00Z',
          content: 'Let me inspect the files.',
          tool_calls: [
            { id: 'c1', name: 'view_file', args: { path: 'src/csv.js' } },
            { id: 'c2', name: 'run_command', arguments: '{"cmd":"npm test"}' },
            { id: 'c3', name: 'grep_search', arguments_json: { query: 'CRLF' } },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          source: 'SYSTEM',
          type: 'GENERIC',
          created_at: '2026-12-20T10:02:10Z',
          content: 'Created At: 2026-12-20\nCompleted At: 2026-12-20\nfile contents here',
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'ERROR_MESSAGE',
          created_at: '2026-12-20T10:03:00Z',
          error: {
            short_error: 'ENOENT',
            user_error_message: 'File missing during test',
          },
        }),
        JSON.stringify({
          step_index: 6,
          source: 'FUTURE_SOURCE',
          type: 'FUTURE_TYPE',
          created_at: '2026-12-20T10:06:00Z',
          content: 'Forward-compatible step',
        }),
        '{broken truncated json line',
        'not json at all \x01\x02',
      ];

      fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), lines.join('\r\n') + '\r\n');

      const sources = resolveTranscriptSources(root, sessDir);
      assert.ok(sources.fullSource);
      assert.equal(sources.fullSource.isChunked, false);

      const summary = await summarizeTranscript(sources.fullSource);
      assert.equal(summary.stepCount, 7);
      assert.equal(summary.malformedLines, 2);
      assert.equal(summary.userTurnCount, 1); // excludes USER_IMPLICIT
      assert.equal(summary.assistantTurnCount, 2);
      assert.equal(summary.toolCallCount, 3);
      assert.equal(summary.errorCount, 1);
      assert.equal(summary.firstUserPrompt, 'Refactor the CSV parser for CRLF support');
      assert.equal(summary.lastAssistantMessage, 'Finished refactoring the parser.');
      assert.deepEqual(summary.tokenTotals, { input: 1000, output: 250, cacheRead: 400 });
      assert.equal(summary.recentErrors[0], 'File missing during test | ENOENT');

      const turns = await readTranscriptTurns(sources.fullSource, {
        offset: 0,
        limit: 20,
        includeThinking: false,
        includeToolResults: true,
        includeSystem: false,
      });

      // Sorted by step_index: 1 (USER_INPUT), 2 (PLANNER_RESPONSE), 4 (ERROR_MESSAGE), 5 (PLANNER_RESPONSE), 6 (FUTURE_TYPE)
      // Note step 0 is USER_IMPLICIT (excluded when includeSystem=false), step 3 has source=SYSTEM (excluded when includeSystem=false)
      assert.deepEqual(
        turns.turns.map((t) => t.stepIndex),
        [1, 2, 4, 5, 6]
      );
      assert.equal(turns.turns[0].content, 'Refactor the CSV parser for CRLF support');
      assert.equal(turns.turns[1].toolCalls.length, 3);
      assert.equal(turns.turns[1].toolCalls[0].name, 'view_file');
      assert.equal(turns.turns[1].toolCalls[1].name, 'run_command');
      assert.equal(turns.turns[1].toolCalls[2].name, 'grep_search');
      assert.equal(turns.turns[3].thinking, undefined);

      // With includeSystem: true and includeThinking: true, verify FIFO pairing on GENERIC step 3
      const allTurns = await readTranscriptTurns(sources.fullSource, {
        includeSystem: true,
        includeThinking: true,
        includeToolResults: true,
      });
      assert.deepEqual(
        allTurns.turns.map((t) => t.stepIndex),
        [0, 1, 2, 3, 4, 5, 6]
      );
      const genericTurn = allTurns.turns.find((t) => t.stepIndex === 3);
      assert.equal(genericTurn.pairedToolName, 'view_file');
      const finalTurn = allTurns.turns.find((t) => t.stepIndex === 5);
      assert.equal(finalTurn.thinking, 'Private reasoning trace');
    });
  });

  it('stitches chunked transcripts in numeric order across split JSON and UTF-8 boundaries', async () => {
    await withTempDir(async (root) => {
      const sessDir = path.join(root, 'antigravity-cli', 'brain', 'chunked-1');
      const chunksDir = path.join(sessDir, '.system_generated', 'logs', 'chunks', 'transcript_full');
      fs.mkdirSync(chunksDir, { recursive: true });

      const fullPayload = Buffer.from(
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>Build 🚀 rocket telemetry dashboard</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: 'Telemetry dashboard ready with orbital plots.',
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            content: 'Final check across chunk 10 succeeded.',
          }),
        ].join('\n') + '\n',
        'utf8'
      );

      // Split right inside the 4-byte rocket emoji and across 3 chunks named 1.jsonl, 2.jsonl, 10.jsonl
      const emojiOffset = fullPayload.indexOf(Buffer.from('🚀', 'utf8'));
      const cut1 = emojiOffset + 2; // middle of UTF-8 sequence!
      const cut2 = Math.floor((cut1 + fullPayload.length) / 2);

      fs.writeFileSync(path.join(chunksDir, '1.jsonl'), fullPayload.subarray(0, cut1));
      fs.writeFileSync(path.join(chunksDir, '2.jsonl'), fullPayload.subarray(cut1, cut2));
      fs.writeFileSync(path.join(chunksDir, '10.jsonl'), fullPayload.subarray(cut2));

      const sources = resolveTranscriptSources(root, sessDir);
      assert.ok(sources.fullSource);
      assert.equal(sources.fullSource.isChunked, true);
      assert.equal(sources.fullSource.files.length, 3);
      assert.ok(sources.fullSource.files[1].endsWith('2.jsonl'));
      assert.ok(sources.fullSource.files[2].endsWith('10.jsonl'));

      const summary = await summarizeTranscript(sources.fullSource);
      assert.equal(summary.stepCount, 3);
      assert.equal(summary.malformedLines, 0);
      assert.equal(summary.firstUserPrompt, 'Build 🚀 rocket telemetry dashboard');
      assert.equal(summary.lastAssistantMessage, 'Final check across chunk 10 succeeded.');
    });
  });

  it('handles 20MB+ synthetic JSONL with 10k lines and a 5MB single line fast with bounded memory', async () => {
    await withTempDir(async (root) => {
      const sessDir = path.join(root, 'antigravity', 'brain', 'huge-sess');
      const logsDir = path.join(sessDir, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const filePath = path.join(logsDir, 'transcript_full.jsonl');

      const fd = fs.openSync(filePath, 'w');
      try {
        const pad = 'x'.repeat(1600);
        for (let i = 0; i < 10000; i++) {
          const line =
            JSON.stringify({
              step_index: i,
              source: i % 2 === 0 ? 'USER_EXPLICIT' : 'MODEL',
              type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
              created_at: '2026-12-22T12:00:00Z',
              content:
                i === 0
                  ? '<USER_REQUEST>Stress test prompt</USER_REQUEST>'
                  : i === 7777
                    ? `NeedlePhraseAtStep7777 with secret ghp_${'A'.repeat(30)} ${pad}`
                    : `Normal step ${i} ${pad}`,
            }) + '\n';
          fs.writeSync(fd, line);
        }
        // Append a 5.5 MB single line containing a huge base64 blob and a marker near the end
        const hugeBlob = 'A'.repeat(5 * 1024 * 1024);
        const oversizedLine =
          JSON.stringify({
            step_index: 10000,
            source: 'MODEL',
            type: 'GENERIC',
            content: `data:image/png;base64,${hugeBlob} TailMarkerInsideOversizedLine`,
          }) + '\n';
        fs.writeSync(fd, oversizedLine);
      } finally {
        fs.closeSync(fd);
      }

      const stat = fs.statSync(filePath);
      assert.ok(stat.size > 20 * 1024 * 1024, `Expected >20MB fixture, got ${stat.size}`);

      const sources = resolveTranscriptSources(root, sessDir);
      const t0 = Date.now();
      const summary = await summarizeTranscript(sources.fullSource);
      const summaryMs = Date.now() - t0;

      assert.equal(summary.stepCount, 10001);
      assert.equal(summary.oversizedLines, 1);
      assert.equal(summary.firstUserPrompt, 'Stress test prompt');
      assert.ok(summaryMs < 10000, `Summary took too long: ${summaryMs}ms`);

      const turns = await readTranscriptTurns(sources.fullSource, {
        offset: 9998,
        limit: 5,
        maxChars: 4000,
        includeToolResults: true,
      });
      assert.equal(turns.totalSteps, 10001);
      assert.equal(turns.returnedCount, 3);
      assert.equal(turns.turns[2].oversized, true);
      assert.ok(JSON.stringify(turns).length < 8000);

      // Search finds normal needle and redacts adjacent secret
      const hits = await searchTranscript(sources.fullSource, 'NeedlePhraseAtStep7777');
      assert.equal(hits.length, 1);
      assert.equal(hits[0].stepIndex, 7777);
      assert.ok(hits[0].snippet.includes('[REDACTED]'));
      assert.equal(hits[0].snippet.includes('ghp_AAAA'), false);

      // Secret-oracle check: searching directly for the secret value yields 0 hits
      const oracleHits = await searchTranscript(sources.fullSource, 'ghp_AAAAAAAA');
      assert.equal(oracleHits.length, 0);

      // Search also finds marker in the overflow tail of the 5MB line without OOM
      const overflowHits = await searchTranscript(
        sources.fullSource,
        'TailMarkerInsideOversizedLine'
      );
      assert.equal(overflowHits.length, 1);
    });
  });
});
