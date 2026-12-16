# Contributing to Files

Start with the [tour](https://bac2day1.github.io/files/) and [development setup](README.md#develop). For a large change, open a feature request first so we can agree on the user experience.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Use Node.js 22.18+ and `npm ci`. Use sample files and a separate data folder, never your real library.
3. Keep the change focused. Include a regression test for a bug, and update the affected docs.
4. Run `npm run typecheck`, `npm test` and `npm run build`.
5. Open a pull request describing what changed and how you checked it. For interface changes, include desktop and phone screenshots with fictional data.

Edit [the walkthrough](docs/walkthrough.html), not its generated copies. Run `npm run build:server` and include both updated outputs. Screenshots in `docs/screenshots` are published publicly.

## Privacy and licensing

- Never post credentials, sign-in codes, private links, real faces, locations or personal files. Use mocked cloud responses in tests.
- [Report security issues privately](SECURITY.md), not in a public issue or pull request.
- Submit only work you can share under [AGPL-3.0-only](LICENSE). Identify the source and license of any third-party assets.
