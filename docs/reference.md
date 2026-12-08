# Reference

Start with the [README](../README.md). "Older builds" below means versions from before card titles existed; none of them was released publicly.

## Worktrees

Found from the working directory, a linked Git worktree uses the project memory of its main checkout, so every worktree of a repository shares one memory. This only happens when both sides of the worktree registration agree, the main checkout is not HOME and (if `SAMSK_PROJECT_CONFINEMENT_ROOT` is set) lies inside that root; with that root set, no Git file outside it is read (the worktree's `commondir` and `gitdir` registration files included), and Git pointer files are read only when they are small regular files. `--project <dir>` is always taken as given. If the worktree's own `.agents/memory` holds cards that are missing or different in the main checkout, `context` says so and `health` lists them; nothing is moved.

## Card format

Each card is one line, followed by a receipt (a hash of the line) and, when written by this version, a meta line:

```markdown
- m-0123456789abcdef | lesson | project | active | 2026-11-25 | Concise rule text | src:source | [[m-other]] | always
<!-- memory-receipt:<sha256 of the card line> m-0123456789abcdef -->
<!-- memory-meta:m-0123456789abcdef {"title":"Short title","for":"…","rev":"…","changed":"2026-11-25","created":"2026-11-20"} -->
```

- The card and receipt lines are exactly what older builds write, and older builds still read and write these files. They ignore the meta line (and count it as a malformed line).
- **Title**: at most 80 characters, no `|`, no `-->`, no control characters. `add` uses `--title`, else the rule itself when it fits; if the rule exceeds 80 characters (or contains `-->`) and no `--title` is passed, `add` refuses it (internal `import-zenith` is exempt). A card without a meta line is valid.
- **Dates**: the card line's date is the last change of any kind. `changed` is when the rule text last changed and `created` when the card was added; this version writes both. Cards written before it have neither (shown as unknown).
- **Stale titles and dates**: `for` ties the title to the rule text and to whether the card is shareable; `rev` ties `changed` to the whole card line. If an older build or a hand edit changes the card, the title is no longer shown (the index shows the start of the rule instead) and `changed` counts as unknown. A private card's title is never shown after the card becomes shareable, until a new title is written.

## Loading memory: index or full

- `samsk context` (plain text default, or `--index`): one line per active card, `- m-0123abcd <title>`, grouped by scope, pinned (`always`) cards first and marked `*`, then newest first. Default budget 8,000; beyond it the oldest unpinned cards are dropped first, then pinned ones, with a warning. Ids are shortened to 8 hex characters, longer when two visible cards share the prefix. `--index --json` gives the cards (no rendered text) on one line. `--stale-days` applies only to `--full` (and legacy `--json`) mode and is rejected in index mode.
- `samsk context --full`: the full rules, up to the budget (default 1,500 estimated tokens). For backward compatibility with existing JSON callers, `samsk context --json` without `--index` also returns the full-text JSON payload with default budget 1,500.
- `samsk get <id> [<id>…]` reads cards in full; it accepts the short ids the index prints. One id gives one object (with `title`, `created`, `changed`), several give a list.

Token counts are samsk's estimate (bytes / 4), not a model tokenizer.

## History and recovery

- Every add, update, delete, title, restore and compact made by this version is recorded in `history.jsonl` next to the cards: who claimed to write it (`--author`, else `SAMSK_AUTHOR`, else `unknown`), and the card before and after. Changes made by older builds or by hand are noticed at the next write and recorded as found, without an author.
- `history.jsonl` is never committed: it holds every past text. If you keep `~/.agents` in Git, add `history.jsonl` to its `.gitignore`. For a project the CLI adds it to the local exclude list of the checkout that owns the folder (an ancestor when `--project` names a subdirectory; never a Git directory outside `SAMSK_PROJECT_CONFINEMENT_ROOT`), then checks that Git in fact ignores it. When that cannot be verified, the write result warns that history may show up in Git; run `samsk git-setup` or add `.agents/memory/history.jsonl` to `.gitignore`. `health` reports a history file Git does not ignore, and `unverified` when a `.gitignore` negation (`!…`) could re-include it.
- `samsk history [<id>]` lists changes; `samsk restore <id> [--to <step>]` writes an earlier version back (as a new recorded change). A restored profile card always comes back private.
- `samsk git-setup [--project <dir>]` adds `log.md merge=union` to the project's `.agents/memory/.gitattributes`, so two branches that add cards do not conflict in `log.md`. Card files keep normal Git conflicts; samsk refuses to write a file that has conflict markers.

## Size limits

Older builds cannot read a kind file over 128 KiB or more than 1 MiB of memory loaded together, so writes may not grow past either (a write that shrinks an oversized file is allowed), with a warning from 75%. This version reads larger files (up to 4 MiB each) with a notice. `samsk compact [--older-than 14]` moves archived, retracted and superseded cards unchanged for that many days into `archive.md` in the same folder (not loaded by any command); `--dry-run` shows what would move, `--undo` moves them back. `archive.md` keeps one copy per card (the newest); `restore` of an archived card takes it out of the archive. `restore` brings back the chosen step's title as it was, including no title. `--undo` drops an archived copy whose whole block (card, receipt and meta line) is identical to the card already back (`reconciled`) and leaves in the archive a copy whose id is live in any kind file of the store with other content (skipped as `different-version-present`); it obeys the same size limits as other writes. The 1 MiB total is checked against the global store, the largest profile (for a global write) or the caller's profile, and the caller's project; project stores of other callers cannot be seen from here, so a global write can still push another project's session past the total. `samsk compact` is available once older builds are retired from shared stores.

## Shareable-only mode

`--only-shareable-profile` (with `--profile`) shows only the shareable cards of that profile, in every command: context, index, get, search (and neighbours), health and `title --missing`. `add`, `history`, `restore` and `compact` are refused in this mode (`scope_denied`). `update` and `delete` only reach shareable cards, recheck that under the lock, and return no links or replacement ids of cards the caller cannot see (a hidden replacement shows as `superseded:private`); `health` lists no missing replacement in this mode.

## Features

- **No approval prompts:** agents read and write cards directly.
- **Multi-term BM25 search by default** (plus `--regex` for literal regex mode).
- **Fact freshness:** `context --full` shows dates on `fact` cards (flagging facts older than 30 days) and `health` lists `staleFacts` (by `changed` when known).
- **Health:** duplicates, broken links, stale facts, malformed lines, receipt mismatches, conflict markers, changes made outside samsk, missing `superseded:` targets, files near their size limit, and under `meta`: stray meta lines (orphan, duplicate, wrong id, invalid), stale titles or dates, the number of active cards without a title and the size of the full index against the 8,000 budget.
- **Zero-dependency stdio MCP server (`samsk mcp`):** newline-delimited JSON-RPC 2.0 exposing `samsk_context` (`mode: index|full`, default `index`), `samsk_search`, `samsk_get` (`id` or `ids`), `samsk_add` (`title`, `author`, `create_profile`), `samsk_update` (`title`, `author`), `samsk_health` and `samsk_profiles`. Arguments are checked against each tool's schema; `""`, `[""]`, `0` and `null` count as not given. Behaviour change: out-of-schema arguments that older builds tolerated (for example `limit: 51` on `samsk_search`, maximum 50) are now rejected. History, restore and compact are CLI only.

## Shared servers

Set `SAMSK_ALLOW_PROJECT=0` when several clients share one MCP server. It then serves only the `global` and `profile` scopes; project cards stay with the local CLI.

In a container, mount the samsk source read-only, the memory folder read-write and the agent definitions read-only, then point samsk at them:

```json
{
  "mcpServers": {
    "samsk": {
      "command": "node",
      "args": ["/opt/samsk/bin/samsk", "mcp"],
      "env": {
        "SAMSK_GLOBAL_DIR": "/opt/samsk-memory",
        "SAMSK_AGENTS_DIR": "/opt/samsk-agents",
        "SAMSK_ALLOW_PROJECT": "0"
      }
    }
  }
}
```

The server has no login of its own. Every client that can reach it can read and write all global and profile cards.

## Environment variables

- `AGENTS_HOME`: overrides `~/.agents`.
- `SAMSK_GLOBAL_DIR`: overrides `<AGENTS_HOME>/memory`.
- `SAMSK_AGENTS_DIR`: overrides `<AGENTS_HOME>/agents`.
- `SAMSK_PROFILE` / `HERMES_PROFILE` / `AGENT_PROFILE`: default profile slug.
- `SAMSK_AUTHOR`: default author recorded in history.
- `SAMSK_ALLOW_PROJECT=0`: disables the `project` and `file` scopes (recommended for shared servers).
- `SAMSK_PROJECT_CONFINEMENT_ROOT`: project memory must lie inside this folder.

## Commands

```sh
samsk context [--index | --full] [--profile <slug>] [--project <dir>] [--budget 8000, or 1500 with --full] [--stale-days 30] [--only-shareable-profile] [--json]
samsk search <query> [--regex] [--scope global|profile|project|file|all] [--profile <slug>] [--kind <k>] [--all] [--json]
samsk get <id> [<id>...] [--profile <slug>] [--project <dir>] [--json]
samsk add --kind decision|fact|lesson|trait --scope global|profile|project|file [--profile <slug>] [--target <relpath>] --rule "..." [--title "..."] [--source "..."] [--links id1,id2] [--always] [--author <who>] [--create-profile]
samsk update <id> [--rule "..."] [--title "..."] [--status active|archived|retracted] [--superseded-by <id>] [--source "..."] [--links id1,id2] [--always true|false] [--author <who>]
samsk delete <id> [--scope global|profile|project|file] [--profile <slug>] [--project <dir>]
samsk title <id> <text>                # set a title; the card line is not touched
samsk title --missing [--all] --json   # cards without a valid title: [{ id, kind, scope, target?, rule, for }]
samsk title --from-file <items.json>   # apply [{ id, title, for }]; items whose card changed since export are rejected and listed; a batch that would take any file or the loaded total past its size limit is refused whole
samsk history [<id>] [--since <date|7d>] [--all]
samsk restore <id> [--to <step>]
samsk compact [--older-than 14] [--scope global|profile|project|all] [--dry-run] [--undo]
samsk git-setup [--project <dir>]
samsk health [--scope ...] [--profile <slug>] [--project <dir>] [--stale-days 30] [--json]
samsk profiles [--json]
samsk import-zenith [--project <dir>] [--json]   # import cards from a project's .zenith/memory folder
samsk mcp [--global-dir <dir>] [--agents-dir <dir>]
```

A first write to a profile that has no folder or agent file, and whose name looks like a misspelling of an existing one, is refused; `--create-profile` (or MCP `create_profile: true`) confirms a new profile. A distinct new profile that resembles no existing profile is allowed without `--create-profile`.

## Read telemetry and graduation hints

`samsk get` records distinct opened card IDs and timestamps in a local Git-ignored `usage.jsonl` sidecar beside each store's cards (never card text or queries, never touching tracked Markdown or `context --index`, and failing silently on read-only mounts or unverified Git ignore states).

When an active `lesson` card reaches 5 opens, `get` adds a one-line `graduationHint` (with a best-effort 5-day cooldown recorded in `usage.jsonl` without taking the write lock): `profile` lessons suggest graduating to the bot's own `.agents/skills/`, `project`/`file` lessons suggest the project's `.agents/skills/`, and `global` lessons recommend asking the user instead of auto-promoting. `samsk health --json` reports `usage.graduationCandidates`, and `samsk git-setup` also excludes `usage.jsonl` locally.
