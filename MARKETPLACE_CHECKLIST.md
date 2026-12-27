# Antigravity Marketplace Pre-Publish Checklist

Verification checklist for submitting `agy-sessions` (**Session Explorer**) to the official Antigravity Marketplace.

---

## 1. Plugin Manifest (`plugin.json`)

- [x] Located at `<plugin-root>/plugin.json`
- [x] Declares `"$schema": "https://antigravity.google/schemas/v1/plugin.json"`
- [x] Contains only v1 schema-permitted keys (`additionalProperties: false` — no `category`, `source`, or `sourcePath`)
- [x] `name` is lowercase kebab-case (`"agy-sessions"`), matching `^[a-z0-9]+(-[a-z0-9]+)*$`
- [x] `name` and `displayName` (`"Session Explorer"`) do not lead with `"Antigravity"`, `"Gemini"`, `"Claude"`, or `"Cursor"`
- [x] `displayName` omits suffixes such as `"Plugin"` or `"MCP"`
- [x] `description` is concise (150 characters, within the recommended 120–160 character range)
- [x] `version` uses SemVer (`"0.1.0"`) and matches `package.json` and `SERVER_VERSION` in `src/mcp.mjs`
- [x] `logo` is a relative path (`"assets/logo.svg"`) with no leading `/` or external URL
- [x] `suggestedPrompts` contains 3 non-empty prompts (within `maxItems: 3`) covering both ad-hoc queries and custom `/automation` workflow design
- [x] `author` uses permitted keys (`name`, `https://` `url`)
- [x] `homepage` uses `https://`
- [x] `repository` is an `https://` string (not an object)
- [x] `license` is SPDX `"MIT"` and matches `LICENSE`
- [x] `keywords` contains lowercase strings only

## 2. MCP Server Configuration (`mcp_config.json`)

- [x] Located at `<plugin-root>/mcp_config.json`
- [x] Uses cross-platform stdio Node.js launch (`"command": "node"`, `"args": ["${PLUGIN_ROOT}/src/server.mjs"]`)
- [x] Uses forward slashes with `${PLUGIN_ROOT}` (no hardcoded paths, no bare relative paths)
- [x] Does **not** duplicate `PLUGIN_ROOT` or `PLUGIN_DATA` inside `"env"`
- [x] Does **not** declare `"variables"` (plugin installs ready to use without setup prompts)
- [x] Server writes valid JSON-RPC 2.0 frames only to `stdout` and errors/warnings to `stderr`

## 3. Plugin Root Hygiene and Simplicity

- [x] No ignored or other-tool files at `<plugin-root>` (no `AGENTS.md`, `GEMINI.md`, `.mcp.json`, `mcp.json`, `hooks/hooks.json`, or `commands/`)
- [x] Zero hooks, zero rules, zero skills, zero built-in directives
- [x] Zero third-party runtime dependencies in `package.json` (no `npm install` needed)
- [x] Zero hardcoded user paths or secrets anywhere in the repository

## 4. Visual Assets (`assets/logo.svg`)

- [x] Bundled at `assets/logo.svg`
- [x] 1:1 square aspect ratio (`512x512`, `>= 128x128`)
- [x] ~10% transparent outer padding (`51px` margin on `512px` canvas)
- [x] Legible on both Light and Dark themes (high-contrast dark badge with subtle border stroke)
- [x] Valid, self-contained XML/SVG with no external links, scripts, or `foreignObject`

## 5. Documentation and Legal

- [x] `README.md` at plugin root (rendered in Marketplace detail view before install)
- [x] Documents prerequisites (`Node.js >= 18.0.0`), cross-platform support (macOS, Linux, Windows), and `AGY_GEMINI_HOME` override
- [x] Documents exact local scope (Desktop App, CLI, IDE, local Remote Control) and explicitly excludes isolated cloud Remote Agent sessions
- [x] Documents concrete ad-hoc cross-project examples and user-owned `/automation` prompt examples
- [x] Documents all 5 MCP tools and every parameter, type, range, and default matching `src/tools.mjs`
- [x] `LICENSE` (MIT) and `SECURITY.md` included at repository root

## 6. Cross-Platform, Security, and Tests

- [x] Cross-platform path handling (`os.homedir()`, `path.join`, CRLF handling, Windows `file:///c%3A/...` URI normalization)
- [x] Strictly read-only, zero writes, zero network calls, zero `child_process` calls
- [x] Strictly confined inside `fs.realpathSync(geminiHome)` with traversal, symlink, and credential-file blocking
- [x] Always-on secret redaction + search-oracle suppression + `_meta.trust: "untrusted_session_data"`
- [x] All 5 tools expose `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`
- [x] Automated test suite passes (`node --test`)

## 7. Pre-Submission Steps (Run on Local Machine With `agy` CLI)

*(Note: `agy` CLI is not preinstalled in remote container environments; run these steps locally before submitting.)*

- [x] Push repository to `https://github.com/graciolli-f/chief` and confirm public `homepage`, `repository`, and `SECURITY.md` links resolve
- [ ] Run strict manifest and bundle validation (must exit with 0 errors and 0 warnings):
  ```bash
  agy plugin validate --strict .
  ```
- [ ] Test local installation and verify registration:
  ```bash
  agy plugin install .
  agy plugin list --json
  ```
- [ ] Smoke-test all 5 tools (`list_projects`, `list_sessions`, `get_project_overview`, `search_sessions`, `read_session`) in Antigravity Desktop App, CLI (`/mcp`), and IDE on real local `~/.gemini` data
- [ ] Submit the plugin via the official Antigravity Marketplace partner intake form:
  - https://forms.gle/2EX5RFYPoJe1UgxR9
