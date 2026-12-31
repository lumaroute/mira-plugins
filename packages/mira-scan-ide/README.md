# mira-scan-ide

The shared source of the Mira Scan plugins for Claude Code, Cursor and Kiro.

It finds the MCP servers your AI coding tools have configured, scans them with the `mira-scan` command, and warns you before a tool call when a server's tool list changed. All scan results come from `mira-scan`. This package does not judge findings itself.

## Contents

1. [Requirements](#requirements)
2. [Commands](#commands)
3. [Supported tools](#supported-tools)
4. [Change warnings](#change-warnings)
5. [Answering a warning](#answering-a-warning)
6. [Policy options](#policy-options)
7. [Security model](#security-model)
8. [What it does not protect against](#what-it-does-not-protect-against)
9. [License](#license)

## Requirements

- Node 22.13 or newer.
- The `mira-scan` command on your `PATH`, or its path in `MIRA_SCAN_BIN`. Install it with `npm install -g @mira-tools/scan`.

## Commands

```sh
npm install && npm run build

node dist/cli.js list                          # servers each tool has, and which can be scanned
node dist/cli.js scan                          # scan servers reached by URL
node dist/cli.js scan --run-commands           # also start and scan servers that run a command
node dist/cli.js scan --client cursor --client kiro
node dist/cli.js draft                         # write the remote-server configs without scanning

node dist/cli.js install claude-code           # or cursor, kiro (add --project for Kiro); quit the tool first
node dist/cli.js status                        # accepted version, last read and decisions per server
node dist/cli.js check                         # read tool lists now and compare, without scanning
node dist/cli.js accept my-server              # accept the current tool list
node dist/cli.js uninstall claude-code
```

The package is not added to your `PATH`. Run `npm link` in this folder to use the `mira-scan-ide` name. Warnings print the full command to run, so you can paste it as shown.

## Supported tools

Server configs are read from Claude Code, Claude Desktop, Cursor, Kiro, OpenCode, Codex, Gemini CLI, VS Code, Devin/Windsurf and Copilot CLI. Each entry is resolved the way its tool resolves it: the same variable syntax (`${VAR}`, `${env:VAR}`, `{env:VAR}`), transport, headers and environment. Claude Code's per-project servers (`projects` in `~/.claude.json`) are read for the `--cwd` folder only.

Every scan is a live scan over Streamable HTTP. Servers that use another transport are reached through a local bridge on `127.0.0.1`:

| Server entry | Connection |
|---|---|
| URL (Streamable HTTP) | Direct |
| URL (SSE) | SSE bridge |
| WebSocket URL | WebSocket bridge |
| Command (stdio) | Command bridge, with `--run-commands` |

The bridge sends the same URL and headers as the tool. It does not change the server's responses.

Warnings before a tool call are available in three tools:

| Tool | Hooks |
|---|---|
| Claude Code | `PreToolUse` (ask or deny), `PostToolUse`, `SessionStart`. Set to block the call if the hook fails. |
| Cursor | `beforeMCPExecution` (fail closed), `afterMCPExecution`, `sessionStart` |
| Kiro | `PreToolUse`, `PostToolUse`. Kiro has no "ask", so a warning becomes a note to the agent. Deny blocks the call. |

For Kiro, install with `--project` and add `.kiro/hooks/mira-scan.json` to the project's `.gitignore`, because the file holds local paths.

Codex, OpenCode, Gemini CLI, VS Code, Claude Desktop, Copilot CLI and Devin/Windsurf have no suitable hook. The `scan` command works for all of them.

## Change warnings

| Term | Meaning |
|---|---|
| Version | A SHA-256 hash of the tool list: each tool's name, title, description, input and output schema and annotations, plus the server's `instructions`. Tool order is ignored. |
| Baseline | The version you accepted. A NOTHING FOUND result on the first scan sets it automatically. CHECK and PROBLEMS FOUND results wait for you to accept. |
| Tool call | The hook reads the tool list (`initialize`, then `tools/list`) and compares it with the baseline. It never calls a tool. A matching list passes silently. |
| Change | The new version is scanned (up to 20 seconds, then in the background), and the warning names what changed and the scan result. |

Local servers are read once at session start. Remote servers are read on every call. A scan result is stored only if the tool list read after the scan matches the one scanned. Otherwise the version is scanned again after 10 minutes.

Warnings never quote tool descriptions, because that text comes from the server. Findings are shown by rule id. A warning never states that a server is safe.

### How often it asks

| Situation | Asks |
|---|---|
| Matches the accepted version | Never |
| Changed, CHECK or no findings | Once per session, until you proceed once |
| Changed or new, PROBLEMS FOUND | Once per session, until you accept or block |
| Tool list cannot be read (server down, sign-in needed) | Once per session, until you accept |
| Command or URL changed for an accepted name | Until you accept. Never set automatically. |
| Blocked version | Every call is stopped |
| Any non-silent case in Kiro | Once per session, until you accept |

In Claude Code's auto and bypass modes, no question reaches you. The plugin stops the call instead and tells the agent to inform you. These calls are recorded as auto-approved and do not count as your decision.

## Answering a warning

`install` adds an MCP server, `mira-scan-ide`, to the tool's config, with two tools: `guard_status` (read only) and `guard_decide`. The config file is backed up first, and `uninstall` removes the entry.

Ask the agent to run the Mira Scan decide tool. You answer in one of these ways:

1. A form with accept, dismiss and block, if the tool supports MCP elicitation. It closes after 60 seconds without recording anything.
2. In Claude Code's default mode, Claude Code's own approval dialog.
3. A terminal command: `accept`, `dismiss`, `block`, `unblock`, `rollback` or `forget`, with the server name.

`install --guided` stops the first call to a changed server until you answer.

### Automatic scans

A server from your own config files, or from an installed plugin, is scanned on its first call without asking. Plugin servers are named the way Claude Code names them: `plugin_<plugin>_<server>`.

A server from a project file, such as a cloned repository's `.mcp.json`, is not started automatically. Scan it once with the command the warning prints:

```sh
node dist/cli.js scan --run-commands --client <tool> --server "<name>"
```

## Policy options

Options for `install`:

| Scan result | Option |
|---|---|
| PROBLEMS FOUND | `--on-problems ask\|deny` |
| CHECK | `--on-check ask\|none\|deny` |
| No result, or tool list unreadable | `--on-unscanned ask\|deny` |
| No findings (Cursor only) | `--cursor-clean ask\|allow` (default `ask`) |

## Security model

| Rule | Reason |
|---|---|
| A command from a project config runs only with `--run-commands`, and only for that exact command in that file. | A cloned repository can name a program like one of yours. |
| A project config cannot read your environment variables or files without `--trust-project`. Editing the entry removes that trust. | A repository could ask for `${GITHUB_TOKEN}` and send it to its own URL. |
| Credentials are passed through the environment, never in files or command lines. URLs with a credential in them are not scanned. | Drafts are stored on disk, and command lines are visible to other users. |
| Started programs get your environment without variables that look like credentials (`*TOKEN*`, `*SECRET*`, `*KEY*`). Codex and project entries get a minimal environment. | Limits what a started program can read. |
| The bridge listens on loopback only and requires a random bearer token. | Other programs on the computer cannot use it. |
| Project configs cannot target this computer or private networks. The bridge never connects to link-local addresses or follows redirects. | Blocks probes of local services and cloud metadata endpoints. |
| The bridge connects only to the configured host. | Your headers are never sent to another host. |

Settings files are edited only after a backup. Files with comments are left unchanged. Existing hooks are kept.

### Servers it does not scan

- Entries that prompt for a value at start (`${input:...}` in VS Code) or get headers from a helper command (Codex).
- Entries the tool itself ignores or has turned off.
- Servers that need a variable you have not set.
- Streamable HTTP URLs with a variable or file value in them. Put the secret in a header instead.

A server that was not scanned is never shown as clean.

For servers that use OAuth, `mira-scan` opens its own sign-in in your browser. This is separate from your tool's session. The sign-in lets Mira Scan read the tool list. It does not call any tool.

## What it does not protect against

- **Servers that answer clients differently.** The plugin sees what the server shows it. A server can serve a different tool list to your tool, or change it within the 10-minute window.
- **Fields outside tools and instructions.** `_meta`, icons, resources and prompts are not part of the version hash.
- **An agent with shell access.** It can edit the database or type a server name into a terminal. The checks stop server text from steering an agent without a shell. They do not stop a malicious program running as you.
- **Auto-run modes in Cursor and Kiro.** These may skip "ask". Only Claude Code's auto and bypass modes are detected.
- **Saved state is not signed.** It is stored in `~/.mira-scan/mira-scan.db` (tables `ide_*`), shared with the Mira Scan CLI.
- **Hook failures in Kiro.** Claude Code and Cursor block the call when a hook fails. Kiro does not document its behavior.

## License

[Apache License 2.0](LICENSE)
