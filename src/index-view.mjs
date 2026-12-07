/**
 * The titles index: one short line per active card, grouped by scope, cut to
 * a token budget, with ids shortened to the shortest unambiguous prefix.
 */
import { basename } from 'node:path';
import { estimateTokens, fail } from './cards.mjs';
import { displayTitle } from './meta.mjs';

const CANONICAL_ID = /^m-[a-f0-9]{16}$/;
const SHORT_ID = /^m-[a-f0-9]{8,15}$/;
const SHORT_LENGTH = 'm-'.length + 8;
const SECTION_RANK = { global: 0, profile: 1, project: 2, file: 2 };

function sharedPrefixLength(a, b) {
  if (!b) {
    return 0;
  }

  let length = 0;

  while (length < a.length && a[length] === b[length]) {
    length++;
  }

  return length;
}

/**
 * Map(id -> shown id). A canonical id (`m-` + 16 hex) is shown as `m-` + 8
 * hex, lengthened until no other id in `ids` starts with it; any other id is
 * shown whole. `ids` must be every id the caller can see, omitted cards included.
 */
export function shortIds(ids) {
  const distinct = [...new Set(ids)].sort();
  const shown = new Map();

  distinct.forEach((id, index) => {
    if (!CANONICAL_ID.test(id)) {
      shown.set(id, id);
      return;
    }

    const shared = Math.max(sharedPrefixLength(id, distinct[index - 1]), sharedPrefixLength(id, distinct[index + 1]));
    shown.set(id, id.slice(0, Math.max(SHORT_LENGTH, shared + 1)));
  });

  return shown;
}

/** The full id a short id names among `ids`; the input itself when it is not a short id. */
export function resolveShortId(input, ids) {
  if (!SHORT_ID.test(input) || ids.includes(input)) {
    return input;
  }

  const matches = [...new Set(ids.filter((id) => id.startsWith(input)))];

  if (matches.length > 1) {
    fail(`short id ${input} matches several cards (${matches.join(', ')}); use more characters`, 'ambiguous');
  }

  return matches[0] ?? input;
}

export function sectionOf(card, projectName) {
  if (card.scope === 'profile') {
    return `profile:${card.target}`;
  }

  if (card.scope === 'global') {
    return 'global';
  }

  return `project:${projectName}`;
}

function indexLine(entry, shownId) {
  const marker = entry.card.always ? '*' : '-';
  // Only the file name: a full path can be hundreds of characters; `samsk get` shows it.
  const where = entry.card.scope === 'file' ? `[file:${basename(entry.card.target)}] ` : '';

  return `${marker} ${shownId} ${where}${entry.title}`;
}

/** Ids that more than one visible card carries (an explicit id reused in two scopes). */
function reusedIds(ids) {
  const seen = new Set();
  const reused = new Set();

  for (const id of ids) {
    if (seen.has(id)) {
      reused.add(id);
    }

    seen.add(id);
  }

  return reused;
}

/** The id shown for a card: its short id, or for a reused id the full id with its scope, so the two differ. */
function handleOf(entry, shown, reused) {
  if (reused.has(entry.card.id)) {
    return `${entry.card.id}@${entry.section}`;
  }

  return shown.get(entry.card.id);
}

/** Pinned first, then newest first (date the text last changed when known). */
function byPinnedThenNewest(a, b) {
  return (
    Number(Boolean(b.card.always)) - Number(Boolean(a.card.always)) ||
    b.date.localeCompare(a.date) ||
    a.card.id.localeCompare(b.card.id)
  );
}

/** Cut order: non-pinned oldest first, then pinned oldest first. */
function byCutOrder(a, b) {
  return (
    Number(Boolean(a.card.always)) - Number(Boolean(b.card.always)) ||
    a.date.localeCompare(b.date) ||
    b.card.id.localeCompare(a.card.id)
  );
}

function budgetWarning(omitted, total, budget, byScope) {
  if (!omitted) {
    return null;
  }

  const parts = Object.entries(byScope)
    .filter(([, count]) => count > 0)
    .map(([scope, count]) => `${scope}: ${count}`);

  return (
    `WARNING: ${omitted}/${total} active cards omitted due to ${budget}-token budget` +
    `${parts.length ? ` (${parts.join(', ')})` : ''}. Run \`samsk search <query>\` for omitted cards.`
  );
}

function lineBytes(line) {
  return Buffer.byteLength(line, 'utf8') + 1;
}

/** Drops cards in cut order until the whole text fits the budget. */
function cutToBudget(entries, fixedBytes, budget) {
  const sectionCounts = new Map();
  let bytes = fixedBytes;

  for (const entry of entries) {
    const count = sectionCounts.get(entry.section) ?? 0;
    bytes += entry.bytes + (count === 0 ? lineBytes(`## ${entry.section}`) : 0);
    sectionCounts.set(entry.section, count + 1);
  }

  const dropped = new Set();

  for (const entry of [...entries].sort(byCutOrder)) {
    if (Math.ceil(bytes / 4) <= budget) {
      break;
    }

    const left = sectionCounts.get(entry.section) - 1;
    bytes -= entry.bytes + (left === 0 ? lineBytes(`## ${entry.section}`) : 0);
    sectionCounts.set(entry.section, left);
    dropped.add(entry);
  }

  return entries.filter((entry) => !dropped.has(entry));
}

function renderSections(kept) {
  const lines = [];
  let current;

  for (const entry of kept) {
    if (entry.section !== current) {
      current = entry.section;
      lines.push(`## ${current}`);
    }

    lines.push(entry.line);
  }

  return lines;
}

function omittedCounts(entries, kept) {
  const keptSet = new Set(kept);
  const byScope = { global: 0, profile: 0, project: 0, file: 0 };

  for (const entry of entries) {
    if (!keptSet.has(entry)) {
      byScope[entry.card.scope]++;
    }
  }

  return byScope;
}

/**
 * Builds the index text. `cards` are the active cards to list; `allIds` every
 * id the caller can see; `metaOf(card)` its trusted meta; `header` two lines;
 * `diagnostics` warning lines that are always printed.
 */
export function buildIndex({ cards, allIds, metaOf, projectName, budget, header, diagnostics }) {
  const shown = shortIds(allIds);
  const reused = reusedIds(allIds);
  const entries = cards
    .map((card) => {
      const meta = metaOf(card);

      return { card, meta, section: sectionOf(card, projectName), date: meta.changed ?? card.date, title: displayTitle(card, meta) };
    })
    .sort((a, b) => SECTION_RANK[a.card.scope] - SECTION_RANK[b.card.scope] || a.section.localeCompare(b.section) || byPinnedThenNewest(a, b));

  for (const entry of entries) {
    entry.line = indexLine(entry, handleOf(entry, shown, reused));
    entry.bytes = lineBytes(entry.line);
  }

  const worstWarning = budgetWarning(entries.length, entries.length, budget, {
    global: entries.length,
    profile: entries.length,
    project: entries.length,
    file: entries.length,
  });
  const fixed = ['<memory>', ...header, ...diagnostics, worstWarning ?? '', '</memory>'];
  const kept = cutToBudget(entries, fixed.reduce((sum, line) => sum + lineBytes(line), 0), budget);
  const omittedByScope = omittedCounts(entries, kept);
  const warning = budgetWarning(entries.length - kept.length, entries.length, budget, omittedByScope);
  const text = ['<memory>', ...header, ...renderSections(kept), ...diagnostics, ...(warning ? [warning] : []), '</memory>'].join(
    '\n',
  );

  return {
    text,
    tokens: estimateTokens(text),
    kept,
    omitted: entries.length - kept.length,
    omittedByScope,
    ...(warning ? { warning } : {}),
  };
}

/** The compact card shape of `context --index --json`. */
export function indexCard(entry) {
  const { card, meta } = entry;

  return {
    id: card.id,
    kind: card.kind,
    scope: card.scope,
    ...(card.scope === 'profile' ? { target: card.target } : {}),
    status: card.status,
    date: card.date,
    ...(meta.changed !== undefined ? { changed: meta.changed } : {}),
    ...(card.always ? { always: true } : {}),
    ...(card.shareable ? { shareable: true } : {}),
    title: entry.title,
    ...(meta.staleTitle ? { titleStale: true } : {}),
    tokens: estimateTokens(entry.line),
  };
}
