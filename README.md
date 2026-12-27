# Session Explorer (`agy-sessions`)

> [!WARNING]
> **Work in Progress (WIP):** This plugin is in active early development (`v0.1.0`) and has not been published to the official Antigravity Marketplace yet. Interfaces, tool schemas, and packaging details may change as it is tested locally.

Read-only local access to all of your Antigravity projects, sessions, transcripts, and artifacts across Desktop App, CLI, and IDE.

`agy-sessions` is intentionally minimal: it ships **zero hooks**, **zero rules**, **zero built-in directives**, **zero runtime dependencies**, **zero network calls**, and **zero disk writes**. It gives your agent 5 token-budgeted read-only MCP tools so you can ask ad-hoc cross-project questions or plug your session history into your own `/automation` prompts.

---

## Scope and Requirements

- **Covered**: All local Antigravity sessions stored under `~/.gemini` (`%USERPROFILE%\.gemini` on Windows):
  - Desktop App (`~/.gemini/antigravity`)
  - CLI (`~/.gemini/antigravity-cli`)
  - IDE (`~/.gemini/antigravity-ide`)
  - Local Remote Control sessions stored in those directories
  - Local project definitions (`~/.gemini/config/projects/*.json`)
- **Not covered**: Isolated cloud Remote Agent sessions (their transcripts run inside remote containers and are not stored in local `~/.gemini`).
- **Prerequisites**: Node.js `>= 18.0.0` (tested on Node 22 and 24). Uses Node.js built-ins only—no `npm install`, no build step, no third-party native SQLite driver (uses Node's built-in `node:sqlite` read-only on Node `>= 22.5` to read `conversation_summaries.db`, with automatic fallback on Node 18–21). Works on macOS, Linux, and Windows.

---

## Installation

### Local Installation (CLI)

Clone this repository and install locally:

```bash
git clone https://github.com/graciolli-f/chief.git
cd chief
agy plugin validate --strict .
agy plugin install .
agy plugin list --json
```

*(Once published, it will also be installable directly from the Antigravity Marketplace.)*

Once installed, verify the MCP server is connected:
- **Antigravity App**: Open **Plugins > Installed > MCP Servers** (under Software Engineering layout) and confirm `agy-sessions_sessions` is active.
- **Antigravity CLI**: Run `/mcp` to inspect the connected server.
- **Antigravity IDE**: Open the editor side panel and click **... > MCP Servers**.

### Custom Data Directory Override

By default, the server reads `~/.gemini`. For testing or non-standard setups, set `AGY_GEMINI_HOME` in the process environment:

```bash
AGY_GEMINI_HOME=/path/to/custom/.gemini node src/server.mjs
```

---

## Example Workflows

Because `agy-sessions` has no built-in prompts, hooks, or opinions, you decide how to query your history—both in interactive chats and inside your own Antigravity `/automation` workflows.

### Ad-Hoc Cross-Project Questions

- **Portfolio triage across dozens of projects**:
  > "List all my local projects with recent session activity and group them into personal site vs company portfolio candidates. For each one, summarize what actually shipped in two lines."
- **Cross-session memory search**:
  > "Search my sessions across App, CLI, and IDE for where I debugged the OAuth redirect issue, and read the relevant turns so I can reuse the fix."
- **Artifact inventory**:
  > "Find my recent sessions from the last 30 days and list all `implementation_plan.md` and `walkthrough.md` artifacts so I can see what is documented vs still open."

### Pairing With Your Own `/automation` Prompts

`agy-sessions` does not schedule anything on its own. Instead, you can reference its tools inside your own recurring Antigravity `/automation` prompts:

- **Weekly portfolio review**:
  > "Every Friday, call `get_project_overview` and `list_sessions` with `since` set to 7 days ago. Group active projects by status (shipped, in progress, stalled), highlight notable artifacts, and draft a short summary of what belongs on my personal site vs company blog."
- **Finding community or Reddit threads asking for something like your project**:
  > "Every Monday, use `get_project_overview` to review my active personal projects and their core artifacts. Extract the concrete problem each project solves, then search Reddit and public forums for recent threads where people are asking for a tool that solves one of those problems and give me a shortlist with links."
- **Weekly changelog digest**:
  > "Every Friday afternoon, list all sessions updated in the last 7 days for project `my-app`, inspect key artifacts and turns with `read_session`, and draft a Markdown changelog organized under Added, Fixed, and Decisions."

---

## MCP Tools

All 5 tools are strictly read-only (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`), enforce character/item budgets to protect context windows, redact common secret patterns before returning text, and include `_meta.trust: "untrusted_session_data"`.

### 1. `list_projects`

List local Antigravity projects discovered from `~/.gemini/config/projects/*.json` and inferred from session workspaces, with session counts, surfaces, and last active timestamps.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `surface` | `"all" \| "app" \| "cli" \| "ide"` | `"all"` | Filter projects by Antigravity surface. |
| `limit` | integer (`1`–`200`) | `50` | Maximum number of projects to return. |
| `offset` | integer (`>= 0`) | `0` | Pagination offset. |

### 2. `list_sessions`

List local sessions across App, CLI, and IDE with optional project, surface, and time filters.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `project` | string (max `300`) | — | Optional project ID, project name, or workspace path filter. |
| `surface` | `"all" \| "app" \| "cli" \| "ide"` | `"all"` | Filter sessions by surface. |
| `since` | ISO-8601 string | — | Include only sessions updated at or after this date/timestamp. |
| `limit` | integer (`1`–`100`) | `25` | Maximum number of sessions to return. |
| `offset` | integer (`>= 0`) | `0` | Pagination offset. |
| `includeInternal` | boolean | `false` | Include internal background and spawned subagent/swarm worker sessions. |

### 3. `get_project_overview`

Return a token-budgeted digest for a single project or the top `N` most recently active projects, built strictly from `~/.gemini` project configs, session summaries, and artifact metadata/snippets.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `project` | string (max `300`) | — | Optional project ID, name, or workspace path. If omitted, summarizes the top `maxProjects` recent projects. |
| `surface` | `"all" \| "app" \| "cli" \| "ide"` | `"all"` | Filter by surface. |
| `maxProjects` | integer (`1`–`50`) | `10` | Maximum projects to include when `project` is omitted. |
| `maxSessionsPerProject` | integer (`1`–`20`) | `5` | Maximum recent sessions to summarize per project. |
| `maxArtifactsPerSession` | integer (`0`–`20`) | `5` | Maximum artifacts to list per session. |
| `maxChars` | integer (`500`–`50000`) | `12000` | Character budget for the returned `projects` payload (excluding the fixed `_meta` envelope). |

### 4. `search_sessions`

Stream-search local transcripts and text artifacts for a keyword or phrase, returning bounded redacted snippets, step indices, and `conversationId` values.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `query` | string (`1`–`500`, **required**) | — | Keyword or phrase to search for. |
| `project` | string (max `300`) | — | Optional project ID, name, or workspace path filter. |
| `surface` | `"all" \| "app" \| "cli" \| "ide"` | `"all"` | Filter by surface. |
| `scope` | `"all" \| "transcripts" \| "artifacts"` | `"all"` | Restrict search to transcripts, artifacts, or both. |
| `caseSensitive` | boolean | `false` | Use case-sensitive matching. |
| `since` | ISO-8601 string | — | Search only sessions updated at or after this date/timestamp. |
| `limit` | integer (`1`–`100`) | `20` | Maximum total matches to return. |
| `maxMatchesPerSession` | integer (`1`–`20`) | `3` | Maximum matches to return from any single session. |
| `maxSnippetChars` | integer (`40`–`1000`) | `240` | Maximum characters per returned snippet. |
| `includeInternal` | boolean | `false` | Include internal background and spawned subagent/swarm worker sessions in search. |

### 5. `read_session`

Read one local session by `conversationId` using token-budgeted modes so large transcripts never overflow context.

| Parameter | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `conversationId` | string (`1`–`128`, **required**) | — | Conversation ID returned by `list_sessions` or `search_sessions`. |
| `surface` | `"app" \| "cli" \| "ide"` | — | Optional surface to disambiguate if the same ID exists on multiple surfaces. |
| `mode` | `"summary" \| "turns" \| "artifacts" \| "artifact_content"` | `"summary"` | Reading mode. |
| `artifactName` | string (max `255`) | — | Direct artifact filename (required when `mode` is `"artifact_content"`). |
| `offset` | integer (`>= 0`) | `0` | Step offset (`turns`), item offset (`artifacts`), or character offset (`artifact_content`). |
| `limit` | integer (`1`–`200`) | `20` | Maximum turns (`turns`) or artifacts (`artifacts`) to return. |
| `maxChars` | integer (`200`–`50000`) | `12000` | Character budget for returned content payload (excluding fixed `_meta` and session headers). |
| `includeThinking` | boolean | `false` | Include bounded model reasoning in `turns` mode. |
| `includeToolResults` | boolean | `true` | Include bounded tool result steps in `turns` mode. |
| `includeSystem` | boolean | `false` | Include system and implicit bookkeeping steps in `turns` mode. |

---

## Security and Privacy

- **Strictly confined to `~/.gemini`**: Every read resolves through `fs.realpathSync` and rejects `..`, null bytes, URL-encoded traversal, and symlink escapes. Files outside `~/.gemini` are never read.
- **Credential files blocked**: Excludes `mcp_oauth_tokens.json`, `antigravity-oauth-token`, `plugin-secrets.json`, `plugin_data/`, `.env*`, `*.key`, `*.pem`, and paths matching sensitive token/secret/credential/oauth patterns.
- **Always-on secret redaction**: Common API keys, Bearer/Basic headers, JWTs, database connection passwords, `.env` secret assignments, and PEM private keys are replaced with `[REDACTED]` / `[REDACTED_PRIVATE_KEY]`. Search runs against redacted text so secret values cannot be probed via search queries.
- **Untrusted data labeling**: All tool outputs include `_meta.trust: "untrusted_session_data"` to preserve the boundary between historical session content and agent instructions.
- **Zero side effects**: No disk writes, no subprocess execution, no network access, and no third-party runtime dependencies.

See [SECURITY.md](./SECURITY.md) for the complete threat model and disclosure policy.

---

## Development and Verification

Run the built-in Node test suite (requires Node.js `>= 18.0.0`):

```bash
node --test
```

Validate the plugin manifest locally with the Antigravity CLI:

```bash
agy plugin validate --strict .
```

See [MARKETPLACE_CHECKLIST.md](./MARKETPLACE_CHECKLIST.md) for the full pre-publish validation checklist.

---

## License

[MIT](./LICENSE)
