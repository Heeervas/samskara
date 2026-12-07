# Working on samskara

A Node.js CLI and stdio MCP server for Markdown memory cards. Read `README.md` and `docs/reference.md` first; they describe the behaviour the code must keep.

- `src/store.mjs` reads and writes cards; `src/cli.mjs` and `src/mcp.mjs` are the two entry points. `src/cards.mjs`, `src/meta.mjs` and `src/history.mjs` own the on-disk formats.
- No runtime dependencies.
- The tool was called engram before its public release. Keep the `.engram.lock` name and the `ENGRAM_*` fallbacks: older builds may share the same memory folders.
- Card, receipt, meta and history lines are users' stored data. Add beside them; never change what an existing line means.
- Run `npm test` before proposing a change. Tests use temporary folders only and never the developer's own cards.
- A release changes the version in `package.json`, `src/cli.mjs` and `src/mcp.mjs`, adds a `CHANGELOG.md` entry and gets a `v<version>` tag.
- Keep examples and fixtures generic: no real names, hosts or private paths.
- `tasks/` is git-ignored, for maintainers' private notes.

## Memory

State and tasks: private `tasks/`. Decisions and lessons: none yet. History: `CHANGELOG.md` and Git.
