import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { redactSecrets } from '../src/redact.mjs';
import { ToolInputError, invokeTool } from '../src/tools.mjs';
import { extractWorkspaceHintsFromText } from '../src/transcript.mjs';

function withTempGemini(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rt-reg-'));
  const geminiHome = path.join(base, '.gemini');
  fs.mkdirSync(geminiHome, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ base, geminiHome, env: { AGY_GEMINI_HOME: geminiHome } }))
    .finally(() => fs.rmSync(base, { recursive: true, force: true }));
}

describe('red-team regressions (Findings 1-9)', () => {
  it('Finding 1: redacts secrets inside tool_calls.args and arguments_json and suppresses search oracle', async () => {
    await withTempGemini(async ({ geminiHome, env }) => {
      const sessDir = path.join(geminiHome, 'antigravity', 'brain', 'rt-toolcalls');
      const logsDir = path.join(sessDir, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });

      const gh1 = 'ghp_' + '9999999999abcdefghij1234567890abcd';
      const gh2 = 'ghp_' + '1234567890abcdefghij1234567890abcd';
      const lines = [
        JSON.stringify({
          step_index: 0,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Writing env file and running shell check.',
          tool_calls: [
            {
              id: 'call-1',
              name: 'write_to_file',
              args: {
                path: '.env',
                content: `NODE_ENV=prod\nDB_PASSWORD="toolCallSecretPass999"\nGH_KEY=${gh1}`,
              },
            },
            {
              id: 'call-2',
              name: 'run_command',
              arguments: JSON.stringify({ cmd: `echo hi\n${gh2}` }),
            },
            {
              id: 'call-3',
              name: 'exec_raw',
              arguments_json: `{"note":"hello\\nMY_SECRET_KEY=rawEscapedSecret987654"}`,
            },
          ],
        }),
      ];
      fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n');

      const turns = await invokeTool(
        'read_session',
        { conversationId: 'rt-toolcalls', mode: 'turns', maxChars: 12000 },
        { env }
      );
      const serialized = JSON.stringify(turns);
      assert.equal(serialized.includes('toolCallSecretPass999'), false);
      assert.equal(serialized.includes(gh1), false);
      assert.equal(serialized.includes(gh2), false);
      assert.equal(serialized.includes('rawEscapedSecret987654'), false);
      assert.ok(serialized.includes('[REDACTED]'));

      for (const secretProbe of ['toolCallSecretPass999', 'ghp_999999', 'ghp_123456', 'rawEscapedSecret987654']) {
        const res = await invokeTool('search_sessions', { query: secretProbe }, { env });
        assert.equal(res.matchCount, 0, `Secret oracle leaked for ${secretProbe}`);
      }
    });
  });

  it('Finding 2: suppresses PEM/PGP private key bodies crossing 64 KiB chunk boundaries in oversized JSONL lines', async () => {
    await withTempGemini(async ({ geminiHome, env }) => {
      const sessDir = path.join(geminiHome, 'antigravity', 'brain', 'rt-pem-chunk');
      const logsDir = path.join(sessDir, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });

      // Position PEM #1 across a 64 KiB chunk boundary in overflow (>512 KiB)
      // File read chunks are 64 KiB = 65536 bytes; 512 KiB = 8 * 65536 = 524288.
      // Put PEM #1 starting at ~589000 (just before 9 * 65536 = 589824) so it spans across 589824!
      const lead = 'X'.repeat(589000);
      const keyBody1 =
        'MIIE' + 'A'.repeat(1200) + 'CrossChunkSecretMarker777777' + 'B'.repeat(1200);
      const pem1 = `-----BEGIN RSA PRIVATE KEY-----\\n${keyBody1}\\n-----END RSA PRIVATE KEY-----`;
      const pgpKeyBody = 'lQHY' + 'C'.repeat(800) + 'PgpCrossChunkSecretMarker888' + 'D'.repeat(800);
      const pgp1 = `-----BEGIN PGP PRIVATE KEY BLOCK-----\\nVersion: GnuPG\\n\\n${pgpKeyBody}\\n-----END PGP PRIVATE KEY BLOCK-----`;

      const line1 = JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'GENERIC',
        content: `${lead} ${pem1} SafeMarkerAfterCrossChunkPem ${pgp1} SafeAfterPgp`,
      });

      // Also test PEM starting inside the 512 KiB prefix (around byte 523800) and ending in overflow!
      const prefixLead = 'Y'.repeat(523800);
      const pem2Body = 'MIIF' + 'E'.repeat(1200) + 'PrefixToOverflowSecretMarker999' + 'F'.repeat(1200);
      const pem2 = `-----BEGIN PRIVATE KEY-----\\n${pem2Body}\\n-----END PRIVATE KEY-----`;
      const line2 = JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'GENERIC',
        content: `${prefixLead} ${pem2} SafeAfterPrefixToOverflow`,
      });

      // Also test PEM BEGIN header split RIGHT ACROSS the exact 512 KiB (524288) prefix/overflow seam!
      const seamPrefix = '{"step_index":2,"source":"MODEL","type":"GENERIC","content":"';
      const seamBeginLeft = '-----BEGIN RSA ';
      const seamPadLen = 524288 - Buffer.byteLength(seamPrefix, 'utf8') - Buffer.byteLength(seamBeginLeft, 'utf8');
      const line3 =
        seamPrefix +
        'Z'.repeat(seamPadLen) +
        seamBeginLeft +
        'PRIVATE KEY-----\\nMIIE_SEAM_SECRET_1234567890\\n-----END RSA PRIVATE KEY----- SafeAfterSeamPem"}';

      fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), `${line1}\n${line2}\n${line3}\n`);

      for (const secretMarker of [
        'CrossChunkSecretMarker777777',
        'PgpCrossChunkSecretMarker888',
        'PrefixToOverflowSecretMarker999',
        'MIIE_SEAM_SECRET_1234567890',
      ]) {
        const res = await invokeTool('search_sessions', { query: secretMarker }, { env });
        assert.equal(res.matchCount, 0, `PEM cross-chunk secret leaked: ${secretMarker}`);
      }

      // Verify search still works cleanly after END footers
      const ok1 = await invokeTool('search_sessions', { query: 'SafeMarkerAfterCrossChunkPem' }, { env });
      assert.equal(ok1.matchCount, 1);
      const ok2 = await invokeTool('search_sessions', { query: 'SafeAfterPrefixToOverflow' }, { env });
      assert.equal(ok2.matchCount, 1);
      const ok3 = await invokeTool('search_sessions', { query: 'SafeAfterSeamPem' }, { env });
      assert.equal(ok3.matchCount, 1);
    });
  });

  it('Finding 3: redacts >256-char .env secrets, truncated encrypted PEM (standalone), PGP blocks, HTTPS creds, and lowercase bearer', async () => {
    const longTok = 'IQoJb3JpZ2luX2Vj' + 'Z'.repeat(420);
    const encPemTruncated = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'Proc-Type: 4,ENCRYPTED',
      'DEK-Info: AES-128-CBC,0123456789ABCDEF',
      '',
      'MIIEpAIBAAKCAQEAENCSECRET777',
      'SECONDLINE888',
    ].join('\n');
    const encPemEscaped =
      '-----BEGIN RSA PRIVATE KEY-----\\nProc-Type: 4,ENCRYPTED\\nDEK-Info: AES-128-CBC,0123456789ABCDEF\\n\\nMIIEpAIBAAKCAQEAESCAPEDSECRET777\\nSECONDLINE888';
    const pgpBlock = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'Version: GnuPG v2',
      '',
      'lQOYBGSecretPgpKeyBody1234567890abcdefghij',
      '-----END PGP PRIVATE KEY BLOCK-----',
    ].join('\n');

    // Test truncated encrypted PEM standalone (no following END block!)
    const redactedEncPem = redactSecrets(encPemTruncated);
    assert.equal(redactedEncPem, '[REDACTED_PRIVATE_KEY]');
    assert.equal(redactedEncPem.includes('ENCSECRET777'), false);
    assert.equal(redactedEncPem.includes('SECONDLINE888'), false);

    const redactedEncEsc = redactSecrets(encPemEscaped);
    assert.equal(redactedEncEsc, '[REDACTED_PRIVATE_KEY]');
    assert.equal(redactedEncEsc.includes('ESCAPEDSECRET777'), false);

    const input = [
      `AWS_SESSION_TOKEN=${longTok}`,
      `AWS_SESSION_TOKEN="${longTok}"`,
      `git clone https://alice:myGitSuperSecretPass99@github.com/org/repo.git`,
      `use bearer mySecretOpaqueBearerToken987654321`,
      pgpBlock,
    ].join('\n');

    const out = redactSecrets(input);
    assert.equal(out.includes('ZZZZZZZZZZZZ'), false);
    assert.equal(out.includes('myGitSuperSecretPass99'), false);
    assert.ok(out.includes('https://alice:[REDACTED]@github.com/org/repo.git'));
    assert.equal(out.includes('mySecretOpaqueBearerToken987654321'), false);
    assert.equal(out.includes('SecretPgpKeyBody'), false);

    // Also verify PGP multi-line block suppression in artifact search
    await withTempGemini(async ({ geminiHome, env }) => {
      const sessDir = path.join(geminiHome, 'antigravity', 'brain', 'rt-pgp-art');
      fs.mkdirSync(sessDir, { recursive: true });
      fs.writeFileSync(path.join(sessDir, 'notes.md'), `Intro\n${pgpBlock}\nVisibleFooterText\n`);

      const leaked = await invokeTool(
        'search_sessions',
        { query: 'SecretPgpKeyBody', scope: 'artifacts' },
        { env }
      );
      assert.equal(leaked.matchCount, 0);

      const visible = await invokeTool(
        'search_sessions',
        { query: 'VisibleFooterText', scope: 'artifacts' },
        { env }
      );
      assert.equal(visible.matchCount, 1);
    });
  });

  it('Finding 4: preserves normal prose, code calls, filenames, and $VAR env references without false redaction', () => {
    const samples = [
      'Basic authentication_flow and Basic internationalization support.',
      'The token: implementation_plan.md describes the architecture.',
      'Section secret: management covers best practices.',
      'const access_token = getAccessToken(req);',
      'OPENAI_API_KEY=$OPENAI_API_KEY',
      'const api_key = process.env.OPENAI_API_KEY;',
      'Visit https://github.com/org/repo.git or http://localhost:3000/status.',
    ];
    for (const s of samples) {
      assert.equal(redactSecrets(s), s, `False-positive redaction on: ${s}`);
    }
  });

  it('Finding 5: parseOversizedLinePrefix redacts secrets crossing the 600-char boundary before truncating', async () => {
    await withTempGemini(async ({ geminiHome, env }) => {
      const sessDir = path.join(geminiHome, 'antigravity', 'brain', 'rt-oversized-boundary');
      const logsDir = path.join(sessDir, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });

      const content =
        'P'.repeat(585) +
        'ghp_BOUNDARYSECRET1234567890abcdefghij ' +
        'B'.repeat(600000);
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        JSON.stringify({ step_index: 0, source: 'MODEL', type: 'GENERIC', content }) + '\n'
      );

      const res = await invokeTool(
        'read_session',
        { conversationId: 'rt-oversized-boundary', mode: 'turns', maxChars: 2000 },
        { env }
      );
      const text = JSON.stringify(res);
      assert.equal(text.includes('ghp_BOUNDARY'), false);
      assert.ok(text.includes('[REDACTED]'));
    });
  });

  it('Finding 6: enforces maxChars budgets strictly on read_session(turns/summary) and get_project_overview', async () => {
    await withTempGemini(async ({ geminiHome, env }) => {
      fs.mkdirSync(path.join(geminiHome, 'config', 'projects'), { recursive: true });
      fs.writeFileSync(
        path.join(geminiHome, 'config', 'projects', 'p1.json'),
        JSON.stringify({
          id: 'p1',
          name: 'Budget Project',
          projectResources: { resources: [{ folderUri: 'file:///home/dev/budget' }] },
        })
      );

      const sessDir = path.join(geminiHome, 'antigravity', 'brain', 'rt-budget');
      const logsDir = path.join(sessDir, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });

      const fiftyCalls = Array.from({ length: 50 }, (_, i) => ({
        id: `call-${i}-${'z'.repeat(200)}`,
        name: `tool_${i}_${'n'.repeat(200)}`,
        args: { payload: 'x'.repeat(500) },
      }));

      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>Budget stress test</USER_REQUEST>\n<ADDITIONAL_METADATA>Active Workspaces:\n- /home/dev/budget</ADDITIONAL_METADATA>',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'S'.repeat(5000),
            content: 'C'.repeat(4000),
            tool_calls: fiftyCalls,
          }),
        ].join('\n') + '\n'
      );

      // 15 artifacts each with 390-char summary and 500-char artifactType
      for (let i = 0; i < 15; i++) {
        fs.writeFileSync(path.join(sessDir, `doc_${i}.md`), `Body ${i}\n`);
        fs.writeFileSync(
          path.join(sessDir, `doc_${i}.md.metadata.json`),
          JSON.stringify({
            artifactType: 'T'.repeat(500),
            summary: 'M'.repeat(390),
          })
        );
      }

      const turns = await invokeTool(
        'read_session',
        { conversationId: 'rt-budget', mode: 'turns', offset: 1, limit: 1, maxChars: 200 },
        { env }
      );
      const turnsJson = JSON.stringify(turns);
      assert.ok(turnsJson.length < 1500, `turns overrun: ${turnsJson.length} chars`);
      assert.ok(turns.turns[0].status.length <= 64);
      assert.equal(turns.turns[0].toolCallsTruncated, true);

      const overview = await invokeTool(
        'get_project_overview',
        { maxChars: 500, maxArtifactsPerSession: 15 },
        { env }
      );
      const overviewJson = JSON.stringify(overview);
      assert.ok(overviewJson.length < 1800, `overview overrun: ${overviewJson.length} chars`);
      assert.equal(overview.truncated, true);
      assert.ok(overview.projects[0].recentSessions[0].artifacts.length < 15);

      const summary = await invokeTool(
        'read_session',
        { conversationId: 'rt-budget', mode: 'summary', maxChars: 500 },
        { env }
      );
      const summaryJson = JSON.stringify(summary);
      assert.ok(summaryJson.length < 2200, `summary overrun: ${summaryJson.length} chars`);
      assert.equal(summary.summary.artifactsTruncated, true);
    });
  });

  it('Finding 7: blocks intra-session symlinks to metadata sidecars, scratch, and .system_generated', async () => {
    await withTempGemini(async ({ geminiHome, env }) => {
      const sessDir = path.join(geminiHome, 'antigravity', 'brain', 'rt-intrasym');
      const logsDir = path.join(sessDir, '.system_generated', 'logs');
      const scratchDir = path.join(sessDir, 'scratch');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.mkdirSync(scratchDir, { recursive: true });

      fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), '{"step_index":0,"source":"MODEL","type":"PLANNER_RESPONSE","content":"hi"}\n');
      fs.writeFileSync(path.join(scratchDir, 'internal.txt'), 'SCRATCH_DATA');
      fs.writeFileSync(path.join(sessDir, 'real.md'), 'REAL_ARTIFACT');
      fs.writeFileSync(path.join(sessDir, 'real.md.metadata.json'), '{"summary":"sidecar"}');

      fs.symlinkSync(path.join(sessDir, 'real.md.metadata.json'), path.join(sessDir, 'link_meta.md'));
      fs.symlinkSync(path.join(scratchDir, 'internal.txt'), path.join(sessDir, 'link_scratch.md'));
      fs.symlinkSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        path.join(sessDir, 'link_transcript.md')
      );

      const listed = await invokeTool(
        'read_session',
        { conversationId: 'rt-intrasym', mode: 'artifacts' },
        { env }
      );
      assert.deepEqual(
        listed.artifacts.map((a) => a.name),
        ['real.md']
      );

      for (const blocked of ['link_meta.md', 'link_scratch.md', 'link_transcript.md']) {
        await assert.rejects(
          () =>
            invokeTool(
              'read_session',
              { conversationId: 'rt-intrasym', mode: 'artifact_content', artifactName: blocked },
              { env }
            ),
          ToolInputError
        );
      }
    });
  });

  it('Finding 8: strips inline closing metadata tags from extracted workspace hints', () => {
    const raw = [
      '<ADDITIONAL_METADATA>Command Working Directory: /home/dev/repo1</ADDITIONAL_METADATA>',
      'Active Workspaces:',
      '- /home/dev/repo2</ADDITIONAL_METADATA>',
    ].join('\n');
    const hints = extractWorkspaceHintsFromText(raw);
    assert.deepEqual(hints, ['/home/dev/repo1', '/home/dev/repo2']);
  });

  it('Finding 9: enforces additionalProperties: false at runtime across all 5 tools', async () => {
    await withTempGemini(async ({ env }) => {
      await assert.rejects(() => invokeTool('list_projects', { bogus: 1 }, { env }), ToolInputError);
      await assert.rejects(() => invokeTool('list_sessions', { bogus: 1 }, { env }), ToolInputError);
      await assert.rejects(
        () => invokeTool('get_project_overview', { bogus: 1 }, { env }),
        ToolInputError
      );
      await assert.rejects(
        () => invokeTool('search_sessions', { query: 'hi', bogus: 1 }, { env }),
        ToolInputError
      );
      await assert.rejects(
        () => invokeTool('read_session', { conversationId: 'abc', bogus: 1 }, { env }),
        ToolInputError
      );
    });
  });
});
