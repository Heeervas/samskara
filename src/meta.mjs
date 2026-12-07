/**
 * Card meta lines: a short title and honest dates kept beside a card without
 * changing its card or receipt line, so older builds keep reading and
 * writing the same files.
 *
 *   - m-… | lesson | global | active | 2026-12-06 | <rule> | …
 *   <!-- memory-receipt:<sha256 of the card line> m-… -->
 *   <!-- memory-meta:m-… {"title":"…","for":"…","rev":"…","changed":"…","created":"…"} -->
 *
 * A meta line belongs to a card only when it names that card and sits directly
 * after the card's own receipt. `for` ties the title to the rule text and the
 * card's visibility; `rev` ties `changed` to the whole card line. When either no
 * longer matches (an older build or a hand edit changed the card), the title or
 * the date is treated as unknown instead of being trusted.
 */
import { fail, RECEIPT_PATTERN, sha256 } from './cards.mjs';

export const TITLE_MAX_CHARS = 80;

/** Refuse new cards that end up without a title (post-coexistence). */
export const REQUIRE_TITLE = true;

const META_PREFIX = '<!-- memory-meta:';
const META_PATTERN = /^<!-- memory-meta:([a-zA-Z0-9][a-zA-Z0-9._-]{0,79}) (\{.*\}) -->$/;
const META_ID = /^<!-- memory-meta:([a-zA-Z0-9][a-zA-Z0-9._-]{0,79}) /;
const HASH_PATTERN = /^[a-f0-9]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FORBIDDEN_TITLE_CHARS = /[|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function isMetaShaped(trimmedLine) {
  return trimmedLine.startsWith(META_PREFIX);
}

function characterCount(text) {
  return [...text].length;
}

/** Why `text` cannot be a title, or undefined when it can. */
export function titleProblem(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return 'a title must be a non-empty string';
  }

  if (characterCount(text.trim()) > TITLE_MAX_CHARS) {
    return `a title must be at most ${TITLE_MAX_CHARS} characters`;
  }

  if (text.includes('-->') || FORBIDDEN_TITLE_CHARS.test(text)) {
    return 'a title may not contain -->, | or control characters';
  }

  return undefined;
}

export function validTitle(text) {
  const problem = titleProblem(text);

  if (problem) {
    fail(problem);
  }

  return text.trim();
}

/** The rule itself when it is short and clean enough to serve as the title. */
export function titleFromRule(rule) {
  return titleProblem(rule) ? undefined : rule.trim();
}

/** Hash of what a title describes: the rule text and whether the card is shareable. */
export function forHash(card) {
  const visibility = card.shareable === true ? 'shareable' : 'private';

  return sha256(`${visibility}\n${card.rule}`).slice(0, 12);
}

export function revHash(cardLine) {
  return sha256(cardLine).slice(0, 12);
}

export function formatMetaLine(id, meta) {
  const ordered = {};

  for (const key of ['title', 'for', 'rev', 'changed', 'created']) {
    if (meta[key] !== undefined) {
      ordered[key] = meta[key];
    }
  }

  return `${META_PREFIX}${id} ${JSON.stringify(ordered)} -->`;
}

function fieldsAreValid(meta) {
  const checks = [
    meta.title === undefined || !titleProblem(meta.title),
    meta.for === undefined || HASH_PATTERN.test(meta.for),
    meta.rev === undefined || HASH_PATTERN.test(meta.rev),
    meta.changed === undefined || DATE_PATTERN.test(meta.changed),
    meta.created === undefined || DATE_PATTERN.test(meta.created),
  ];

  return checks.every(Boolean);
}

function parseMetaJson(text) {
  try {
    const value = JSON.parse(text);

    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** { id, meta } for a well-formed meta line; { id, invalid: true } otherwise (id may be undefined). */
export function parseMetaLine(trimmedLine) {
  const match = META_PATTERN.exec(trimmedLine);

  if (!match) {
    return { id: META_ID.exec(trimmedLine)?.[1], invalid: true };
  }

  const meta = parseMetaJson(match[2]);

  if (!meta || !fieldsAreValid(meta)) {
    return { id: match[1], invalid: true };
  }

  return { id: match[1], meta };
}

function isOwnReceipt(trimmedLine, id) {
  return RECEIPT_PATTERN.test(trimmedLine) && trimmedLine.endsWith(` ${id} -->`);
}

function isOwnMeta(trimmedLine, id) {
  return isMetaShaped(trimmedLine) && trimmedLine.startsWith(`${META_PREFIX}${id} `);
}

/**
 * The lines that belong to the card at `index`: the card line, its own
 * receipt when present, and after that receipt every consecutive meta line
 * naming the card. The first meta line is the card's; any further one is a
 * duplicate that travels with the card and is reported by health.
 */
export function readCardBlock(lines, index, id) {
  const block = { length: 1, hasReceipt: false, metaLine: undefined, meta: undefined, duplicates: 0 };

  if (!isOwnReceipt(lines[index + 1]?.trim() ?? '', id)) {
    return block;
  }

  block.hasReceipt = true;
  block.length = 2;

  while (isOwnMeta(lines[index + block.length]?.trim() ?? '', id)) {
    const trimmed = lines[index + block.length].trim();
    block.length++;

    if (block.metaLine === undefined) {
      block.metaLine = trimmed;
      block.meta = parseMetaLine(trimmed).meta;
    } else {
      block.duplicates++;
    }
  }

  return block;
}

/** History keeps a card as its line, plus its meta line on a second line when it has one. */
export function blockSnapshot(cardLine, metaLine) {
  return metaLine ? `${cardLine}\n${metaLine}` : cardLine;
}

export function splitSnapshot(snapshot) {
  const newline = snapshot.indexOf('\n');

  if (newline < 0) {
    return { cardLine: snapshot, metaLine: undefined };
  }

  return { cardLine: snapshot.slice(0, newline), metaLine: snapshot.slice(newline + 1) };
}

/**
 * What can be trusted from a card's meta: the title when `for` still matches,
 * `changed` when `rev` still matches the card line, and `created`.
 */
export function resolveMeta(card, cardLine, meta) {
  if (!meta) {
    return { title: undefined, staleTitle: false, changed: undefined, staleRev: false, created: undefined };
  }

  const titleHolds = meta.title !== undefined && meta.for === forHash(card);
  const revHolds = meta.rev === revHash(cardLine);

  return {
    title: titleHolds ? meta.title : undefined,
    staleTitle: meta.title !== undefined && !titleHolds,
    changed: revHolds ? meta.changed : undefined,
    staleRev: !revHolds,
    created: meta.created,
  };
}

/** What the index shows for a card: its title, or the start of its rule. */
export function displayTitle(card, resolved) {
  if (resolved.title !== undefined) {
    return resolved.title;
  }

  const characters = [...card.rule];

  return characters.length <= TITLE_MAX_CHARS ? card.rule : `${characters.slice(0, TITLE_MAX_CHARS).join('')}…`;
}

function untitledWarning(id) {
  return (
    `card ${id} has no title: its rule is longer than ${TITLE_MAX_CHARS} characters or contains -->; ` +
    `add one with \`samsk title ${id} "<text>"\``
  );
}

/** Meta for a card being added. `title` is the caller's title, if any. */
export function metaForNewCard(card, cardLine, title, { allowUntitled = false } = {}) {
  const chosen = title !== undefined ? validTitle(title) : titleFromRule(card.rule);

  if (chosen === undefined && REQUIRE_TITLE && !allowUntitled) {
    fail(`a title is required (at most ${TITLE_MAX_CHARS} characters): pass --title`);
  }

  const meta = {
    ...(chosen !== undefined ? { title: chosen, for: forHash(card) } : {}),
    rev: revHash(cardLine),
    changed: card.date,
    created: card.date,
  };

  return { metaLine: formatMetaLine(card.id, meta), warnings: chosen === undefined ? [untitledWarning(card.id)] : [] };
}

/**
 * The title part of the next meta. A title is only ever attested (`for`
 * recomputed) when it was given now, when it still describes the card
 * unchanged, or when it is the rule itself. Otherwise an earlier title is kept
 * with its old `for`, so it stays stale and is never shown for a card it was
 * not written for (for example a private title on a card that became shareable).
 */
function nextTitle(previous, after, explicitTitle, beforeRule) {
  const attested = (title) => ({ fields: { title, for: forHash(after) }, warnings: [] });

  if (explicitTitle !== undefined) {
    return attested(validTitle(explicitTitle));
  }

  if (previous?.title !== undefined && previous.for === forHash(after)) {
    return attested(previous.title);
  }

  const fromRule = titleFromRule(after.rule);

  if (fromRule !== undefined) {
    return attested(fromRule);
  }

  // A title that was only the old rule is dropped, not kept as a stale title nobody wrote.
  if (previous?.title !== undefined && previous.title !== beforeRule) {
    return {
      fields: { title: previous.title, ...(previous.for !== undefined ? { for: previous.for } : {}) },
      warnings: [
        `the title of ${after.id} was written for an earlier version of the card and is no longer shown; ` +
          `set a new one with \`samsk title ${after.id} "<text>"\``,
      ],
    };
  }

  return { fields: {}, warnings: [untitledWarning(after.id)] };
}

/**
 * Meta for a card rewritten by this build (update, title, restore).
 * `before` is { card, cardLine, meta } or null; `after` is { card, cardLine }.
 * With `exactTitle` the previous title is never carried over.
 * `changed` moves to `today` when the rule changes, is kept while the stored
 * `rev` proves it, and is dropped when the card was changed elsewhere.
 */
export function nextMeta(before, after, { title, today, created, exactTitle = false } = {}) {
  // `exactTitle` (restore): the title is exactly `title`, and none when it is undefined.
  const titled =
    exactTitle && title === undefined ? { fields: {}, warnings: [] } : nextTitle(before?.meta, after.card, title, before?.card.rule);
  const meta = {
    ...titled.fields,
    rev: revHash(after.cardLine),
    changed: nextChanged(before, after, today),
    created: before?.meta?.created ?? created,
  };
  // Pin-only or status-only rewrites keep the title situation as it was, so they stay silent.
  const describedChanged = !before || forHash(before.card) !== forHash(after.card);
  const warnings = describedChanged || title !== undefined ? titled.warnings : [];

  return { metaLine: formatMetaLine(after.card.id, meta), warnings };
}

function nextChanged(before, after, today) {
  if (!before || before.card.rule !== after.card.rule) {
    return today;
  }

  return resolveMeta(before.card, before.cardLine, before.meta).changed;
}

/**
 * Meta lines of one file that belong to no card: orphans (the card is not in
 * this file), wrong-id (the card exists but the line is not directly under its
 * receipt), duplicates, and lines that do not parse. `cards` carry `line` (1-based).
 */
export function metaLineIssues(path, lines, cards) {
  const claimed = new Set();
  const duplicate = new Set();
  const ids = new Set(cards.map((card) => card.id));

  for (const card of cards) {
    const block = readCardBlock(lines, card.line - 1, card.id);

    for (let offset = 2; offset < block.length; offset++) {
      if (offset === 2) {
        claimed.add(card.line - 1 + offset);
      } else {
        duplicate.add(card.line - 1 + offset);
      }
    }
  }

  const issues = [];

  lines.forEach((raw, index) => {
    const trimmed = raw.trim();

    if (!isMetaShaped(trimmed) || (claimed.has(index) && !parseMetaLine(trimmed).invalid)) {
      return;
    }

    issues.push({
      id: parseMetaLine(trimmed).id ?? null,
      path,
      line: index + 1,
      issue: classify(trimmed, index, ids, duplicate),
    });
  });

  return issues;
}

function classify(trimmed, index, ids, duplicate) {
  const parsed = parseMetaLine(trimmed);

  if (parsed.invalid) {
    return 'invalid';
  }

  if (duplicate.has(index)) {
    return 'duplicate';
  }

  return ids.has(parsed.id) ? 'wrong-id' : 'orphan';
}
