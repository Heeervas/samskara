import { stat, readFile } from 'node:fs/promises';
import { fail } from './cards.mjs';
import { runMcpServer } from './mcp.mjs';
import {
  addCard,
  applyTitles,
  compactMemory,
  contextIndex,
  contextMemory,
  deleteCard,
  getCard,
  getCards,
  gitSetup,
  healthMemory,
  historyMemory,
  importZenith,
  listProfiles,
  missingTitles,
  restoreCard,
  searchMemory,
  setTitle,
  updateCard,
} from './store.mjs';

const VERSION = '0.5.0'; // Matches the MCP server version in mcp.mjs.

const COMMAND_HELP = {
  context: {
    usage: 'samsk context [--index | --full] [--profile <slug>] [--project <dir>] [--budget 8000, or 1500 with --full] [--stale-days 30] [--only-shareable-profile] [--json]',
    example: 'samsk context --profile work',
  },
  search: {
    usage: 'samsk search (<query words> | --query "...") [--regex] [--scope global|profile|project|file|all] [--profile <slug>] [--project <dir>] [--kind <k>] [--all] [--json]',
    example: 'samsk search two words',
  },
  get: {
    usage: 'samsk get <id> [<id>...] [--profile <slug>] [--project <dir>] [--only-shareable-profile] [--json]',
    example: 'samsk get m-0123456789abcdef m-01234567',
  },
  add: {
    usage: 'samsk add --kind <decision|fact|lesson|trait> --scope <global|profile|project|file> [--profile <slug>] --rule "..." [--source "..."] [--always]',
    options: '[--title "..." (at most 80 characters)] [--target <relpath> (file scope)] [--links id1,id2] [--author <who>] [--create-profile] [--force] [--json]',
    example: 'samsk add --kind lesson --scope project --rule "Validate the focused tests first."',
  },
  update: {
    usage: 'samsk update <id> [--rule "..."] [--title "..."] [--status active|archived|retracted] [--superseded-by <id>] [--source "..."] [--links id1,id2] [--always true|false] [--scope global|profile|project|file] [--profile <slug>] [--project <dir>] [--author <who>] [--json]',
    example: 'samsk update m-0123456789abcdef --status archived',
  },
  delete: {
    usage: 'samsk delete <id> [--scope global|profile|project|file] [--profile <slug>] [--project <dir>] [--author <who>] [--json]',
    example: 'samsk delete m-0123456789abcdef --scope global',
  },
  title: {
    usage: 'samsk title (<id> <text> | --missing [--all] | --from-file <items.json>) [--profile <slug>] [--project <dir>] [--author <who>] [--json]',
    example: 'samsk title m-0123456789abcdef "Ask before pushing"',
  },
  history: {
    usage: 'samsk history [<id>] [--since <date|7d>] [--all] [--profile <slug>] [--project <dir>] [--json]',
    example: 'samsk history m-0123456789abcdef',
  },
  restore: {
    usage: 'samsk restore <id> [--to <step number from history>] [--profile <slug>] [--project <dir>] [--author <who>] [--json]',
    example: 'samsk restore m-0123456789abcdef',
  },
  compact: {
    usage: 'samsk compact [--older-than <days, default 14>] [--scope global|profile|project|all] [--dry-run] [--undo] [--profile <slug>] [--project <dir>] [--author <who>] [--json]',
    example: 'samsk compact --dry-run',
  },
  'git-setup': {
    usage: 'samsk git-setup [--project <dir>] [--json]',
    example: 'samsk git-setup --project .',
  },
  health: {
    usage: 'samsk health [--scope ...] [--profile <slug>] [--project <dir>] [--stale-days 30] [--json]',
    example: 'samsk health --scope global',
  },
  profiles: {
    usage: 'samsk profiles [--json]',
    example: 'samsk profiles --json',
  },
  'import-zenith': {
    usage: 'samsk import-zenith [--project <dir>] [--json]',
    example: 'samsk import-zenith --project .',
  },
  mcp: {
    usage: 'samsk mcp [--global-dir <dir>] [--agents-dir <dir>]',
    example: 'samsk mcp',
  },
};

const HELP = `samsk — multi-agent portable memory (global -> profile -> project)

Usage:
${Object.values(COMMAND_HELP).map(({ usage, options }) => `  ${usage}${options ? ` ${options}` : ''}`).join('\n')}
  samsk --version | -v
  samsk [<command>] --help | -h
`;

function usageError(command, message) {
  const usage = Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command].usage : undefined;
  fail(usage ? `${message}\n${usage}` : message);
}

function showHelp(command) {
  if (!Object.hasOwn(COMMAND_HELP, command)) {
    process.stdout.write(HELP);
    return;
  }

  const { usage, options, example } = COMMAND_HELP[command];
  process.stdout.write(`Usage:\n${usage}\n${options ? `Options: ${options}\n` : ''}Example: ${example}\n`);
}

const VALUE_FLAGS = new Set([
  'profile',
  'project',
  'budget',
  'scope',
  'kind',
  'target',
  'rule',
  'source',
  'links',
  'status',
  'superseded-by',
  'limit',
  'id',
  'date',
  'stale-days',
  'query',
  'global-dir',
  'agents-dir',
  'author',
  'since',
  'to',
  'older-than',
  'title',
  'from-file',
]);

const BOOL_FLAGS = new Set([
  'json',
  'all',
  'force',
  'regex',
  'only-shareable-profile',
  'dry-run',
  'undo',
  'create-profile',
  'index',
  'full',
  'missing',
  'help',
  'h',
  'version',
]);

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }

    const eq = token.indexOf('=');
    const rawKey = eq >= 0 ? token.slice(0, eq) : token;
    const key = rawKey === '-v' ? 'version' : rawKey.replace(/^--?/, '');
    const inlineVal = eq >= 0 ? token.slice(eq + 1) : undefined;

    if (key === 'always' || key === 'shareable') {
      if (inlineVal !== undefined) {
        flags[key] = inlineVal === 'true';
      } else if (argv[i + 1] === 'true' || argv[i + 1] === 'false') {
        flags[key] = argv[++i] === 'true';
      } else {
        flags[key] = true;
      }

      continue;
    }

    if (BOOL_FLAGS.has(key)) {
      flags[key] = inlineVal === undefined ? true : inlineVal === 'true';
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      const value = inlineVal ?? argv[++i];

      if (value === undefined || (inlineVal === undefined && /^(?:--|-[hv]$)/.test(value))) {
        usageError(positionals[0], `missing value for --${key}`);
      }

      flags[key] = value;
      continue;
    }

    usageError(positionals[0], `unknown flag: ${rawKey}`);
  }

  return { positionals, flags };
}

function parseLinks(raw) {
  if (raw === undefined) {
    return undefined;
  }

  if (raw === '' || raw === '[]') {
    return [];
  }

  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function baseOptions(flags) {
  return {
    ...(flags.profile ? { profile: flags.profile } : {}),
    ...(flags.project ? { project: flags.project } : {}),
    ...(flags['global-dir'] ? { globalDir: flags['global-dir'] } : {}),
    ...(flags['agents-dir'] ? { agentsDir: flags['agents-dir'] } : {}),
    ...(flags.author ? { author: flags.author } : {}),
    ...(flags['create-profile'] ? { createProfile: true } : {}),
    ...(flags['only-shareable-profile'] ? { onlyShareableProfile: true } : {}),
    via: 'cli',
  };
}

/** A numeric flag as a number, or undefined when absent; anything that is not a number is a usage error. */
function numberFlag(command, flags, name) {
  const raw = flags[name];

  if (raw === undefined) {
    return undefined;
  }

  if (String(raw).trim() === '' || !Number.isFinite(Number(raw))) {
    usageError(command, `--${name} must be a number, got: ${raw}`);
  }

  return Number(raw);
}

function withWarningLines(text, warnings = []) {
  return [text, ...warnings.map((warning) => `warning: ${warning}`)].join('\n');
}

function historyActorLabel(record) {
  if (record.kind !== 'intent') {
    return 'found on disk, writer unknown';
  }

  const author = record.actor?.author ?? 'unknown';
  const origin = [record.actor?.profile ? `profile ${record.actor.profile}` : null, record.actor?.via].filter(Boolean).join(', ');

  return `${author === 'unknown' ? 'author unknown' : `${author} (claimed)`}${origin ? ` [${origin}]` : ''}`;
}

function historyLines(record) {
  const what = record.kind === 'intent' ? `${record.action}${record.state === 'uncertain' ? ' (uncertain: not confirmed as applied)' : ''}` : record.kind;
  const lines = [`#${record.seq} ${record.ts} [${record.store}] ${what} ${record.id} by ${historyActorLabel(record)}`];

  // A snapshot is the card line, then its meta line when it has one.
  if (record.before) {
    lines.push(...record.before.split('\n').map((text) => `  - ${text}`));
  }

  if (record.after) {
    lines.push(...record.after.split('\n').map((text) => `  + ${text}`));
  }

  return lines;
}

function writeOut(value, asJson) {
  if (asJson || typeof value !== 'string') {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else {
    process.stdout.write(`${value}\n`);
  }
}

function requireId(command, rest) {
  if (!rest[0]) {
    usageError(command, 'missing id');
  }

  return rest[0];
}

async function runContextIndex({ command, flags, opts }) {
  if (flags['stale-days'] !== undefined) {
    usageError(command, '--stale-days applies only to --full mode');
  }

  const budget = numberFlag(command, flags, 'budget');
  const res = await contextIndex({ ...opts, ...(budget !== undefined ? { budget } : {}) });

  if (!flags.json) {
    writeOut(res.text, false);
    return;
  }

  // The JSON form carries the cards, not the rendered text, on one line: it has to stay small.
  const payload = { ...res };
  delete payload.text;
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function runContextFull({ command, flags, opts }) {
  const staleDays = numberFlag(command, flags, 'stale-days');
  const res = await contextMemory({
    ...opts,
    budget: numberFlag(command, flags, 'budget') ?? 1500,
    ...(staleDays !== undefined ? { staleDays } : {}),
    ...(flags['only-shareable-profile'] ? { onlyShareableProfile: true } : {}),
  });
  writeOut(flags.json ? res : res.text, Boolean(flags.json));

  if (flags.json) {
    return;
  }

  for (const message of [res.warning, ...(res.notices ?? [])].filter(Boolean)) {
    process.stderr.write(`[samsk] ${message}\n`);
  }
}

async function runContext({ command, flags, opts }) {
  if (flags.index && flags.full) {
    usageError(command, 'use either --index or --full, not both');
  }

  // Plain text defaults to the titles index; --json without --index stays full-text for legacy callers.
  if (flags.index || (!flags.full && !flags.json)) {
    await runContextIndex({ command, flags, opts });
    return;
  }

  await runContextFull({ command, flags, opts });
}

function searchResultLines(res) {
  const lines = res.results.map((c) => {
    const loc = c.target ? `${c.scope}:${c.target}` : c.scope;
    return `- ${c.id} [${loc}] (${c.kind}, ${c.status}, ${c.date}) ${c.rule}`;
  });

  if (res.omitted) {
    lines.push(`(${res.omitted} more omitted)`);
  }

  return lines.join('\n');
}

async function runSearch({ command, rest, flags, opts }) {
  if (flags.query !== undefined && rest.length > 0) {
    usageError(command, 'use either positional query words or --query, not both');
  }

  const query = flags.query ?? rest.join(' ').trim();

  if (!query.trim()) {
    usageError(command, 'missing search query');
  }

  const limit = numberFlag(command, flags, 'limit');
  const res = await searchMemory(query, {
    ...opts,
    ...(flags.scope ? { scope: flags.scope } : {}),
    ...(flags.kind ? { kind: flags.kind } : {}),
    ...(flags.target ? { target: flags.target } : {}),
    ...(limit !== undefined ? { limit } : {}),
    regex: Boolean(flags.regex),
    all: Boolean(flags.all),
  });

  if (flags.json) {
    writeOut(res, true);
  } else if (!res.results.length) {
    writeOut(`No matches for "${query}" (${res.mode}).`, false);
  } else {
    writeOut(searchResultLines(res), false);
  }
}

async function runGet({ command, rest, opts }) {
  const id = requireId(command, rest);
  writeOut(rest.length === 1 ? await getCard(id, opts) : await getCards(rest, opts), true);
}

async function runAdd({ command, flags, opts }) {
  for (const key of ['kind', 'scope', 'rule']) {
    if (!flags[key]) {
      usageError(command, `missing required flag: --${key}`);
    }
  }

  const res = await addCard(
    {
      id: flags.id,
      kind: flags.kind,
      scope: flags.scope,
      profile: flags.profile,
      target: flags.target,
      date: flags.date,
      rule: flags.rule,
      title: flags.title,
      source: flags.source,
      links: parseLinks(flags.links),
      always: Boolean(flags.always),
      shareable: Boolean(flags.shareable),
      force: Boolean(flags.force),
    },
    opts,
  );

  if (flags.json) {
    writeOut(res, true);
  } else if (res.duplicate) {
    writeOut(`Duplicate (kept existing): ${res.card.id} (${res.path})`, false);
  } else {
    writeOut(withWarningLines(`Added ${res.card.id} -> ${res.path}`, res.warnings), false);
  }
}

async function runUpdate({ command, rest, flags, opts }) {
  const res = await updateCard(
    requireId(command, rest),
    {
      rule: flags.rule,
      title: flags.title,
      status: flags.status,
      supersededBy: flags['superseded-by'],
      source: flags.source,
      links: parseLinks(flags.links),
      always: flags.always,
      shareable: flags.shareable,
    },
    {
      ...opts,
      ...(flags.scope ? { scope: flags.scope } : {}),
    },
  );

  writeOut(
    flags.json ? res : withWarningLines(`Updated ${res.card.id} (${res.card.status}) in ${res.path}`, res.warnings),
    Boolean(flags.json),
  );
}

async function runDelete({ command, rest, flags, opts }) {
  const res = await deleteCard(requireId(command, rest), {
    ...opts,
    ...(flags.scope ? { scope: flags.scope } : {}),
  });

  writeOut(flags.json ? res : withWarningLines(`Deleted ${res.id} from ${res.path}`, res.warnings), Boolean(flags.json));
}

const TITLE_FILE_MAX_BYTES = 4 * 1024 * 1024;

async function readTitleItems(command, path) {
  const info = await stat(path).catch(() => null);

  if (!info || !info.isFile() || info.size > TITLE_FILE_MAX_BYTES) {
    usageError(command, `--from-file must name a JSON file of at most ${TITLE_FILE_MAX_BYTES} bytes: ${path}`);
  }

  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    fail(`--from-file is not valid JSON: ${error.message}`);
  }
}

function titleOutcomeLines(res) {
  const lines = [`Applied ${res.applied.length} title(s); rejected ${res.rejected.length}.`];

  for (const item of res.rejected) {
    lines.push(`- ${item.id}: ${item.reason}`);
  }

  return withWarningLines(lines.join('\n'), res.warnings);
}

function missingTitleLines(cards) {
  if (!cards.length) {
    return 'Every card has a title.';
  }

  return cards
    .map((card) => `- ${card.id} [${card.target ? `${card.scope}:${card.target}` : card.scope}] ${card.rule}`)
    .join('\n');
}

async function runTitle({ command, rest, flags, opts }) {
  if (flags.missing) {
    const cards = await missingTitles({ ...opts, all: Boolean(flags.all) });
    writeOut(flags.json ? cards : missingTitleLines(cards), Boolean(flags.json));
    return;
  }

  if (flags['from-file'] !== undefined) {
    const items = await readTitleItems(command, flags['from-file']);
    const res = await applyTitles(items, { ...opts, checkFor: true });
    writeOut(flags.json ? res : titleOutcomeLines(res), Boolean(flags.json));
    return;
  }

  if (rest.length < 2) {
    usageError(command, 'expected <id> <text>, --missing or --from-file <file>');
  }

  const res = await setTitle(rest[0], rest.slice(1).join(' '), opts);
  const [applied] = res.applied;
  writeOut(flags.json ? res : withWarningLines(`Titled ${applied.id}: ${applied.title}`, res.warnings), Boolean(flags.json));
}

async function runHistory({ rest, flags, opts }) {
  const res = await historyMemory({
    ...opts,
    ...(rest[0] ? { id: rest[0] } : {}),
    ...(flags.since ? { since: flags.since } : {}),
    all: Boolean(flags.all),
  });

  if (flags.json) {
    writeOut(res, true);
  } else if (!res.records.length) {
    writeOut('No recorded changes.', false);
  } else {
    writeOut(res.records.flatMap(historyLines).join('\n'), false);
  }
}

async function runRestore({ command, rest, flags, opts }) {
  const to = numberFlag(command, flags, 'to');
  const res = await restoreCard(requireId(command, rest), {
    ...opts,
    ...(to !== undefined ? { to } : {}),
  });

  writeOut(flags.json ? res : withWarningLines(`Restored ${res.card.id} in ${res.path}`, res.warnings), Boolean(flags.json));
}

async function runGitSetup({ flags, opts }) {
  const res = await gitSetup(opts);
  const text = `${res.changed ? 'Added the log merge rule to' : 'Already set in'} ${res.path}`;
  writeOut(flags.json ? res : text, Boolean(flags.json));
}

function compactLines(res) {
  const verb = res.undo ? 'moved back' : 'moved to archive.md';
  const lines = res.stores.map((store) => {
    const cards = store.moved ?? store.restored;
    const skipped = store.skipped?.length ? `, ${store.skipped.length} left in the archive` : '';

    return `${store.scope}: ${cards.length} card(s) ${store.applied ? verb : `would be ${verb}`}${skipped}`;
  });

  return [...lines, ...res.stores.flatMap((store) => (store.warnings ?? []).map((warning) => `warning: ${warning}`))].join('\n');
}

async function runCompact({ command, flags, opts }) {
  const olderThanDays = numberFlag(command, flags, 'older-than');
  const res = await compactMemory({
    ...opts,
    ...(olderThanDays !== undefined ? { olderThanDays } : {}),
    ...(flags.scope ? { scope: flags.scope } : {}),
    dryRun: Boolean(flags['dry-run']),
    undo: Boolean(flags.undo),
  });

  writeOut(flags.json ? res : compactLines(res), Boolean(flags.json));
}

async function runHealth({ command, flags, opts }) {
  const staleDays = numberFlag(command, flags, 'stale-days');
  const res = await healthMemory({
    ...opts,
    ...(flags.scope ? { scope: flags.scope } : {}),
    ...(staleDays !== undefined ? { staleDays } : {}),
  });
  writeOut(res, true);
}

const COMMANDS = {
  mcp: ({ opts }) => runMcpServer(opts),
  context: runContext,
  search: runSearch,
  get: runGet,
  add: runAdd,
  update: runUpdate,
  delete: runDelete,
  title: runTitle,
  history: runHistory,
  restore: runRestore,
  compact: runCompact,
  'git-setup': runGitSetup,
  health: runHealth,
  profiles: async ({ opts }) => writeOut(await listProfiles(opts), true),
  'import-zenith': async ({ opts }) => writeOut(await importZenith(opts), true),
};

export async function main(argv) {
  const { positionals, flags } = parseArgs(argv);
  const [command, ...rest] = positionals;

  if (!command && flags.version) {
    process.stdout.write(`samsk ${VERSION}\n`);
    return 0;
  }

  if (!command || flags.help || flags.h || command === 'help') {
    showHelp(command);
    return 0;
  }

  if (flags.version !== undefined) {
    usageError(command, '--version is a global option');
  }

  if (flags.query !== undefined && command !== 'search') {
    usageError(command, 'unknown flag: --query');
  }

  if (!Object.hasOwn(COMMANDS, command)) {
    fail(`unknown command: ${command}`);
  }

  await COMMANDS[command]({ command, rest, flags, opts: baseOptions(flags) });
  return 0;
}
