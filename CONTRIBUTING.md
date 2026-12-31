# Contributing

Thank you for helping. Bug reports, fixes and tests are welcome.

## Questions and ideas

Ask questions and share ideas in [Discussions](../../discussions). Issues are for bugs and for feature proposals.

## Bug fixes

Open bugs are the issues with the `bug` label. They are a good place to start.

Once you start work on a bug, say so on the issue. That stops two people working on the same one. If the bug has no issue, open one first and use the bug template.

## New features

Before you write a feature, open a feature request. We talk through the idea first, before you spend time on it. A plugin that asks less, or trusts more, needs a strong reason: what it still stops, and a test that shows it.

## Pull requests

To keep this repository free of spam, only people with write access can open a pull request for now. If you want to fix something, comment on the issue. A maintainer will invite you, or apply the change with your credit. This may change as the project grows.

## Development

You need Node 22.13 or newer.

1. Fork the repository and clone your fork.
2. Run `npm run setup`.
3. Run `npm install -g @mira-tools/scan`. The end-to-end tests run the real `mira-scan` command.
4. Run `export MIRA_SCAN_MIGRATIONS="$(npm root -g)/@mira-tools/scan/dist/storage/migrations"`. The tests build their test database from the migrations that ship with it.
5. Change the code in `packages/mira-scan-ide/src`, and add a test next to it (`*.test.ts`).
6. Run `npm test`.
7. Run `npm run build:plugin` and commit the rebuilt `plugins/mira-scan/lib/cli.js`. CI fails when it is out of date.
8. Add a line to `CHANGELOG.md`, in the existing format.

Keep warnings free of text the server wrote. Only names, counts and rule ids may appear in them.

By contributing you agree that your work is licensed under Apache-2.0, as this project is.
