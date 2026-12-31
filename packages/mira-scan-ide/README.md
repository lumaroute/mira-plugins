# mira-scan-ide

Scripts that read the MCP servers your AI coding tools have installed, start them if you allow it, and scan them with the `mira-scan` command.

This folder contains **no scanning logic**. It never reads Mira Scan's database and never decides what a result means. Everything it prints about a server comes from `mira-scan`.

## What it does

1. **Reads** each tool's MCP config (Claude Code, Claude Desktop, Cursor, Kiro, OpenCode, Codex, Gemini CLI, VS Code, Devin/Windsurf, Copilot CLI).
2. **Connects the way the tool does.** It fills in `${VAR}`, `${env:VAR}`, `{env:VAR}` and the other forms each tool uses, picks the transport the tool would pick, and builds the same headers and environment.
3. **Drafts a remote-server config** for each server (the format `mira-scan server apply` reads).
4. **Runs** `mira-scan server apply`, `mira-scan server set-network-policy` and `mira-scan scan --mode live --json`, and shows what they printed. (An older `mira-scan` without `--json` is read from its text lines: `Result: NOTHING FOUND|CHECK|PROBLEMS FOUND`, or the still older `Verdict: ALLOW|REVIEW|BLOCK`.)

Every scan is the **remote live scan**: Mira Scan connects as an MCP client over Streamable HTTP. Servers that do not speak that are reached through a small bridge on `127.0.0.1`, which shows them to `mira-scan` as Streamable HTTP:

| The tool's entry | How it is reached |
|---|---|
| A URL (Streamable HTTP) | Contacted directly |
| A URL using the older **SSE** transport | SSE bridge |
| A **WebSocket** URL | WebSocket bridge |
| A command the tool starts (stdio) | Started by a command bridge (`--run-commands`) |

The bridge sends the same URL and headers the tool would. It adds nothing and removes nothing from the server's answers.

## Use

```sh
npm install && npm run build
node dist/cli.js list                        # what each tool has, and what can be scanned
node dist/cli.js draft                       # write the remote-server configs only
node dist/cli.js scan                        # scan URL servers
node dist/cli.js scan --run-commands         # also start and scan servers that use a command
node dist/cli.js scan --client cursor --client kiro
```


Needs the `mira-scan` command on your `PATH` (or set `MIRA_SCAN_BIN`), and Node 22.13 or newer.

`mira-scan-ide` is not put on your `PATH` (the package is private). Run `npm link` here if you want that name. Without it, use `node dist/cli.js`. The warnings print the full command (`<node> <this folder>/dist/cli.js accept "<server>"`), so it can be pasted as it is.

Claude Code's per-project servers (`projects` in `~/.claude.json`) are read for the `--cwd` folder only, as Claude Code uses them.

## Hooks: a warning when a server's tools change

Your coding tool asks you before it uses an MCP server whose tool list is **not the version you accepted**. The plugin remembers what you decided, so it does not ask on every call.

```sh
node dist/cli.js scan --run-commands        # read each server's tool list, scan it with Mira Scan, save a baseline
node dist/cli.js install claude-code        # or: cursor, kiro (add --project for Kiro). Quit Claude Code first.
node dist/cli.js status                     # accepted version, last read, your decisions, per server
node dist/cli.js check                      # read the tool lists now and say whether they match (no scan)
node dist/cli.js accept my-server           # make the current tool list the accepted version (needs a terminal)
node dist/cli.js uninstall claude-code
```

### What it does

| Step | Detail |
|---|---|
| **Version** | A SHA-256 of the server's tool list: each tool's name, title, description, input and output schema and annotations, plus the server's own `instructions`. Order does not matter. One changed byte does. The plugin only compares these hashes. It does not judge them. |
| **Baseline** | The version you accepted. A clean first scan (NOTHING FOUND) sets one automatically, marked "set automatically". CHECK or PROBLEMS FOUND set none: you must `accept`. |
| **At each tool call** | The hook reads the server's tool list (`initialize`, then `tools/list`; it never calls a tool) and compares. Same as the baseline: silent. A local server is read fresh at session start, and that read is reused for the rest of the session. A remote server is read on every call. |
| **When it differs** | It runs `mira-scan scan` on the new version (waits up to 20 s, then finishes in the background) and warns with the names of what changed and Mira Scan's result. |
| **Programs** | A server that starts a program is read at hook time when your tool is calling it: the tool has already started that program, and this starts it once more. That holds for entries in your own user-level config files and for the servers of plugins you installed. A project (or Claude Code per-project) entry is read only if you scanned that exact entry with `--run-commands`: the same command, from the same file and the same place in it. A cloned repo's copy of a command you allowed gets no permission. Change the command and the permission is gone. |
| **Background scan** | A scan that outlasts the 20 s wait goes on in the background for that one entry, named by its fingerprint. It starts a program only if that entry has your permission, and reads a project file with your environment only if you scanned that entry with `--trust-project` and it has not been edited since. |
| **Scan and read** | The scan is a separate connection. Its result is filed under a version only when a read after the scan gives the same tool list. Otherwise the result is not kept, and the version is scanned again after 10 minutes. |

The warning never quotes a tool description, and shows only the rule id of a finding, because those words come from the server. It never says a server is safe.

### How often it asks

| Situation | It asks |
|---|---|
| Same as the accepted version | never |
| Changed, CHECK or no findings | once per session, until you go ahead. Again once in a later session. Then it stops for that version. |
| Changed or new, **PROBLEMS FOUND** | once per session, in every session, until you `accept` or `block` it |
| The tool list cannot be read now (server down, sign-in needed), though your IDE uses it | once per session, in every session. `accept` stops it. |
| It was read before, and cannot be reached from the hook now (a variable the IDE's environment lacks, a project entry that needs `--trust-project` and was edited since) | the same: once per session, in every session, until `accept`. |
| Kiro, any of the above that is not silent | once per session, in every session. Kiro runs the tool whatever the hook says, so nobody was asked, and it never goes quiet by itself. `accept` stops it. |
| You blocked that version | every call is stopped |
| Command or URL changed under a name you accepted before | needs `accept`. Never set automatically. |

"Went ahead" means the tool ran after we asked. In Claude Code's bypass mode and auto mode, and always in Kiro, nobody saw a question, so that is recorded as auto-approved and does not count.

**Claude Code's auto and bypass modes.** In auto mode Claude Code's own classifier answers an "ask" without showing it to you. In bypass mode no question is shown. Either way Claude would be deciding for you. So in both modes the plugin does not ask: it stops the call (a hook's "deny" holds in every mode) and tells the agent to tell you. You then answer in a form (see below), which Claude cannot answer, or with a terminal command. A clean first scan still sets the baseline by itself, as in every mode.

### Answering inside the IDE

`install` also adds a small MCP server, `mira-scan-ide`, to the tool's MCP config (backed up first, removed by `uninstall`). It has two tools: `guard_status` (read only) and `guard_decide`.

**Scanning needs no question.** The first call to a server of yours reads its tool list and scans it by itself. Your tool is calling the server at that moment, so it has already started its program, and the scan starts it once more. That holds for servers in your own config files and for the servers of plugins you installed (named as Claude Code names them: `plugin_<plugin>_<server>`). It does not hold for a project file (a cloned repo's `.mcp.json`): that can name a server like one of yours. For those, run `scan --run-commands --client <tool> --server "<name>"` once (the warning prints the whole command). The scan's result is Mira Scan's own. A clean first scan sets the baseline. Any other result sets none, and **only you** can accept it.

**Deciding.** When a warning about a changed server appears, ask the agent to "run the Mira Scan decide tool". The **person** then answers:

1. A **form** (accept, dismiss, block), if the IDE supports MCP elicitation. 60 s timeout. A form nobody answers records nothing.
2. Otherwise, in Claude Code only, **its own approval dialog**, which the hook forces and fills with the exact question. Not in auto or bypass mode: there no ticket is left, and only the form counts. Cursor's auto-run can skip that dialog, so in Cursor only the form counts.
3. Otherwise the terminal: `accept`, `dismiss`, `block`, `unblock`, `rollback`, `forget`. They need a terminal and a typed server name. The name as a warning shows it (other characters as `?`) works too, unless it fits more than one server.

`--guided` (an option of `install`) stops the first call to a changed server instead of asking, until you answer.

### Policy flags

| Mira Scan's result | Flag |
|---|---|
| PROBLEMS FOUND | `--on-problems ask\|deny` |
| CHECK | `--on-check ask\|none\|deny` |
| no result, or the tool list could not be read | `--on-unscanned ask\|deny` |
| nothing to say (Cursor only) | `--cursor-clean ask\|allow` (default `ask`: Cursor's own prompt stays in charge) |

| Tool | How it asks | Source |
|---|---|---|
| Claude Code | `PreToolUse` `ask` or `deny`, `PostToolUse`, `SessionStart` | Claude Code hooks docs. The hooks are in exec form (`command` plus `args`, no shell), so PowerShell on Windows cannot misread them. The asking hook sets `onFailure: "block"`, so a broken hook stops the call. |
| Cursor | `beforeMCPExecution` (with `failClosed: true`), `afterMCPExecution`, `sessionStart` | Cursor hooks docs, read from a redirected page. Cursor sends no `cwd`, so the first of `workspace_roots` is the project folder. |
| Kiro | `PreToolUse` and `PostToolUse`. No "ask" exists, so it becomes a note to the agent. `deny` blocks. | Kiro hooks docs. The IDE may read only a project's `.kiro/hooks`: use `--project`. That file holds paths on this computer, so add `.kiro/hooks/mira-scan.json` to the project's `.gitignore`. The `mira-scan-ide` server always goes into your own `~/.kiro/settings/mcp.json`. |

Codex, OpenCode, Gemini CLI, VS Code, Claude Desktop, Copilot CLI and Devin/Windsurf have no hook this plugin can use. For those, `scan` still works.

### What this does not protect against

Read this before you rely on it.

- **It sees what the server shows this plugin.** A server can answer the plugin differently from your IDE (it can tell clients apart), and it can change its tools within the 10-minute window. A server that fails only for the plugin makes the plugin ask once per session, not stay silent.
- **Not hashed:** `_meta`, icons, and anything about a server's resources and prompts. Only tools and instructions are covered.
- **An agent with a shell can answer for you.** It can edit the database, run the hook itself to get a one-time ticket, or open a pseudo-terminal and type the server name. The checks stop a hostile server's text from steering an agent that has no shell, and stop accidents. They do not stop a malicious program running as you.
- **Cursor and Kiro auto-run modes** may ignore `ask`. Only Claude Code's bypass and auto modes are detected (and stopped). In Cursor, `guard_decide` then still needs the form. Kiro never counts a call as "went ahead".
- **Saved state is not signed.** It is in the shared database `~/.mira-scan/mira-scan.db` (tables `ide_*`, created by the Mira Scan CLI), with the tool lists you accepted.
- **A hook can fail.** Claude Code is set to stop the call (`onFailure: "block"`). Cursor is set to stop it too (`failClosed: true`). Kiro does not document what happens when a hook fails.

How it stays safe to install:
- It edits your tool's settings file only after backing it up. A file with comments, or with a number too large to rewrite exactly, is refused. Other hooks are kept. A hook file it did not create is never overwritten.
- If it cannot read its input or its saved state, it asks. If the database is missing or too old, it runs `mira-scan server list` once to create or upgrade it; if that does not help, it asks, and commands tell you to run that command or reinstall Mira Scan.

## Safety rules

| Rule | Why |
|---|---|
| A program from a project-level config is only started with `--run-commands`. A program from your own user-level files, or from a plugin you installed, is started when your tool calls it. | Starting a program runs its code on your computer. For your own files, your tool is already doing it. A cloned repository could name a program like one of yours, so a project entry needs your word. |
| A project-level config (a cloned repo's `.mcp.json`, `.cursor/mcp.json`, ...) cannot read your environment variables or files unless you pass `--trust-project`. The hook reads such an entry the same way only while it is written exactly as when you scanned it with `--trust-project`. | A repository could otherwise ask for `${GITHUB_TOKEN}` and send it to its own URL. |
| Credentials never reach a file or a command line. The draft names an environment variable per header. The value is given to the `mira-scan` process through its environment. A URL that a variable or a file fills in (`https://x/mcp?api_key=${KEY}`) is neither drafted nor scanned, because `mira-scan` would save the URL; its values are hidden from error text. The hook still reads its tool list. | Drafts are kept on disk, and command lines are visible to other users. |
| A started program gets your shell environment minus anything that looks like a credential (`*TOKEN*`, `*SECRET*`, `*KEY*`, ...), plus its own `env` block. | The rule Gemini CLI documents. Codex, and any project-level entry, get only a bare minimum. |
| The bridge listens on loopback only and needs a random bearer token. | Other programs on this computer cannot use it. |
| A project file cannot aim a scan or a tool-list read at this computer or a private network (including IPv4 written as IPv6, a trailing dot, and a name that resolves to a private address), and the SSE/WebSocket bridge never connects to a link-local (cloud-metadata) address or follows a redirect. | A repository could otherwise make this program probe your local services or your cloud credentials endpoint. |
| The bridge connects only to the URL in the config. An SSE server that names a different host to send messages to is stopped. | Otherwise your headers could be sent somewhere else. |
| Claude Code's rule is kept: credential variables read as empty inside a remote URL or header. | Same reason. |

## What it will not scan, and says so

- Entries that ask for a value when they start (`${input:...}` in VS Code), or get headers from a helper command (Codex).
- Entries that the tool itself ignores (Claude Code skips a `url` with no `type`) or has switched off.
- Servers that need a variable you have not set.
- A URL (Streamable HTTP) with a filled-in variable or file in it. Put the secret in a header instead. SSE and WebSocket URLs are fine: `mira-scan` only sees the bridge's address.

A server that is not scanned is never shown as clean.

**OAuth-only servers.** `mira-scan` has its own OAuth sign-in for remote servers: it opens your browser the first time. This plugin hands such servers to `mira-scan` as they are. The sign-in is a **separate one for Mira Scan**: your IDE keeps its own session. Signing in lets Mira Scan connect as you and read the server's tool list. It does not call any tool.

## Verification and limits

- **Config shapes and connection rules** follow each tool's published documentation. Each rule has a test in `src/*.test.ts`.
- **End to end** tests run against the real `mira-scan` command (`test/e2e.test.ts`): a URL server, a URL server with a token, a stdio server through the bridge, a legacy SSE server with an API key, a WebSocket server, a wrong token, a crashing program, and a repo config asking for a token.
- **Tool versions.** Hook formats and config paths are those the tools document. A tool version that changes them may behave differently: open an issue.
- **Paths marked *unverified*** in `src/discover.ts` (VS Code's user-profile file, the older Windsurf file) are not confirmed by documentation. A missing file is skipped.
- **OAuth.** `mira-scan` runs the sign-in. This plugin passes the server to it unchanged.

## License

Apache 2.0. See `LICENSE`.
