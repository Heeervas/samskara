/**
 * Append-only change history kept next to the cards (history.jsonl).
 *
 * A write made through this code appends an `intent` record (text before and
 * after) before the card file is replaced, and a `done` record after. An
 * intent with its `done` is a recorded write; one without is uncertain.
 * `baseline` and `observed` records are snapshots of what was found on disk:
 * they say that something changed outside this code, not who changed it.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

export const HISTORY_FILE = 'history.jsonl';
export const HISTORY_WARN_BYTES = 2 * 1024 * 1024;
export const HISTORY_MAX_BYTES = 64 * 1024 * 1024;

export function historyPath(dir) {
  return join(dir, HISTORY_FILE);
}

export function snapshotKey(file, id) {
  return `${file}\t${id}`;
}

function parseRecord(line) {
  try {
    const record = JSON.parse(line);

    return record && typeof record === 'object' && Number.isSafeInteger(record.seq) ? record : null;
  } catch {
    return null;
  }
}

/** Opens the history file itself, never a symlink to somewhere else, and only a regular file. */
async function openHistoryFile(dir, flags) {
  const handle = await open(historyPath(dir), flags | constants.O_NOFOLLOW, 0o600);
  const st = await handle.stat().catch(async (error) => {
    await handle.close();
    throw error;
  });

  if (!st.isFile() || st.size > HISTORY_MAX_BYTES) {
    await handle.close();
    throw new Error(`history must be a regular file of at most ${HISTORY_MAX_BYTES} bytes: ${historyPath(dir)}`);
  }

  return handle;
}

async function readHistoryText(dir) {
  let handle;

  try {
    handle = await openHistoryFile(dir, constants.O_RDONLY);

    return await handle.readFile('utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }

    throw error;
  } finally {
    await handle?.close();
  }
}

export async function readHistory(dir) {
  const text = await readHistoryText(dir);

  if (text === null) {
    return { exists: false, records: [], corrupt: 0, maxSeq: 0, bytes: 0 };
  }

  const records = [];
  let corrupt = 0;

  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue;
    }

    const record = parseRecord(line);

    if (record) {
      records.push(record);
    } else {
      corrupt++;
    }
  }

  records.sort((a, b) => a.seq - b.seq);

  return {
    exists: true,
    records,
    corrupt,
    maxSeq: records.length ? records[records.length - 1].seq : 0,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

/** True when the file is not empty and its last byte is not a newline (an interrupted append). */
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
 * Appends records and flushes them to disk before returning. After an
 * interrupted append the file ends mid-line; the new records then start on a
 * fresh line, so the torn line stays one corrupt line and nothing is glued to it.
 */
export async function appendHistory(dir, records) {
  if (!records.length) {
    return;
  }

  const handle = await openHistoryFile(dir, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT);

  try {
    const lead = (await endsMidLine(handle)) ? '\n' : '';
    await handle.appendFile(lead + records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Intents with their state ('recorded' or 'uncertain'), plus snapshot records. */
export function describeRecords(records) {
  const acknowledged = new Set(records.filter((r) => r.kind === 'done').map((r) => r.of));

  return records
    .filter((r) => r.kind !== 'done')
    .map((r) => (r.kind === 'intent' ? { ...r, state: acknowledged.has(r.seq) ? 'recorded' : 'uncertain' } : r));
}

/** Last snapshot known for each card: Map(key -> record), uncertain intents ignored. */
export function lastKnownSnapshots(records) {
  const known = new Map();

  for (const record of describeRecords(records)) {
    if (record.kind === 'intent' && record.state !== 'recorded') {
      continue;
    }

    known.set(snapshotKey(record.file, record.id), record);
  }

  return known;
}

function snapshotRecord(kind, card, before) {
  return {
    kind,
    id: card.id,
    scope: card.scope,
    ...(card.target !== undefined ? { target: card.target } : {}),
    file: card.file,
    actor: { author: 'unknown' },
    ...(kind === 'observed' ? { before } : {}),
    after: card.snapshot ?? null,
  };
}

/**
 * Records needed so that history matches what is on disk now. `current` is a
 * Map(key -> { id, scope, target, file, snapshot }). Pure: no seq, no ts.
 *
 * An unacknowledged intent whose result is exactly what is on disk gets a late
 * `done` record (the write was applied; only its acknowledgement was lost), so
 * the change keeps its author instead of turning into an anonymous observation.
 */
export function planSync(records, current) {
  if (!records.length) {
    return [...current.values()].map((card) => snapshotRecord('baseline', card));
  }

  const known = lastKnownSnapshots(records);
  const unconfirmed = latestUncertainIntents(records);
  const planned = [];

  const reconcile = (key, card, lastText) => {
    const onDisk = card.snapshot ?? null;

    if (lastText === onDisk) {
      return;
    }

    const intent = unconfirmed.get(key);

    // Only a text found on disk confirms an intent: a missing card never proves who removed it.
    if (intent && onDisk !== null && (intent.after ?? null) === onDisk) {
      planned.push({ kind: 'done', of: intent.seq, late: true });
    } else {
      planned.push(snapshotRecord('observed', card, lastText));
    }
  };

  for (const [key, card] of current) {
    const last = known.get(key);
    reconcile(key, card, last ? (last.after ?? null) : null);
  }

  for (const [key, last] of known) {
    if (!current.has(key)) {
      reconcile(key, { id: last.id, scope: last.scope, target: last.target, file: last.file }, last.after ?? null);
    }
  }

  return planned;
}

/** Latest unacknowledged intent per card, unless a confirmed record came after it. */
function latestUncertainIntents(records) {
  const latest = new Map();

  for (const record of describeRecords(records)) {
    const key = snapshotKey(record.file, record.id);

    if (record.kind === 'intent' && record.state === 'uncertain') {
      latest.set(key, record);
    } else {
      latest.delete(key);
    }
  }

  return latest;
}

export function stampRecords(records, firstSeq, now = new Date()) {
  const ts = now.toISOString();

  return records.map((record, index) => ({ seq: firstSeq + index, ts, ...record }));
}
