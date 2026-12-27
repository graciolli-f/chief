import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  isInsideRoot,
  isSensitiveRelativePath,
  isValidArtifactName,
  isValidSegmentId,
  normalizeWorkspacePath,
  safeResolvePath,
  workspaceBasename,
  workspaceCompareKey,
} from '../src/paths.mjs';
import { redactSecrets } from '../src/redact.mjs';

describe('paths: workspace normalization & confinement', () => {
  it('normalizes Windows URIs and paths identically across App, CLI, and history.jsonl', () => {
    const appUri = normalizeWorkspacePath('file:///c%3A/Users/Alice/Projects/Repo/');
    const cliUri = normalizeWorkspacePath('file:///C:/users/Alice/Projects/Repo');
    const histPath = normalizeWorkspacePath('C:\\users\\Alice\\Projects\\Repo\\');

    assert.equal(appUri, 'C:/Users/Alice/Projects/Repo');
    assert.equal(cliUri, 'C:/users/Alice/Projects/Repo');
    assert.equal(histPath, 'C:/users/Alice/Projects/Repo');

    assert.equal(workspaceCompareKey(appUri), workspaceCompareKey(cliUri));
    assert.equal(workspaceCompareKey(cliUri), workspaceCompareKey(histPath));
    assert.equal(workspaceBasename(appUri), 'Repo');
  });

  it('normalizes POSIX file:// URIs with spaces and trailing slashes', () => {
    const p = normalizeWorkspacePath('file:///Users/alice/my%20app///');
    assert.equal(p, '/Users/alice/my app');
    assert.equal(workspaceBasename(p), 'my app');
    assert.equal(normalizeWorkspacePath('file://localhost/home/bob/repo/'), '/home/bob/repo');
    assert.equal(normalizeWorkspacePath('\\\\server\\share\\proj\\'), '//server/share/proj');
    // Malformed percent encoding degrades safely
    assert.equal(normalizeWorkspacePath('file:///home/alice/%ZZrepo'), '/home/alice/%ZZrepo');
  });

  it('prevents prefix-collision escapes in isInsideRoot', () => {
    assert.equal(isInsideRoot('/tmp/foo', '/tmp/foo'), true);
    assert.equal(isInsideRoot('/tmp/foo', '/tmp/foo/bar'), true);
    assert.equal(isInsideRoot('/tmp/foo', '/tmp/foobar'), false);
    assert.equal(isInsideRoot('/tmp/foo', '/etc/passwd'), false);
    assert.equal(isInsideRoot('/tmp/foo', '/tmp'), false);
  });

  it('rejects traversal, null bytes, encoded traversal, and sensitive names', () => {
    assert.equal(isValidSegmentId('4ba2460d-f523-45e8-afdd-d468ad5f58b5'), true);
    assert.equal(isValidSegmentId('../etc'), false);
    assert.equal(isValidSegmentId('a/b'), false);
    assert.equal(isValidSegmentId('a\\b'), false);
    assert.equal(isValidSegmentId('abc\0def'), false);
    assert.equal(isValidSegmentId('%2e%2e'), false);

    assert.equal(isValidArtifactName('implementation_plan.md'), true);
    assert.equal(isValidArtifactName('walkthrough.md'), true);
    assert.equal(isValidArtifactName('../secret.txt'), false);
    assert.equal(isValidArtifactName('%2e%2e%2fpasswd'), false);
    assert.equal(isValidArtifactName('sub/file.md'), false);
    assert.equal(isValidArtifactName('a\0b.md'), false);
    assert.equal(isValidArtifactName('.hidden'), false);
    assert.equal(isValidArtifactName('task.md.metadata.json'), false);
    assert.equal(isValidArtifactName('task.md.resolved.0'), false);
    assert.equal(isValidArtifactName('mcp_oauth_tokens.json'), false);
    assert.equal(isValidArtifactName('private.pem'), false);
    assert.equal(isValidArtifactName('.env.local'), false);

    assert.equal(isSensitiveRelativePath('mcp_oauth_tokens.json'), true);
    assert.equal(isSensitiveRelativePath('antigravity-oauth-token'), true);
    assert.equal(isSensitiveRelativePath('plugin_data/foo/state.json'), true);
    assert.equal(isSensitiveRelativePath('plugin-secrets.json'), true);
    assert.equal(isSensitiveRelativePath('antigravity/brain/id/id_rsa.key'), true);
    assert.equal(isSensitiveRelativePath('antigravity/brain/id/walkthrough.md'), false);
  });

  it('allows normal files even if parent directory above geminiHome contains word "secret"', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-secret-parent-'));
    try {
      const geminiDir = path.join(tmpBase, '.gemini');
      const noteFile = path.join(geminiDir, 'antigravity', 'brain', 'sess-1', 'notes.md');
      fs.mkdirSync(path.dirname(noteFile), { recursive: true });
      fs.writeFileSync(noteFile, '# Safe note\n');

      const realGemini = fs.realpathSync(geminiDir);
      const resolved = safeResolvePath(realGemini, realGemini, noteFile);
      assert.ok(resolved);
      assert.equal(resolved.realPath, fs.realpathSync(noteFile));
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});

describe('redactSecrets', () => {
  it('redacts realistic API keys, tokens, JWTs, PEM blocks, connection strings, and .env secrets', () => {
    const fakeGh = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6';
    const fakeGhPat = 'github_pat_' + '11ABCDEF0123456789_abcdefghijklmnop';
    const fakeAws = 'AKIAIOSFODNN7EXAMPLE';
    const fakeAwsSecret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const fakeGemini = 'AIzaSyD-ExampleKey1234567890abcdefghijk';
    const fakeOpenAi = 'sk-proj-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
    const fakeAnthropic = 'sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz012345';
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const fakePem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtestfakekeydata0123456789abcdef',
      'morefakebase64lines0123456789abcdef==',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const input = [
      `GitHub: ${fakeGh} and ${fakeGhPat}`,
      `AWS: ${fakeAws} AWS_SECRET_ACCESS_KEY=${fakeAwsSecret}`,
      `Gemini: ${fakeGemini}`,
      `OpenAI: ${fakeOpenAi} Anthropic: ${fakeAnthropic}`,
      `Authorization: Bearer ${fakeJwt}`,
      `DB: postgres://admin:SuperSecretPass99@db.example.com:5432/app`,
      `DATABASE_PASSWORD="my secret pass 123"`,
      `MY_CUSTOM_TOKEN=supersecretvalue98765`,
      fakePem,
    ].join('\n');

    const out = redactSecrets(input);
    for (const secret of [
      fakeGh,
      fakeGhPat,
      fakeAws,
      fakeAwsSecret,
      fakeGemini,
      fakeOpenAi,
      fakeAnthropic,
      fakeJwt,
      'SuperSecretPass99',
      'my secret pass 123',
      'supersecretvalue98765',
      'MIIEowIBAAKCAQEAtestfakekeydata',
    ]) {
      assert.equal(out.includes(secret), false, `Expected secret to be redacted: ${secret}`);
    }
    assert.ok(out.includes('[REDACTED]'));
    assert.ok(out.includes('[REDACTED_PRIVATE_KEY]'));
  });

  it('preserves normal prose, UUIDs, placeholders, and non-secret code', () => {
    const normal = [
      'Session 4ba2460d-f523-45e8-afdd-d468ad5f58b5 updated src/server.mjs.',
      'Check token budget limits: input_tokens: 12000, output_tokens: 450.',
      'Example config: API_KEY=<YOUR_API_KEY> and AUTH_TOKEN=${AUTH_TOKEN}.',
      'Schema type: "token": "string", "secret": "boolean".',
    ].join('\n');

    assert.equal(redactSecrets(normal), normal);
  });
});
