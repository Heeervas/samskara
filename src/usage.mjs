/**
 * Local, best-effort read telemetry kept beside a store's cards (`usage.jsonl`).
 *
 * Records only card IDs and timestamps (never card text, titles or queries),
 * never touches tracked Markdown files, never acquires the store write lock,
 * and fails silently on read-only mounts or unverified Git ignore states.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { ID_PATTERN } from './cards.mjs';

export const USAGE_FILE = 'usage.jsonl';
export const USAGE_MAX_BYTES = 8 * 1024 * 1024;
export const GRADUATION_MIN_OPENS = 5;
export const GRADUATION_COOLDOWN_MS = 5 * 86_400_000;

const USAGE_READ_SLOP_BYTES = 64 * 1024;

export function usagePath(dir) {
  return join(dir, USAGE_FILE);
}

function parseUsageLine(line) {
  try {
    const record = JSON.parse(line);

    if (
      !record ||
      typeof record !== 'object' ||
      (record.t !== 'o' && record.t !== 'h') ||
      typeof record.id !== 'string' ||
      !ID_PATTERN.test(record.id) ||
      !Number.isSafeInteger(record.ts) ||
      record.ts < 0
    ) {
      return null;
    }

    return record;
  } catch {
    return null;
  }
}

async function openUsageFile(dir, flags, maxBytes = USAGE_MAX_BYTES) {
  const handle = await open(usagePath(dir), flags | constants.O_NOFOLLOW, 0o600);
  const st = await handle.stat().catch(async (error) => {
    await handle.close();
    throw error;
  });

  if (!st.isFile() || st.size > maxBytes) {
    await handle.close();
    throw new Error(`usage file must be a regular file of at most ${maxBytes} bytes`);
  }

  return handle;
}

async function endsMidLine(handle) {
  const { size } = await handle.stat();

  if (size === 0) {
    return false;
  }

  const last = Buffer.alloc(1);
  await handle.read(last, 0, 1, size - 1);

  return last[0] !== 0x0a;
}

/**
 * Read aggregated open counts and last-hint timestamps from `usage.jsonl`.
 * Returns an empty summary when missing, unreadable, symlinked or far past cap.
 */
export async function readUsage(dir) {
  let handle;

  try {
    handle = await openUsageFile(dir, constants.O_RDONLY, USAGE_MAX_BYTES + USAGE_READ_SLOP_BYTES);
    const text = await handle.readFile('utf8');
    const byId = new Map();
    let corrupt = 0;

    for (const line of text.split('\n')) {
      if (!line.trim()) {
        continue;
      }

      const record = parseUsageLine(line);

      if (!record) {
        corrupt++;
        continue;
      }

      const entry = byId.get(record.id) ?? { opens: 0, lastOpenedAt: null, lastHintAt: null };

      if (record.t === 'o') {
        entry.opens++;
        entry.lastOpenedAt = entry.lastOpenedAt === null ? record.ts : Math.max(entry.lastOpenedAt, record.ts);
      } else {
        entry.lastHintAt = entry.lastHintAt === null ? record.ts : Math.max(entry.lastHintAt, record.ts);
      }

      byId.set(record.id, entry);
    }

    return { exists: true, byId, corrupt, bytes: Buffer.byteLength(text, 'utf8') };
  } catch {
    return { exists: false, byId: new Map(), corrupt: 0, bytes: 0 };
  } finally {
    await handle?.close();
  }
}

/**
 * Append compact JSONL records in a single write (no write lock, O_NOFOLLOW).
 * Returns true if persisted, false on any error (read-only mount, symlink, cap).
 */
export async function appendUsage(dir, records) {
  if (!records.length) {
    return true;
  }

  let handle;

  try {
    handle = await openUsageFile(dir, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND);
    const prefix = (await endsMidLine(handle)) ? '\n' : '';
    const payload = `${prefix}${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
    const bytes = Buffer.byteLength(payload, 'utf8');
    const st = await handle.stat();

    if (st.size + bytes > USAGE_MAX_BYTES) {
      return false;
    }

    await handle.writeFile(payload, 'utf8');

    return true;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/** Scope-aware 1-line graduation hint for heavily opened active lesson cards, or undefined. */
export function graduationHintFor(card, opens) {
  if (card.kind !== 'lesson' || card.status !== 'active' || opens < GRADUATION_MIN_OPENS) {
    return undefined;
  }

  if (card.scope === 'global') {
    return (
      `Opened ${opens} times. Recommend asking the user whether to graduate this global lesson into a shared skill` +
      ' (do not auto-promote global cards).'
    );
  }

  if (card.scope === 'profile') {
    return (
      `Opened ${opens} times. Candidate to graduate into this bot's own .agents/skills/ folder` +
      ' (only compact this card after confirming the bot loads that skill).'
    );
  }

  return (
    `Opened ${opens} times. Candidate to graduate into the project's .agents/skills/ folder` +
    ' (only compact this card after confirming project readers load that skill).'
  );
}

/** Whether a lesson card is eligible to emit a graduation hint right now. */
export function shouldEmitGraduationHint(card, opens, lastHintAt, nowMs) {
  if (card.kind !== 'lesson' || card.status !== 'active' || opens < GRADUATION_MIN_OPENS) {
    return false;
  }

  return lastHintAt === null || nowMs - lastHintAt >= GRADUATION_COOLDOWN_MS;
}
