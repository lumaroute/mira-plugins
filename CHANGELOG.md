# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.2]

First public release of Mira Scan for Claude Code.

### Added

- A hook before each MCP tool call. It compares the server's tool list with the version you accepted, and asks before the call when the list changed or Mira Scan reported problems.
- Automatic scans of servers in your own config files and in installed plugins, on their first call. A clean result sets the baseline. Any other result waits for you to accept it.
- In Claude Code's auto and bypass modes, the call is stopped so you make the decision yourself, in a form or a terminal.
- `guard_status` and `guard_decide` MCP tools, to answer inside Claude Code.
- Automatic install of Mira Scan (`@mira-tools/scan`) at session start.
