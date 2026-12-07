import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { cardReceipt, formatCardLine } from '../src/cards.mjs';
import { shortIds } from '../src/index-view.mjs';
import { forHash } from '../src/meta.mjs';
import {
  addCard,
  applyTitles,
  compactMemory,
  contextIndex,
  contextMemory,
  deleteCard,
  getCard,
  getCards,
  healthMemory,
  missingTitles,
  restoreCard,
  searchMemory,
  setTitle,
  updateCard,
} from '../src/store.mjs';
import { handleRpcMessage } from '../src/mcp.mjs';

const execFileAsync = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/samsk', import.meta.url));

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'samsk-titles-')));
  const globalDir = join(root, 'global-mem');
  const agentsDir = join(root, 'agents');
  const projectDir = join(root, 'proj');
  await mkdir(join(projectDir, '.git'), { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(globalDir, { recursive: true });
  await writeFile(join(agentsDir, 'work.md'), '# work\n');

  return {
    root,
    globalDir,
    projectDir,
    opts: { globalDir, agentsDir, project: projectDir },
    env: { PATH: process.env.PATH, HOME: root, SAMSK_GLOBAL_DIR: globalDir, SAMSK_AGENTS_DIR: agentsDir },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

const lesson = (rule, extra = {}) => ({ kind: 'lesson', scope: 'global', rule, ...extra });
const metaLines = (text) => text.split('\n').filter((line) => line.startsWith('<!-- memory-meta:'));

/** A card block written the way the pre-P3 build writes it: card line and receipt, no meta. */
function oldFormatBlock(card) {
  return `${formatCardLine(card)}\n${cardReceipt(card)}\n`;
}

test('add stores one meta line after the receipt; card and receipt lines are unchanged; titles are checked and required when rule cannot auto-title', async () => {
  const f = await fixture();

  try {
    const titled = await addCard(lesson('Ask before pushing to any remote.', { title: 'Push needs a yes' }), f.opts);
    const fromRule = await addCard(lesson('Short rule.'), f.opts);
    const longTitled = await addCard(lesson(`${'long '.repeat(20)}rule`, { title: 'Long rule title' }), f.opts);
    const untitled = await addCard(lesson(`${'long '.repeat(20)}allowed`, { allowUntitled: true }), f.opts);
    const text = await readFile(join(f.globalDir, 'lessons.md'), 'utf8');
    const lines = text.trimEnd().split('\n');

    for (const [index, res] of [titled, fromRule, longTitled, untitled].entries()) {
      const at = 2 + index * 3;
      assert.equal(lines[at], formatCardLine(res.card));
      assert.equal(lines[at + 1], cardReceipt(res.card));
      assert.match(lines[at + 2], new RegExp(`^<!-- memory-meta:${res.card.id} \\{.*\\} -->$`));
    }

    assert.equal((await getCard(titled.card.id, f.opts)).title, 'Push needs a yes');
    assert.equal((await getCard(fromRule.card.id, f.opts)).title, 'Short rule.');
    assert.equal((await getCard(longTitled.card.id, f.opts)).title, 'Long rule title');
    assert.equal((await getCard(untitled.card.id, f.opts)).title, null);
    assert.match(untitled.warnings[0], /has no title/);
    assert.equal(titled.warnings, undefined);
    assert.equal(longTitled.warnings, undefined);
    assert.equal((await contextMemory(f.opts)).malformed, 0);

    await assert.rejects(addCard(lesson(`${'long '.repeat(20)}untitled`), f.opts), {
      code: 'validation',
      message: /a title is required.*pass --title/,
    });
    await assert.rejects(addCard(lesson('Short rule with --> inside.'), f.opts), {
      code: 'validation',
      message: /a title is required.*pass --title/,
    });

    for (const bad of ['has --> inside', 'pipe | inside', 'x'.repeat(81), 'tab\there']) {
      await assert.rejects(addCard(lesson(`Rule for ${bad.length}.`, { title: bad }), f.opts), /title/);
    }

    const wide = 'é'.repeat(80);
    const added = await addCard(lesson('Wide title card.', { title: wide }), f.opts);
    assert.equal((await getCard(added.card.id, f.opts)).title, wide);
  } finally {
    await f.cleanup();
  }
});

test('an old-format store and a mixed store read the same in full mode and fall back to the rule in the index', async () => {
  const f = await fixture();

  try {
    const oldCard = { id: 'm-00000000000000a1', kind: 'lesson', scope: 'global', status: 'active', date: '2026-01-02', rule: `Old ${'card '.repeat(30)}text`, links: [] };
    await writeFile(join(f.globalDir, 'lessons.md'), `# lessons\n\n${oldFormatBlock(oldCard)}`);
    const before = await contextMemory({ ...f.opts, budget: 2000 });

    const added = await addCard(lesson('New card with a title.', { title: 'New one' }), f.opts);
    const after = await contextMemory({ ...f.opts, budget: 2000 });
    assert.equal(after.malformed, 0);
    assert.deepEqual(after.cards.find((c) => c.id === oldCard.id), before.cards[0]);

    const index = await contextIndex(f.opts);
    assert.match(index.text, /- m-00000000 Old card card .*…\n/);
    assert.match(index.text, /- m-[0-9a-f]{8} New one\n/);
    assert.deepEqual(await missingTitles(f.opts), [
      { id: oldCard.id, kind: 'lesson', scope: 'global', rule: oldCard.rule, for: (await missingTitles(f.opts))[0].for },
    ]);

    const old = await getCard(oldCard.id, f.opts);
    assert.equal(old.title, null);
    assert.equal(old.created, null);
    assert.equal(old.changed, null);
    assert.equal((await healthMemory(f.opts)).meta.missingTitles, 1);
    assert.equal((await getCard(added.card.id, f.opts)).created, added.card.date);
  } finally {
    await f.cleanup();
  }
});

test('update, title, delete, restore and compact carry the meta line with the card', async () => {
  const f = await fixture();

  try {
    const added = await addCard(lesson('Keep tests small.', { title: 'Small tests' }), f.opts);
    const id = added.card.id;
    const file = join(f.globalDir, 'lessons.md');

    await updateCard(id, { always: true }, f.opts);
    assert.equal((await getCard(id, f.opts)).title, 'Small tests');

    await updateCard(id, { rule: `Keep tests small and ${'focused '.repeat(12)}.` }, f.opts);
    assert.equal((await getCard(id, f.opts)).titleStale, true);

    await setTitle(id, 'Small, focused tests', f.opts);
    assert.equal(metaLines(await readFile(file, 'utf8')).length, 1);
    assert.equal((await getCard(id, f.opts)).title, 'Small, focused tests');

    await deleteCard(id, { ...f.opts, scope: 'global' });
    assert.equal(metaLines(await readFile(file, 'utf8')).length, 0);

    await restoreCard(id, f.opts);
    assert.equal((await getCard(id, f.opts)).title, 'Small, focused tests');
    assert.equal(metaLines(await readFile(file, 'utf8')).length, 1);

    await updateCard(id, { status: 'archived' }, f.opts);
    await compactMemory({ ...f.opts, olderThanDays: 0, nowMs: Date.now() + 2 * 86_400_000 });
    assert.equal(metaLines(await readFile(file, 'utf8')).length, 0);
    assert.equal(metaLines(await readFile(join(f.globalDir, 'archive.md'), 'utf8')).length, 1);
    await compactMemory({ ...f.opts, undo: true });
    assert.equal((await getCard(id, f.opts)).title, 'Small, focused tests');
    assert.deepEqual((await healthMemory(f.opts)).meta.issues, []);
  } finally {
    await f.cleanup();
  }
});

test('the title written by the rewrite changes with the rule; a custom title on a changed rule goes stale', async () => {
  const f = await fixture();

  try {
    const derived = await addCard(lesson('First short rule.'), f.opts);
    await updateCard(derived.card.id, { rule: 'Second short rule.' }, f.opts);
    assert.equal((await getCard(derived.card.id, f.opts)).title, 'Second short rule.');
    const lengthened = await updateCard(derived.card.id, { rule: `Second ${'long '.repeat(20)}rule.` }, f.opts);
    assert.equal((await getCard(derived.card.id, f.opts)).titleStale, undefined, 'a title that was the old rule is dropped');
    assert.match(lengthened.warnings[0], /has no title/);

    const custom = await addCard(lesson('A custom-titled rule.', { title: 'Custom' }), f.opts);
    const res = await updateCard(custom.card.id, { rule: `A ${'much longer '.repeat(10)}rule.` }, f.opts);
    const got = await getCard(custom.card.id, f.opts);
    assert.equal(got.title, null);
    assert.equal(got.titleStale, true);
    assert.match(res.warnings[0], /no longer shown/);
    assert.deepEqual((await healthMemory(f.opts)).meta.staleTitles, [custom.card.id]);
    assert.match((await contextIndex(f.opts)).text, /A much longer much longer .*…/);
  } finally {
    await f.cleanup();
  }
});

test('stray meta lines are reported by health: duplicate, orphan, wrong id, invalid; a delete takes duplicates along', async () => {
  const f = await fixture();

  try {
    const a = await addCard(lesson('Card A.'), f.opts);
    const b = await addCard(lesson('Card B.'), f.opts);
    const c = await addCard(lesson('Card C.'), f.opts);
    const file = join(f.globalDir, 'lessons.md');
    const lines = (await readFile(file, 'utf8')).split('\n');
    lines[10] = `<!-- memory-meta:${c.card.id} {broken -->`;
    const metaA = lines[4];
    const metaB = lines[7];
    const orphan = '<!-- memory-meta:m-0000000000000fff {"title":"Gone"} -->';
    // Duplicate of A's meta right after it; B's meta under A; an orphan; a broken line.
    lines.splice(5, 0, metaA, metaB, orphan, '<!-- memory-meta:m-x {not json} -->');
    await writeFile(file, lines.join('\n'));

    const issues = (await healthMemory(f.opts)).meta.issues.map((i) => [i.id, i.issue]);
    assert.deepEqual(issues, [
      [a.card.id, 'duplicate'],
      [b.card.id, 'wrong-id'],
      ['m-0000000000000fff', 'orphan'],
      ['m-x', 'invalid'],
      [c.card.id, 'invalid'],
    ]);
    assert.equal((await contextMemory(f.opts)).malformed, 0);

    await deleteCard(a.card.id, { ...f.opts, scope: 'global' });
    const left = metaLines(await readFile(file, 'utf8'));
    assert.ok(!left.includes(metaA));
    assert.equal((await getCard(b.card.id, f.opts)).title, 'Card B.');
  } finally {
    await f.cleanup();
  }
});

test('title --from-file applies matching items and rejects the ones whose card changed after export', async () => {
  const f = await fixture();

  try {
    const one = await addCard(lesson(`One ${'word '.repeat(20)}`.trim(), { allowUntitled: true }), f.opts);
    const two = await addCard(lesson(`Two ${'word '.repeat(20)}`.trim(), { allowUntitled: true }), f.opts);
    const exported = await missingTitles(f.opts);
    assert.deepEqual(exported.map((c) => c.id).sort(), [one.card.id, two.card.id].sort());

    await updateCard(two.card.id, { rule: `Two changed ${'word '.repeat(20)}`.trim() }, f.opts);
    const items = exported.map((c) => ({ id: c.id, title: `Title of ${c.id}`, for: c.for }));
    const itemsPath = join(f.root, 'titles.json');
    await writeFile(itemsPath, JSON.stringify(items));

    const { stdout } = await execFileAsync(process.execPath, [BIN, 'title', '--from-file', itemsPath, '--project', f.projectDir, '--json'], {
      cwd: f.projectDir,
      env: f.env,
    });
    const res = JSON.parse(stdout);
    assert.deepEqual(res.applied.map((a) => a.id), [one.card.id]);
    assert.deepEqual(res.rejected.map((r) => r.id), [two.card.id]);
    assert.match(res.rejected[0].reason, /^stale/);
    assert.equal((await getCard(one.card.id, f.opts)).title, `Title of ${one.card.id}`);
    assert.equal((await getCard(two.card.id, f.opts)).title, null);

    const missingFor = await applyTitles([{ id: two.card.id, title: 'x' }], { ...f.opts, checkFor: true });
    assert.match(missingFor.rejected[0].reason, /missing "for"/);
  } finally {
    await f.cleanup();
  }
});

test('short ids: 8 hex by default, longer when another visible id shares the prefix; ambiguous prefixes are refused', async () => {
  const shown = shortIds(['m-0123456789abcdef', 'm-0123456780000000', 'm-fedcba9876543210', 'custom-id']);
  assert.equal(shown.get('m-fedcba9876543210'), 'm-fedcba98');
  assert.equal(shown.get('m-0123456789abcdef'), 'm-0123456789');
  assert.equal(shown.get('m-0123456780000000'), 'm-0123456780');
  assert.equal(shown.get('custom-id'), 'custom-id');

  const f = await fixture();

  try {
    for (const id of ['m-aaaaaaaa11111111', 'm-aaaaaaaa22222222', 'm-bbbbbbbb11111111']) {
      await addCard(lesson(`Card ${id}.`, { id }), f.opts);
    }

    await addCard({ kind: 'lesson', scope: 'profile', profile: 'work', rule: 'Hidden.', id: 'm-cccccccc11111111' }, f.opts);
    const index = await contextIndex(f.opts);
    assert.match(index.text, /- m-aaaaaaaa1 Card/);
    assert.match(index.text, /- m-bbbbbbbb Card/);
    assert.equal((await getCard('m-bbbbbbbb', f.opts)).id, 'm-bbbbbbbb11111111');
    await assert.rejects(getCard('m-aaaaaaaa', f.opts), { code: 'ambiguous' });
    await assert.rejects(getCard('m-cccccccc', f.opts), { code: 'not_found' });
    assert.deepEqual(
      (await getCards(['m-aaaaaaaa1', 'm-bbbbbbbb'], f.opts)).map((c) => c.id),
      ['m-aaaaaaaa11111111', 'm-bbbbbbbb11111111'],
    );
  } finally {
    await f.cleanup();
  }
});

test('the index lists pinned cards first, cuts oldest non-pinned cards first, and warns with counts', async () => {
  const f = await fixture();

  try {
    await addCard(lesson('Pinned old.', { always: true, date: '2025-01-01' }), f.opts);

    for (let day = 10; day < 40; day++) {
      await addCard(lesson(`Card from day ${day} ${'pad '.repeat(10)}`.trim(), { date: `2026-01-${String(day - 9).padStart(2, '0')}` }), f.opts);
    }

    const full = await contextIndex({ ...f.opts, budget: 8000 });
    assert.equal(full.omitted, 0);
    assert.match(full.text.split('\n')[4], /^\* m-[0-9a-f]{8} Pinned old\.$/);
    assert.match(full.text.split('\n')[5], /day 39/);

    const cut = await contextIndex({ ...f.opts, budget: 300 });
    assert.ok(cut.tokens <= 300);
    assert.ok(cut.omitted > 0);
    assert.match(cut.text, /Pinned old\./);
    assert.match(cut.text, /day 39/);
    assert.doesNotMatch(cut.text, /day 10 /);
    assert.match(cut.warning, new RegExp(`^WARNING: ${cut.omitted}/31 active cards omitted .*\\(global: ${cut.omitted}\\)`));
  } finally {
    await f.cleanup();
  }
});

test('context --index --json for 300 cards with 80-character multi-byte titles and long file targets stays under 128 KiB', async () => {
  const f = await fixture();

  try {
    const lines = ['# lessons', ''];

    for (let n = 0; n < 300; n++) {
      const card = {
        id: `m-${n.toString(16).padStart(16, '0')}`,
        kind: 'lesson',
        scope: 'file',
        target: `src/${'deep/'.repeat(90)}file-${n}.ts`,
        status: 'active',
        date: '2026-12-06',
        rule: `Rule ${n} ${'text '.repeat(100)}`.trim(),
        links: [],
      };
      lines.push(formatCardLine(card), cardReceipt(card));
      lines.push(`<!-- memory-meta:${card.id} ${JSON.stringify({ title: '漢'.repeat(80), for: forHash(card) })} -->`);
    }

    await mkdir(join(f.projectDir, '.agents', 'memory'), { recursive: true });
    await writeFile(join(f.projectDir, '.agents', 'memory', 'lessons.md'), `${lines.join('\n')}\n`);

    const { stdout } = await execFileAsync(
      process.execPath,
      [BIN, 'context', '--index', '--json', '--budget', '32000', '--project', f.projectDir],
      { cwd: f.projectDir, env: f.env, maxBuffer: 8 * 1024 * 1024 },
    );
    const payload = JSON.parse(stdout);
    assert.equal(payload.included, 300);
    assert.equal(payload.cards[0].title, '漢'.repeat(80));
    assert.ok(Buffer.byteLength(stdout) < 128 * 1024, `payload is ${Buffer.byteLength(stdout)} bytes`);
  } finally {
    await f.cleanup();
  }
});

test('shareable-only mode: no private rule, title or neighbour leaks through context, index, get, search, health or title --missing', async () => {
  const f = await fixture();

  try {
    const work = { ...f.opts, profile: 'work' };
    const add = (rule, extra) => addCard({ kind: 'lesson', scope: 'profile', profile: 'work', rule, ...extra }, work);
    const neighbour = await add('Private neighbour SENT_NEIGHBOUR_PRIV.', { title: 'SENT_NEIGHBOUR_TITLE' });
    const published = await add('Draft SENT_P2S_V1_PRIV text.', { title: 'SENT_P2S_TITLE_PRIV' });
    const unpublished = await add('Public SENT_S2P_V1_OK text.', { shareable: true });
    const linked = await add('Shared card SENT_LINKED_OK.', { shareable: true, links: [neighbour.card.id] });
    const visibilityOnly = await add(`Same text SENT_VIS_OK ${'words '.repeat(20)}`.trim(), { title: 'SENT_VIS_TITLE_PRIV' });
    await updateCard(visibilityOnly.card.id, { shareable: true }, work);

    await updateCard(published.card.id, { rule: `Published SENT_P2S_V2_OK ${'words '.repeat(20)}`.trim(), shareable: true }, work);
    await updateCard(unpublished.card.id, { rule: 'Now private SENT_S2P_V2_PRIV.', shareable: false }, work);
    await updateCard(published.card.id, { always: true }, work);

    const shareable = { ...work, onlyShareableProfile: true };
    const outputs = {
      context: await contextMemory(shareable),
      index: await contextIndex(shareable),
      get: await getCards([linked.card.id, published.card.id], shareable),
      search: await searchMemory('sent', { ...shareable, all: true }),
      regexSearch: await searchMemory('.', { ...shareable, regex: true, all: true }),
      health: await healthMemory(shareable),
      missing: await missingTitles({ ...shareable, all: true }),
    };

    const { stdout: cliGet } = await execFileAsync(
      process.execPath,
      [BIN, 'get', linked.card.id, '--profile', 'work', '--only-shareable-profile'],
      { cwd: f.projectDir, env: f.env },
    );
    const { stdout: cliSearch } = await execFileAsync(
      process.execPath,
      [BIN, 'search', 'sent', '--all', '--profile', 'work', '--only-shareable-profile', '--json'],
      { cwd: f.projectDir, env: f.env },
    );
    outputs.cli = cliGet + cliSearch;

    await assert.rejects(
      execFileAsync(process.execPath, [BIN, 'history', '--profile', 'work', '--only-shareable-profile'], { cwd: f.projectDir, env: f.env }),
      { code: 1, stderr: /not available in shareable-only mode/ },
    );

    for (const [name, value] of Object.entries(outputs)) {
      const text = JSON.stringify(value);
      assert.ok(!text.includes(neighbour.card.id) && !text.includes(unpublished.card.id), `${name} names a private card`);
      assert.doesNotMatch(text, /SENT_[A-Z0-9_]*PRIV/, `${name} leaks a private sentinel`);
      assert.doesNotMatch(text, /SENT_NEIGHBOUR_TITLE/, `${name} leaks a private title`);
    }

    assert.match(outputs.index.text, /\* m-[0-9a-f]{8} Published SENT_P2S_V2_OK/);
    assert.match(outputs.index.text, /- m-[0-9a-f]{8} Same text SENT_VIS_OK/);
    assert.match(outputs.context.text, /SENT_LINKED_OK/);
    assert.deepEqual(outputs.get[0].neighbours, []);
    await assert.rejects(getCard(neighbour.card.id, shareable), { code: 'not_found' });
  } finally {
    await f.cleanup();
  }
});

test('MCP: blank placeholders count as absent, arguments are checked, index mode, several ids, title and create_profile', async () => {
  const f = await fixture();

  try {
    const call = async (name, args) => {
      const res = await handleRpcMessage(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        { globalDir: f.globalDir, agentsDir: f.root, allowProject: false },
      );
      const text = res.result.content[0].text;

      return { error: res.result.isError === true, text, json: () => JSON.parse(text) };
    };

    const added = await call('samsk_add', {
      kind: 'lesson',
      scope: 'global',
      rule: 'MCP card one.',
      title: 'One',
      source: '',
      links: [''],
      profile: '',
      target: '',
    });
    assert.equal(added.error, false, added.text);
    assert.equal(added.json().created, true);

    const second = (await call('samsk_add', { kind: 'lesson', scope: 'global', rule: 'MCP card two.' })).json();
    const untitledLong = await call('samsk_add', { kind: 'lesson', scope: 'global', rule: `${'long '.repeat(20)}rule` });
    assert.equal(untitledLong.error, true);
    assert.match(untitledLong.text, /a title is required.*pass --title/);

    const existing = await call('samsk_add', { kind: 'lesson', scope: 'profile', profile: 'work', rule: 'Work card.' });
    assert.equal(existing.error, false);
    const typo = await call('samsk_add', { kind: 'lesson', scope: 'profile', profile: 'wrok', rule: 'Typo card.' });
    assert.equal(typo.error, true);
    assert.match(typo.text, /profile "wrok" does not exist and looks like "work"/);
    const fresh = await call('samsk_add', { kind: 'lesson', scope: 'profile', profile: 'brandnew', rule: 'x.', create_profile: true });
    assert.equal(fresh.error, false);
    assert.equal(fresh.json().warnings, undefined);

    const index = await call('samsk_context', { mode: 'index', budget: 0 });
    assert.match(index.text, /^- m-[0-9a-f]{8} One$/m);
    const defaultCtx = await call('samsk_context', {});
    assert.match(defaultCtx.text, /^Samskara memory index/m);
    assert.match(defaultCtx.text, /^- m-[0-9a-f]{8} One$/m);
    assert.doesNotMatch(defaultCtx.text, /MCP card one\./);
    assert.match((await call('samsk_context', { mode: 'full' })).text, /MCP card one\./);

    const both = (await call('samsk_get', { ids: [added.json().card.id, second.card.id.slice(0, 10)] })).json();
    assert.deepEqual(both.map((c) => c.title), ['One', 'MCP card two.']);
    assert.equal((await call('samsk_get', { id: second.card.id })).json().id, second.card.id);

    await call('samsk_update', { id: second.card.id, title: 'Two' });
    assert.equal((await call('samsk_get', { id: second.card.id })).json().title, 'Two');

    for (const [args, message] of [
      [{ query: 'x', bogus: true }, /unknown argument bogus/],
      [{ query: 'x', limit: '5' }, /limit must be an integer/],
      [{ query: 'x', scope: 'galaxy' }, /scope must be one of/],
      [{ query: '' }, /missing required argument query/],
    ]) {
      const res = await call('samsk_search', args);
      assert.equal(res.error, true);
      assert.match(res.text, message);
    }
  } finally {
    await f.cleanup();
  }
});

test('CLI context defaults to titles index in plain text, keeps full-text JSON without --index, and supports --full', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);

  await addCard(lesson('Full P6a rule body that differs from the short title.', { title: 'Short P6a title', always: true }), f.opts);
  const run = (...args) => execFileAsync(process.execPath, [BIN, 'context', '--project', f.projectDir, ...args], { cwd: f.projectDir, env: f.env });

  const plainText = (await run()).stdout;
  assert.match(plainText, /^Samskara memory index/m);
  assert.match(plainText, /^\* m-[0-9a-f]{8} Short P6a title$/m);
  assert.doesNotMatch(plainText, /Full P6a rule body/);

  const explicitFull = (await run('--full')).stdout;
  assert.match(explicitFull, /^Samskara memory \(/m);
  assert.match(explicitFull, /Full P6a rule body that differs from the short title\./);

  const legacyJson = JSON.parse((await run('--json')).stdout);
  assert.equal(legacyJson.budget, 1500);
  assert.equal(legacyJson.mode, undefined);
  assert.equal(legacyJson.cards[0].rule, 'Full P6a rule body that differs from the short title.');
  assert.match(legacyJson.text, /Full P6a rule body/);

  const explicitFullJson = JSON.parse((await run('--full', '--json')).stdout);
  assert.equal(explicitFullJson.budget, 1500);
  assert.equal(explicitFullJson.cards[0].rule, 'Full P6a rule body that differs from the short title.');

  const indexJson = JSON.parse((await run('--index', '--json')).stdout);
  assert.equal(indexJson.mode, 'index');
  assert.equal(indexJson.budget, 8000);
  assert.equal(indexJson.text, undefined);
  assert.equal(indexJson.cards[0].title, 'Short P6a title');

  await assert.rejects(run('--index', '--full'), { code: 1, stderr: /either --index or --full/ });
  await assert.rejects(run('--stale-days', '7'), { code: 1, stderr: /--stale-days applies only to --full mode/ });
  await assert.rejects(run('--index', '--stale-days', '7'), { code: 1, stderr: /--stale-days applies only to --full mode/ });
  await assert.rejects(run('--index', '--json', '--stale-days', '7'), { code: 1, stderr: /--stale-days applies only to --full mode/ });
  assert.match((await run('--full', '--stale-days', '7')).stdout, /^Samskara memory \(/m);
  assert.equal(JSON.parse((await run('--json', '--stale-days', '7')).stdout).budget, 1500);
});

test('rejected add leaves no empty project or profile store directory on disk', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);

  await assert.rejects(
    addCard({ kind: 'lesson', scope: 'project', rule: 'Document A --> B' }, f.opts),
    { code: 'validation', message: /a title is required/ },
  );
  await assert.rejects(stat(join(f.projectDir, '.agents', 'memory')), { code: 'ENOENT' });

  await assert.rejects(
    addCard({ kind: 'lesson', scope: 'profile', profile: 'brandnew', rule: `${'long '.repeat(20)}rule` }, f.opts),
    { code: 'validation', message: /a title is required/ },
  );
  await assert.rejects(stat(join(f.globalDir, 'profiles', 'brandnew')), { code: 'ENOENT' });
});
