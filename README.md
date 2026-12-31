# Mira plugins

Plugins that bring [Mira Scan](https://mira.lumaroute.com) into your AI coding tools. Today: **Mira Scan for Claude Code** (`plugins/mira-scan`). The same source also installs hooks for Cursor and Kiro (`packages/mira-scan-ide`). More tools will get their own folder under `plugins/`.

## Mira Scan for Claude Code

A Claude Code plugin that warns you before Claude uses an MCP server whose tools changed, and scans the MCP servers you have installed with [Mira Scan](https://mira.lumaroute.com).

An MCP server can change its tool names, descriptions and instructions at any time. A description is text that your AI model reads and obeys. This plugin remembers the tool list you accepted for each server, and asks you before a call when the list is different.

## Install

In Claude Code:

```
/plugin marketplace add lumaroute/mira-plugins
/plugin install mira-scan@mira-tools
```

Or in a terminal:

```sh
claude plugin marketplace add lumaroute/mira-plugins
claude plugin install mira-scan@mira-tools
```

Mira Scan itself is installed by the plugin at the next session start, in the background, into its own data folder (`npm install --prefix`, no admin rights, nothing global). If you already have `mira-scan` on your `PATH`, or `MIRA_SCAN_BIN` set, that one is used and nothing is installed. The install takes about a minute: if the first session says a server was not scanned, start a new session or call the server again.

### Requirements

You need **Node 22.13 or newer** with `npm` on your `PATH`. Check with `node --version`.

On Linux, do not take Node from the system package (`apt install nodejs` gives Node 18 on Ubuntu 24.04, and sometimes no `npm`). Install it with [nvm](https://github.com/nvm-sh/nvm) (`nvm install 22`, no `sudo`) or from [nodejs.org](https://nodejs.org/en/download), then open a new terminal.

## What it adds

| Part | What it does |
|---|---|
| Hook before each MCP tool call | Reads the server's tool list (it never calls a tool) and compares it with the version you accepted. Same list: silent. Changed, or Mira Scan found problems: you are asked first. |
| Hook after each call | Records whether you went ahead. |
| Hook at session start | Installs Mira Scan if it is missing. Refreshes tool lists in the background. |
| MCP server `guard` | Two tools, `guard_status` (read only) and `guard_decide`, so you can answer inside Claude Code. |

The first call to a server in your own config files, or in a plugin you installed, reads its tool list and scans it by itself. A clean first scan sets the baseline. Any other result sets none: only you can accept it. The warning never says a server is safe. It says what changed and since when, and what Mira Scan found. You decide.

### Auto mode and bypass mode

In Claude Code's auto mode, Claude's own classifier answers a question before you see it. In bypass mode no question is shown. In both, Claude would be deciding for you, so the plugin stops the call instead, and tells Claude to tell you. You answer in a form that Claude cannot answer, or with a terminal command.

## Things to know

- **The hook needs `node` on your `PATH`.** If it cannot run, Claude Code stops the MCP call instead of letting it through. To remove the plugin, run `claude plugin uninstall mira-scan@mira-tools`.
- **The plugin version asks for a matching Mira Scan.** A new plugin version installs a newer Mira Scan on the next session start.
- **Servers of other plugins** are found in the plugin's own files and named the way Claude Code names them (`plugin_<plugin>_<server>`). Servers that are not in any file this plugin reads (a connector, for example) are asked about once per session.
- **State** is kept in `~/.mira-scan/mira-scan.db`, shared with the Mira Scan command line tool.

How the warnings work, what is stored, and what this does not protect against: [`packages/mira-scan-ide/README.md`](packages/mira-scan-ide/README.md).

## Mira Scan

The scanner is a separate product, installed from npm as [`@mira-tools/scan`](https://www.npmjs.com/package/@mira-tools/scan) (command `mira-scan`). Its command line tool, dashboard and GitHub Action are under Apache-2.0. Its compiled engine is free to use and to pass on unchanged, under its own licence in the package.

## Development

```sh
npm run setup                  # installs the package's dependencies
npm install -g @mira-tools/scan   # the end-to-end tests run the real mira-scan command
export MIRA_SCAN_MIGRATIONS="$(npm root -g)/@mira-tools/scan/dist/storage/migrations"
npm run build                  # type-check and compile the package
npm test                       # unit and end-to-end tests
npm run build:plugin           # rebuild plugins/mira-scan/lib/cli.js
```

Claude Code installs straight from this repository and runs no build step, so commit the rebuilt `plugins/mira-scan/lib/cli.js` with any source change. CI fails when it is out of date. Raise `version` in `plugins/mira-scan/.claude-plugin/plugin.json` and `SCAN_RANGE` in `packages/mira-scan-ide/src/bootstrap.ts` together.

Validate the marketplace with `claude plugin validate .`.

See [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
