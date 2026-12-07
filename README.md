# samskara

Shared memory for AI coding agents, kept as plain Markdown files you can read, edit and commit.

Each memory is one short card: a decision, a fact, a lesson or a trait. Every agent that can run a command or speak MCP reads and writes the same cards, so what you tell one agent is there for the next.

- **Plain files.** No database, account, network access or runtime dependencies. Needs Node.js 22.19 or later.
- **Three layers.** Global cards, cards for one agent profile, and cards that live in a project's repository.
- **Small context.** Agents load an index with one title per card, then open only the cards they need.
- **Recoverable.** Each change made through samsk is recorded locally, and earlier versions can be restored.

In Indian philosophy, a *samskara* is the impression an experience leaves on the mind. The command is `samsk`.

## Install

```sh
npm install --global github:Heeervas/samskara
```

## Try it

```sh
samsk add --kind lesson --scope global --rule "Check CSV headers before import." --always
samsk context
samsk search "csv import"
samsk health
```

`context` prints the index. Pass an id from it to `samsk get` to read the whole card. Run `samsk <command> --help` for flags and an example.

## Connect your agents

**With a shell.** Add this to the instructions file your agent reads, such as `AGENTS.md` or `CLAUDE.md`:

```markdown
## Memory

- At the start of a session run `samsk context`. Read relevant cards with `samsk get <id>`.
- Before assuming a preference or a past decision, run `samsk search "<topic>"`.
- When the user corrects you or settles a decision, search first, then `samsk add` or `samsk update`.
```

**With MCP.** Register a stdio server:

```json
{
  "mcpServers": {
    "samsk": { "command": "samsk", "args": ["mcp"] }
  }
}
```

It offers `samsk_context`, `samsk_search`, `samsk_get`, `samsk_add`, `samsk_update`, `samsk_health` and `samsk_profiles`. For a server shared by several people or projects, read [Shared servers](docs/reference.md#shared-servers) first.

## Where cards live

| Scope | Location | Use |
|---|---|---|
| `global` | `~/.agents/memory/` | Preferences and lessons for every project |
| `profile` | `~/.agents/memory/profiles/<slug>/` | Cards for one agent or role |
| `project` | `<project>/.agents/memory/` | Decisions and facts about one repository |
| `file` | `<project>/.agents/memory/`, with `--target <path>` | Notes tied to one file |

Project cards are ordinary files in your repository, so committing them shares them with everyone who can read it. Cards are not encrypted: do not store secrets in them. Profiles organize memory; they are not a security boundary between agents that can read your files.

## More

- [Reference](docs/reference.md): card format, history, size limits, environment variables and all commands.
- [Changelog](CHANGELOG.md)

Tested on Linux. Run the tests with `npm test`; they use temporary folders, not your cards.

## License

[MIT](LICENSE)
