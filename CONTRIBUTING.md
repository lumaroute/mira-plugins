<p align="center">
  <img width="42" height="42" alt="Mira Scan logo" src="assets/logo.svg" />
</p>
<h1 align="center">Contributing</h1>

## Questions and ideas

Ask questions and share ideas in [Discussions](https://github.com/lumaroute/mira-plugins/discussions). Use issues for bugs and feature proposals.

## Bug fixes

Open bugs are listed on the [issues page](https://github.com/lumaroute/mira-plugins/issues?q=is%3Aopen+is%3Aissue+label%3Abug) with the `bug` label. They are a good place to start.

Once you start work on a bug, comment on the issue so nobody else picks it up. If the bug has no issue yet, open one with the bug report template.

## New features

Before you build a feature, open a [feature request](https://github.com/lumaroute/mira-plugins/issues/new/choose). We agree on the approach there before you spend time on code.

A change that makes the plugin ask less often, or trust a server sooner, needs a test that shows which changes it still catches.

## Pull requests

Pull requests are open to collaborators. To work on an issue, comment on it and a maintainer will add you as a collaborator, or apply the change and credit you.

## Development

You need Node 22.13 or newer.

1. Fork the repository and clone your fork.
2. Run `npm run setup`.
3. Install Mira Scan with `npm install -g @mira-tools/scan`. The end-to-end tests call the real `mira-scan` command.
4. Point the tests at Mira Scan's database migrations:
   ```sh
   export MIRA_SCAN_MIGRATIONS="$(npm root -g)/@mira-tools/scan/dist/storage/migrations"
   ```
5. Make your change in `packages/mira-scan-ide/src` and add a test next to it (`*.test.ts`).
6. Run `npm test`.
7. Run `npm run build:plugin` and commit the rebuilt `plugins/mira-scan/lib/cli.js`. Claude Code runs this file directly, with no build step.
8. Add an entry to `CHANGELOG.md` in the existing format.

Warnings must never include text written by the server. Only server names, counts and rule ids may appear in them.

## License

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
