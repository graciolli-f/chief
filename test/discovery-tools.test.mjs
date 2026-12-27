import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ToolInputError, invokeTool } from '../src/tools.mjs';

function createFixtureGeminiHome() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fixture-'));
  const geminiHome = path.join(base, '.gemini');
  const outsideFile = path.join(base, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE_FILE_CONTENT\n');

  // Sensitive files inside ~/.gemini that MUST be blocked/ignored
  fs.mkdirSync(path.join(geminiHome, 'plugin_data', 'foo'), { recursive: true });
  fs.writeFileSync(path.join(geminiHome, 'mcp_oauth_tokens.json'), '{"access_token":"secret_oauth_123456"}');
  fs.writeFileSync(path.join(geminiHome, 'antigravity-oauth-token'), 'ya29.fake_oauth_token_1234567890abcdef');
  fs.writeFileSync(path.join(geminiHome, 'plugin-secrets.json'), '{"key":"secret1234567890"}');
  fs.writeFileSync(path.join(geminiHome, 'plugin_data', 'foo', 'state.json'), '{"secret":"xyz"}');

  // Backup dir that MUST be ignored
  const backupSess = path.join(geminiHome, 'antigravity-backup', 'brain', 'backup-only-sess');
  fs.mkdirSync(path.join(backupSess, '.system_generated', 'logs'), { recursive: true });
  fs.writeFileSync(
    path.join(backupSess, '.system_generated', 'logs', 'transcript.jsonl'),
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Backup duplicate' }) + '\n'
  );

  // Project configs
  const projectsDir = path.join(geminiHome, 'config', 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectsDir, 'proj-alpha.json'),
    JSON.stringify({
      id: 'proj-alpha',
      name: 'Alpha Web',
      projectResources: {
        resources: [{ folderUri: 'file:///c%3A/Users/Dev/alpha-web/' }],
      },
    })
  );
  fs.writeFileSync(
    path.join(projectsDir, 'default-cli-project.json'),
    JSON.stringify({
      id: 'default-cli-project',
      name: 'Default CLI Project',
      projectResources: {},
    })
  );

  // 1. App session linked via Windows URI in transcript metadata + annotation pbtxt + artifacts + hostile symlinks
  const appSess = path.join(geminiHome, 'antigravity', 'brain', 'sess-app-1');
  fs.mkdirSync(path.join(appSess, '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, 'antigravity', 'annotations'), { recursive: true });
  fs.writeFileSync(
    path.join(geminiHome, 'antigravity', 'annotations', 'sess-app-1.pbtxt'),
    'title: "Fix \\"hero\\" header layout"\n'
  );
  const appTranscriptPath = path.join(appSess, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.writeFileSync(
    appTranscriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-20T10:00:00Z',
        content:
          '<USER_REQUEST>Fix the hero header spacing on mobile</USER_REQUEST>\n<ADDITIONAL_METADATA>Active Workspaces:\n- file:///C:/users/Dev/alpha-web\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T10:02:00Z',
        content: 'Updated header padding and responsive grid breakpoint.',
      }),
    ].join('\n') + '\n'
  );
  const oldTime = new Date('2026-12-20T10:02:00Z');
  fs.utimesSync(appTranscriptPath, oldTime, oldTime);

  // Artifacts in sess-app-1
  const pemArtContent = [
    '# Deployment Plan',
    '',
    'Step 1: Configure staging cluster.',
    '-----BEGIN PRIVATE KEY-----',
    'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCsecretBodyLine1',
    'secretBodyLine2UniqueMarker9999999999999999999999999999999999999',
    '-----END PRIVATE KEY-----',
    'Step 2: Verify smoke tests on Alpha Web.',
  ].join('\n');
  fs.writeFileSync(path.join(appSess, 'plan.md'), pemArtContent);
  fs.writeFileSync(
    path.join(appSess, 'plan.md.metadata.json'),
    JSON.stringify({
      artifactType: 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN',
      summary: 'Staging deployment plan for Alpha Web',
      updatedAt: '2026-12-20T10:03:00Z',
      userFacing: true,
    })
  );
  fs.writeFileSync(path.join(appSess, 'plan.md.resolved.0'), 'old resolved copy');
  fs.writeFileSync(path.join(appSess, 'screenshot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
  fs.writeFileSync(path.join(appSess, 'raw.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]));
  // Hostile symlinks inside sess-app-1
  fs.symlinkSync(outsideFile, path.join(appSess, 'escape.md'));
  fs.symlinkSync(path.join(geminiHome, 'mcp_oauth_tokens.json'), path.join(appSess, 'oauth_link.md'));
  fs.symlinkSync(appSess, path.join(geminiHome, 'antigravity', 'brain', 'loop-link'));

  // 2. CLI session with conversation_metadata.json, history.jsonl, and an internal session
  const cliSess = path.join(geminiHome, 'antigravity-cli', 'brain', 'sess-cli-1');
  fs.mkdirSync(path.join(cliSess, '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, 'antigravity-cli', 'cache'), { recursive: true });
  fs.writeFileSync(
    path.join(cliSess, '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-24T09:00:00Z',
        content: '<USER_REQUEST>Add retry backoff to webhook worker</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-24T09:05:00Z',
        content: 'Added exponential jitter backoff for webhook deliveries.',
      }),
    ].join('\n') + '\n'
  );

  const internalSess = path.join(geminiHome, 'antigravity-cli', 'brain', 'sess-cli-internal');
  fs.mkdirSync(path.join(internalSess, '.system_generated', 'logs'), { recursive: true });
  fs.writeFileSync(
    path.join(internalSess, '.system_generated', 'logs', 'transcript.jsonl'),
    JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'Title gen' }) + '\n'
  );

  fs.writeFileSync(
    path.join(geminiHome, 'antigravity-cli', 'cache', 'conversation_metadata.json'),
    JSON.stringify({
      conversations: {
        'sess-cli-1': {
          is_internal: false,
          last_modified_time: '2026-12-24T09:05:00Z',
          summary: {
            ID: 'sess-cli-1',
            Title: 'Webhook Retry Backoff',
            ProjectID: 'proj-alpha',
            WorkspaceURIs: ['file:///C:/Users/Dev/alpha-web'],
            UpdatedAt: '2026-12-24T09:05:00Z',
          },
        },
        'sess-cli-internal': {
          is_internal: true,
          last_modified_time: '2026-12-24T09:06:00Z',
          summary: {
            ID: 'sess-cli-internal',
            Title: 'Internal Title Generator',
            Internal: true,
          },
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(geminiHome, 'antigravity-cli', 'history.jsonl'),
    JSON.stringify({
      display: 'Add retry backoff',
      timestamp: Date.parse('2026-12-24T09:05:00Z'),
      workspace: 'C:\\users\\Dev\\alpha-web\\',
      conversationId: 'sess-cli-1',
    }) + '\n'
  );

  // 3. IDE session with an inferred project (not in config/projects/) + empty session
  const ideSess = path.join(geminiHome, 'antigravity-ide', 'brain', 'sess-ide-1');
  fs.mkdirSync(path.join(ideSess, '.system_generated', 'logs'), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, 'antigravity-ide', 'cache'), { recursive: true });
  fs.writeFileSync(
    path.join(geminiHome, 'antigravity-ide', 'cache', 'last_conversations.json'),
    JSON.stringify({ '/Users/dev/beta-notes': 'sess-ide-1' })
  );
  fs.writeFileSync(
    path.join(ideSess, '.system_generated', 'logs', 'transcript.jsonl'),
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-25T15:00:00Z',
      content: '<USER_REQUEST>Build markdown index for Beta Notes</USER_REQUEST>',
    }) + '\n'
  );

  // Empty unassigned session
  const emptySess = path.join(geminiHome, 'antigravity-ide', 'brain', 'sess-empty-1');
  fs.mkdirSync(emptySess, { recursive: true });

  return {
    base,
    geminiHome,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

describe('discovery & all 5 MCP tools', () => {
  it('lists configured and inferred projects across App, CLI, and IDE while ignoring backups', async () => {
    const fix = createFixtureGeminiHome();
    try {
      const env = { AGY_GEMINI_HOME: fix.geminiHome };
      const res = await invokeTool('list_projects', {}, { env });

      assert.equal(res._meta.trust, 'untrusted_session_data');
      assert.equal(res.geminiHomeExists, true);
      assert.equal(res.unassignedSessionCount, 1);

      const alpha = res.projects.find((p) => p.id === 'proj-alpha');
      assert.ok(alpha);
      assert.equal(alpha.name, 'Alpha Web');
      assert.equal(alpha.source, 'config');
      assert.equal(alpha.sessionCount, 2); // sess-app-1 + sess-cli-1 unified across Windows URI variants!
      assert.deepEqual(alpha.surfaces, ['app', 'cli']);

      const beta = res.projects.find((p) => p.name === 'beta-notes');
      assert.ok(beta);
      assert.equal(beta.source, 'inferred');
      assert.equal(beta.sessionCount, 1);
      assert.deepEqual(beta.surfaces, ['ide']);

      // Backup session must NOT appear
      const allSessions = await invokeTool('list_sessions', {}, { env });
      assert.equal(
        allSessions.sessions.some((s) => s.conversationId === 'backup-only-sess'),
        false
      );
      // Internal session excluded by default, included when requested
      assert.equal(
        allSessions.sessions.some((s) => s.conversationId === 'sess-cli-internal'),
        false
      );
      const withInternal = await invokeTool('list_sessions', { includeInternal: true }, { env });
      assert.equal(
        withInternal.sessions.some((s) => s.conversationId === 'sess-cli-internal'),
        true
      );
    } finally {
      fix.cleanup();
    }
  });

  it('filters list_sessions by project, surface, and since', async () => {
    const fix = createFixtureGeminiHome();
    try {
      const env = { AGY_GEMINI_HOME: fix.geminiHome };
      const byProj = await invokeTool('list_sessions', { project: 'Alpha Web' }, { env });
      assert.equal(byProj.totalSessions, 2);

      const bySurface = await invokeTool('list_sessions', { surface: 'cli' }, { env });
      assert.equal(bySurface.totalSessions, 1);
      assert.equal(bySurface.sessions[0].conversationId, 'sess-cli-1');
      assert.equal(bySurface.sessions[0].title, 'Webhook Retry Backoff');

      const bySince = await invokeTool('list_sessions', { since: '2026-12-24T00:00:00Z' }, { env });
      assert.equal(bySince.sessions.some((s) => s.conversationId === 'sess-app-1'), false);
      assert.equal(bySince.sessions.some((s) => s.conversationId === 'sess-cli-1'), true);

      const appList = await invokeTool('list_sessions', { surface: 'app' }, { env });
      assert.equal(appList.sessions[0].title, 'Fix "hero" header layout');
    } finally {
      fix.cleanup();
    }
  });

  it('returns token-budgeted get_project_overview cleanly across 30+ projects', async () => {
    const fix = createFixtureGeminiHome();
    try {
      // Add 32 extra projects to verify budget enforcement at 30+ scale
      const projectsDir = path.join(fix.geminiHome, 'config', 'projects');
      for (let i = 1; i <= 32; i++) {
        fs.writeFileSync(
          path.join(projectsDir, `extra-${i}.json`),
          JSON.stringify({
            id: `extra-${i}`,
            name: `Extra Project ${i}`,
            projectResources: { resources: [{ folderUri: `file:///home/dev/extra-${i}` }] },
          })
        );
      }

      const env = { AGY_GEMINI_HOME: fix.geminiHome };
      const overview = await invokeTool(
        'get_project_overview',
        { maxProjects: 35, maxChars: 2000 },
        { env }
      );
      assert.equal(overview.totalMatchedProjects >= 35, true);
      assert.equal(overview.truncated, true);
      assert.ok(overview.returnedProjects >= 1);
      assert.ok(JSON.stringify(overview).length < 4000);

      const single = await invokeTool('get_project_overview', { project: 'proj-alpha' }, { env });
      assert.equal(single.returnedProjects, 1);
      assert.equal(single.projects[0].name, 'Alpha Web');
      assert.equal(single.projects[0].recentSessions.length, 2);
      const appDigest = single.projects[0].recentSessions.find(
        (s) => s.conversationId === 'sess-app-1'
      );
      assert.ok(appDigest.artifacts.some((a) => a.name === 'plan.md'));
      // Hostile symlinks must NOT appear in artifacts
      assert.equal(appDigest.artifacts.some((a) => a.name === 'escape.md'), false);
      assert.equal(appDigest.artifacts.some((a) => a.name === 'oauth_link.md'), false);
    } finally {
      fix.cleanup();
    }
  });

  it('searches transcripts & artifacts while blocking PEM middle-line leaks and outside symlinks', async () => {
    const fix = createFixtureGeminiHome();
    try {
      const env = { AGY_GEMINI_HOME: fix.geminiHome };

      const tHits = await invokeTool('search_sessions', { query: 'exponential jitter' }, { env });
      assert.equal(tHits.matchCount, 1);
      assert.equal(tHits.matches[0].matchType, 'transcript');
      assert.equal(tHits.matches[0].conversationId, 'sess-cli-1');

      const aHits = await invokeTool(
        'search_sessions',
        { query: 'smoke tests', scope: 'artifacts' },
        { env }
      );
      assert.equal(aHits.matchCount, 1);
      assert.equal(aHits.matches[0].matchType, 'artifact');
      assert.equal(aHits.matches[0].artifactName, 'plan.md');

      // PEM block middle line MUST NOT be searchable in artifacts
      const pemLeak = await invokeTool(
        'search_sessions',
        { query: 'secretBodyLine2UniqueMarker', scope: 'artifacts' },
        { env }
      );
      assert.equal(pemLeak.matchCount, 0);

      // Outside symlink target MUST NOT be searched
      const escapeLeak = await invokeTool(
        'search_sessions',
        { query: 'TOP_SECRET_OUTSIDE_FILE_CONTENT' },
        { env }
      );
      assert.equal(escapeLeak.matchCount, 0);
    } finally {
      fix.cleanup();
    }
  });

  it('reads session artifacts safely, redacts PEM across offsets, detects binary, and blocks all traversal/symlink escapes', async () => {
    const fix = createFixtureGeminiHome();
    try {
      const env = { AGY_GEMINI_HOME: fix.geminiHome };

      // Artifacts listing excludes metadata/resolved/symlinks
      const arts = await invokeTool(
        'read_session',
        { conversationId: 'sess-app-1', mode: 'artifacts' },
        { env }
      );
      const names = arts.artifacts.map((a) => a.name);
      assert.ok(names.includes('plan.md'));
      assert.ok(names.includes('screenshot.png'));
      assert.equal(names.includes('plan.md.metadata.json'), false);
      assert.equal(names.includes('plan.md.resolved.0'), false);
      assert.equal(names.includes('escape.md'), false);
      assert.equal(names.includes('oauth_link.md'), false);

      // Artifact content redacts PEM even when offset starts inside the original PEM block!
      const artContent = await invokeTool(
        'read_session',
        { conversationId: 'sess-app-1', mode: 'artifact_content', artifactName: 'plan.md', offset: 40, maxChars: 500 },
        { env }
      );
      assert.equal(artContent.isBinary, false);
      assert.ok(artContent.content.includes('[REDACTED_PRIVATE_KEY]'));
      assert.equal(artContent.content.includes('secretBodyLine2UniqueMarker'), false);

      // Binary artifact detected cleanly (both by extension and by null-byte probe)
      const pngRes = await invokeTool(
        'read_session',
        { conversationId: 'sess-app-1', mode: 'artifact_content', artifactName: 'screenshot.png' },
        { env }
      );
      assert.equal(pngRes.isBinary, true);
      assert.equal(pngRes.content, null);

      const rawDatRes = await invokeTool(
        'read_session',
        { conversationId: 'sess-app-1', mode: 'artifact_content', artifactName: 'raw.dat' },
        { env }
      );
      assert.equal(rawDatRes.isBinary, true);
      assert.equal(rawDatRes.content, null);

      // Path traversal and symlink escape rejections
      for (const badId of ['../config', '/etc/passwd', 'sess\0x', '%2e%2e']) {
        await assert.rejects(
          () => invokeTool('read_session', { conversationId: badId }, { env }),
          ToolInputError
        );
      }

      for (const badArt of [
        '../outside-secret.txt',
        '/etc/passwd',
        'plan.md\0.txt',
        '%2e%2e%2fpasswd',
        'escape.md',
        'oauth_link.md',
        'plan.md.metadata.json',
      ]) {
        await assert.rejects(
          () =>
            invokeTool(
              'read_session',
              { conversationId: 'sess-app-1', mode: 'artifact_content', artifactName: badArt },
              { env }
            ),
          ToolInputError
        );
      }

      // Empty session summary works cleanly
      const emptySummary = await invokeTool(
        'read_session',
        { conversationId: 'sess-empty-1', mode: 'summary' },
        { env }
      );
      assert.equal(emptySummary.summary.stepCount, 0);
    } finally {
      fix.cleanup();
    }
  });

  it('handles missing ~/.gemini cleanly without throwing', async () => {
    const missing = path.join(os.tmpdir(), 'agy-does-not-exist-999999999');
    const env = { AGY_GEMINI_HOME: missing };

    const projects = await invokeTool('list_projects', {}, { env });
    assert.equal(projects.geminiHomeExists, false);
    assert.deepEqual(projects.projects, []);

    const sessions = await invokeTool('list_sessions', {}, { env });
    assert.equal(sessions.geminiHomeExists, false);
    assert.deepEqual(sessions.sessions, []);

    const overview = await invokeTool('get_project_overview', {}, { env });
    assert.equal(overview.geminiHomeExists, false);
    assert.deepEqual(overview.projects, []);

    const search = await invokeTool('search_sessions', { query: 'anything' }, { env });
    assert.equal(search.geminiHomeExists, false);
    assert.deepEqual(search.matches, []);
  });
});
