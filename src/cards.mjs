import { createHash } from 'node:crypto';

export const MEMORY_KINDS = ['decision', 'fact', 'lesson', 'trait'];
export const MEMORY_SCOPES = ['global', 'profile', 'project', 'file'];

export const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
export const PROFILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const RECEIPT_PATTERN = /^<!-- memory-receipt:[a-f0-9]{64} [a-zA-Z0-9._-]+ -->$/;
export const LEGACY_APPROVAL_PATTERN =
  /^<!-- memory-approval:[a-zA-Z0-9_.-]{1,100}:[a-f0-9]{64} [a-zA-Z0-9][a-zA-Z0-9._-]{0,79} -->$/;

export class SamskaraError extends Error {
  constructor(message, code = 'validation') {
    super(message);
    this.name = 'SamskaraError';
    this.code = code;
  }
}

export function fail(reason, code = 'validation') {
  throw new SamskaraError(`samsk: ${reason}`, code);
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

export function normalizedText(value) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function normalizeProfileSlug(raw) {
  if (typeof raw !== 'string') {
    fail('profile must be a string');
  }

  const slug = raw
    .trim()
    .replace(/\.md$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!PROFILE_PATTERN.test(slug) || slug === '.' || slug === '..') {
    fail(`invalid profile slug: ${raw}`);
  }

  return slug;
}

export function field(value, max = 600) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) {
    fail(`expected one visible line, at most ${max} characters, without |`);
  }

  return value.trim();
}

export function normalizeTargetPath(value) {
  const cleaned = field(value, 512).replaceAll('\\', '/');

  if (cleaned.startsWith('/') || cleaned.split('/').some((part) => part === '..' || part === '' || part === '.')) {
    fail('file target must be a normalized project-relative path');
  }

  return cleaned;
}

export function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

export function generateCardId(kind, scope, target, rule) {
  const basis = `${kind}|${scope}|${target ?? ''}|${normalizedText(rule)}`;
  return `m-${sha256(basis).slice(0, 16)}`;
}

export function cardReceipt(card) {
  const digest = sha256(formatCardLine(card));
  return `<!-- memory-receipt:${digest} ${card.id} -->`;
}

export function validateCard(card) {
  if (!ID_PATTERN.test(card.id)) {
    fail(`invalid card id: ${card.id}`);
  }

  if (!MEMORY_KINDS.includes(card.kind)) {
    fail(`invalid kind: ${card.kind} (expected ${MEMORY_KINDS.join(', ')})`);
  }

  if (!MEMORY_SCOPES.includes(card.scope)) {
    fail(`invalid scope: ${card.scope} (expected ${MEMORY_SCOPES.join(', ')})`);
  }

  if (!/^(active|archived|retracted|superseded:[a-zA-Z0-9][a-zA-Z0-9._-]{0,79})$/.test(card.status)) {
    fail(`invalid status: ${card.status}`);
  }

  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(card.date) ||
    !Number.isFinite(Date.parse(card.date)) ||
    new Date(card.date).toISOString().slice(0, 10) !== card.date
  ) {
    fail(`invalid date: ${card.date}`);
  }

  if (card.always !== undefined && typeof card.always !== 'boolean') {
    fail('always must be boolean');
  }

  if (card.shareable !== undefined && typeof card.shareable !== 'boolean') {
    fail('shareable must be boolean');
  }

  if (card.shareable === true && card.scope !== 'profile') {
    fail('shareable is only supported on profile cards');
  }

  card.rule = field(card.rule);

  if (card.source !== undefined) {
    card.source = field(card.source, 1024);
  }

  if (card.scope === 'file') {
    if (!card.target) {
      fail('file scope requires target');
    }

    card.target = normalizeTargetPath(card.target);
  } else if (card.scope === 'profile') {
    if (!card.target) {
      fail('profile scope requires profile slug');
    }

    card.target = normalizeProfileSlug(card.target);
  } else if (card.target !== undefined) {
    fail(`scope ${card.scope} does not accept a target`);
  }

  const links = card.links ?? [];

  if (links.length > 12 || links.some((id) => !ID_PATTERN.test(id))) {
    fail('expected at most 12 valid link IDs');
  }

  card.links = [...new Set(links)];

  return card;
}

export function formatCardLine(card) {
  const loc = card.target ? `${card.scope}:${card.target}` : card.scope;
  const parts = [`- ${card.id}`, card.kind, loc, card.status, card.date, card.rule];

  if (card.source) {
    parts.push(`src:${card.source}`);
  }

  if (card.links && card.links.length) {
    parts.push(card.links.map((id) => `[[${id}]]`).join(' '));
  }

  if (card.always) {
    parts.push('always');
  }

  if (card.shareable) {
    parts.push('shareable');
  }

  return parts.join(' | ');
}

export function parseCardLine(line) {
  if (!line.startsWith('- ')) {
    fail('invalid card line');
  }

  const parts = line
    .slice(2)
    .split('|')
    .map((part) => part.trim());

  if (parts.length < 6 || parts.length > 10) {
    fail('invalid card field count');
  }

  const [id, kind, location, status, date, rule, ...extra] = parts;
  const colon = location.indexOf(':');
  const scope = colon < 0 ? location : location.slice(0, colon);
  const target = colon < 0 ? undefined : location.slice(colon + 1);

  const sources = extra.filter((v) => v.startsWith('src:'));

  if (sources.length > 1) {
    fail('multiple source fields');
  }

  const source = sources[0]?.slice(4);
  const always = extra.includes('always');
  const shareable = extra.includes('shareable');
  const linkText = extra
    .filter((v) => !v.startsWith('src:') && v !== 'always' && v !== 'shareable')
    .join(' ');

  if (linkText.replace(/\[\[[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\]\]/g, '').trim()) {
    fail('invalid source or links');
  }

  const links = [...linkText.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]);

  return validateCard({
    id,
    kind,
    scope,
    ...(target !== undefined ? { target } : {}),
    status: status === 'proposed' ? 'active' : status,
    date,
    rule,
    ...(source !== undefined ? { source } : {}),
    links,
    ...(always ? { always: true } : {}),
    ...(shareable ? { shareable: true } : {}),
  });
}

export function searchRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern.length || pattern.length > 500) {
    fail('search pattern must be 1–500 characters');
  }

  try {
    return new RegExp(pattern, 'iu');
  } catch (error) {
    fail(`invalid regular expression: ${error.message}`);
  }
}

export function wordSet(text) {
  return new Set(
    normalizedText(text)
      .split(' ')
      .filter((w) => w.length >= 3),
  );
}

export function tokenize(text) {
  return normalizedText(text)
    .split(' ')
    .filter((w) => w.length >= 2);
}

export function ageDays(isoDate, nowMs = Date.now()) {
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);

  if (!Number.isFinite(parsed)) {
    return 0;
  }

  return Math.max(0, Math.floor((nowMs - parsed) / 86_400_000));
}

export function jaccard(a, b) {
  if (!a.size || !b.size) {
    return 0;
  }

  let inter = 0;

  for (const w of a) {
    if (b.has(w)) {
      inter++;
    }
  }

  return inter / (a.size + b.size - inter);
}
