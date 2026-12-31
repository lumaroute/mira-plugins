<h1 align="center"><img width="35" height="35" alt="Mira Scan logo" src="assets/logo.svg" /><br />Mira Scan plugins</h1>
<h3 align="center">
  Know when an MCP server changes<br />before your AI coding tool uses it
</h3>

<p align="center">
  <a href="https://www.npmjs.com/package/@mira-tools/scan"><img src="https://img.shields.io/npm/v/@mira-tools/scan?color=6B3FD0&label=mira-scan" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@mira-tools/scan"><img src="https://img.shields.io/npm/dm/@mira-tools/scan?color=8D30FF&label=npm" alt="npm downloads per month"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/lumaroute/mira-plugins?color=FF2B6E" alt="License"></a>
  <a href="https://github.com/lumaroute/mira-plugins/stargazers"><img src="https://img.shields.io/github/stars/lumaroute/mira-plugins?color=0368FF" alt="GitHub stars"></a>
</p>

```sh
# Claude Code
/plugin marketplace add lumaroute/mira-plugins
/plugin install mira-scan@mira-tools
```

## Table of Contents

1. [Why Mira Scan?](#why-mira-scan)
2. [🍦 Platforms](#-platforms)
3. [🔔 How the warning works](#-how-the-warning-works)
4. [🔎 Mira Scan](#-mira-scan)
5. [👩🏻‍⚖️ License](#-license)
6. [💎 Contribute](#-contribute)

## Why Mira Scan?

An MCP server can change its tool names, descriptions and instructions at any time. Your AI model reads that text and follows it.

-   **Change alerts:** Remembers the tool list you accepted for each server and asks before a call when it differs.
-   **Automatic scans:** Scans every server in your config files and installed plugins with [Mira Scan](https://mira.lumaroute.com).
-   **You decide:** Results say what changed, since when and what was found. Accepting is always your call.
-   **No setup:** Installs Mira Scan for you, with no admin rights and nothing global.

## 🍦 Platforms

### Claude Code

```sh
/plugin marketplace add lumaroute/mira-plugins
/plugin install mira-scan@mira-tools
```

Or from a terminal:

```sh
claude plugin marketplace add lumaroute/mira-plugins
claude plugin install mira-scan@mira-tools
```

Requires [Node 22.13 or newer](https://nodejs.org/en/download) with `npm` on your `PATH`.

To remove it: `claude plugin uninstall mira-scan@mira-tools`.

### Cursor and Kiro

The same source ships hooks for Cursor and Kiro. See [`packages/mira-scan-ide`](packages/mira-scan-ide/README.md).

More tools get their own folder under `plugins/`.

## 🔔 How the warning works

| Part | What it does |
|---|---|
| Before each MCP tool call | Reads the server's tool list and compares it with the version you accepted. Same list: silent. Changed, or problems found: you are asked first. |
| After each call | Records whether you went ahead. |
| At session start | Installs Mira Scan if it is missing and refreshes tool lists in the background. |
| `guard` MCP server | `guard_status` and `guard_decide`, so you can answer inside Claude Code. |

A clean first scan sets the baseline for a server. Any other result sets none, and only you can accept it. The plugin never calls a tool to read a list.

In Claude Code's auto and bypass modes, the plugin stops the call and tells you, so the decision stays with you. You answer in a form or with a terminal command.

State is kept in `~/.mira-scan/mira-scan.db`, shared with the Mira Scan command line tool. What is stored and what the plugin does not protect against: [`packages/mira-scan-ide/README.md`](packages/mira-scan-ide/README.md).

## 🔎 Mira Scan

The scanner is installed from npm as [`@mira-tools/scan`](https://www.npmjs.com/package/@mira-tools/scan) (command `mira-scan`), with a command line tool, a dashboard and CI checks. If `mira-scan` is already on your `PATH`, or `MIRA_SCAN_BIN` is set, the plugin uses that one.

[Explore Mira Scan](https://mira.lumaroute.com)

## 👩🏻‍⚖️ License

-   The plugins are Apache-2.0 licensed.
-   The Mira Scan engine is free to use and to pass on unchanged, under the licence in its package.

## 💎 Contribute

-   Want to contribute? Our [contributing guide](CONTRIBUTING.md) has you covered.
-   To report a security problem, see [SECURITY.md](SECURITY.md).
