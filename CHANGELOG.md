# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.2]

First public release.

- A hook before each MCP tool call compares the server's tool list with the version you accepted, and asks you first when it changed or when Mira Scan found problems.
- The first call to a server in your own config files, or in an installed plugin, is read and scanned by itself. A clean first scan sets the baseline. Only you can accept anything else.
- In Claude Code's auto and bypass modes the call is stopped, because Claude would be answering for you. You answer in a form, or in a terminal.
- `guard_status` and `guard_decide` tools to answer inside Claude Code.
- Installs Mira Scan (`@mira-tools/scan`) for itself at the next session start.
