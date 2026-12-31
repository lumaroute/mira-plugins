# Security policy

## Reporting a vulnerability

Do not open a public issue for a security problem.

Report it privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Include what you found, the steps to reproduce it and the plugin version.

## Scope

In scope:

- An MCP server or a cloned repository that makes the plugin miss a changed tool list.
- A decision recorded that the user did not make.
- A program started on the user's computer without their consent.
- A server or repository that reads the user's environment variables or files through the plugin.

Out of scope:

- A program already running as the user that edits the plugin's saved state. The saved state is not signed.

See [What it does not protect against](packages/mira-scan-ide/README.md#what-it-does-not-protect-against) for the full list of known limits.
