import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  addCard,
  deleteCard,
  getCard,
  gitSetup,
  healthMemory,
  historyMemory,
  restoreCard,
  updateCard,
} from '../src/store.mjs';

const execFileAsync = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/samsk', import.meta.url));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'samsk-history-'));
  const globalDir = join(root, 'global-mem');
  const agentsDir = join(root, 'agents');
  const projectDir = join(root, 'proj');
  await mkdir(join(projectDir, '.git'), { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(globalDir, { recursive: true });

  return {
    root,
    globalDir,
    projectDir,
    opts: { globalDir, agentsDir, project: projectDir },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function historyRecords(dir) {
  const text = await readFile(join(dir, 'history.jsonl'), 'utf8');

  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const lesson = (rule, extra = {}) => ({ kind: 'lesson', scope: 'global', rule, ...extra });

test('add, update and delete each leave an intent with before/after text, the claimed author and a done record', async () => {
  const f = await fixture();

  try {
    const opts = { ...f.opts, author: 'tester', via: 'cli', profile: 'work' };
    const added = await addCard(lesson('Always ask before pushing.'), opts);
    await updateCard(added.card.id, { rule: 'Never push without asking.' }, opts);
    await deleteCard(added.card.id, { ...opts, scope: 'global' });

    const records = await historyRecords(f.globalDir);
    const intents = records.filter((r) => r.kind === 'intent');
    assert.deepEqual(
      intents.map((r) => r.action),
      ['add', 'update', 'delete'],
    );
    assert.equal(intents[0].before, null);
    assert.match(intents[0].after, /Always ask before pushing\./);
    assert.match(intents[1].before, /Always ask before pushing\./);
    assert.match(intents[1].after, /Never push without asking\./);
    assert.match(intents[2].before, /Never push without asking\./);
    assert.equal(intents[2].after, null);
    assert.deepEqual(intents[1].actor, { author: 'tester', profile: 'work', via: 'cli' });

    for (const intent of intents) {
      assert.ok(
        records.some((r) => r.kind === 'done' && r.of === intent.seq),
        `intent ${intent.seq} is acknowledged`,
      );
    }

    const listed = await historyMemory({ ...f.opts, id: added.card.id });
    assert.deepEqual(
      listed.records.map((r) => [r.action, r.state]),
      [
        ['add', 'recorded'],
        ['update', 'recorded'],
        ['delete', 'recorded'],
      ],
    );

    const anonymous = await addCard(lesson('A card with no author given.'), f.opts);
    const last = (await historyMemory({ ...f.opts, id: anonymous.card.id })).records.at(-1);
    assert.equal(last.actor.author, 'unknown');
  } finally {
    await f.cleanup();
  }
});

test('first write to an existing store records a baseline; later outside edits and deletions are observed', async () => {
  const f = await fixture();

  try {
    const first = await addCard(lesson('Card written before history existed.'), f.opts);
    const second = await addCard(lesson('Second old card.'), f.opts);
    await rm(join(f.globalDir, 'history.jsonl'));

    await addCard(lesson('First write of the new code.'), f.opts);
    let records = await historyRecords(f.globalDir);
    assert.deepEqual(
      records.filter((r) => r.kind === 'baseline').map((r) => r.id).sort(),
      [first.card.id, second.card.id].sort(),
    );
    assert.equal(records.filter((r) => r.kind === 'baseline')[0].actor.author, 'unknown');

    const path = join(f.globalDir, 'lessons.md');
    const edited = (await readFile(path, 'utf8'))
      .split('\n')
      .filter((line) => !line.includes(second.card.id))
      .join('\n')
      .replace('Card written before history existed.', 'Card rewritten by hand.');
    await writeFile(path, edited);

    const health = await healthMemory(f.opts);
    assert.deepEqual(
      health.history.outsideChanges.map((c) => [c.id, c.change]).sort(),
      [
        [first.card.id, 'changed'],
        [second.card.id, 'disappeared'],
      ].sort(),
    );

    await addCard(lesson('Any later write records what it found.'), f.opts);
    records = await historyRecords(f.globalDir);
    const observed = records.filter((r) => r.kind === 'observed');
    const changed = observed.find((r) => r.id === first.card.id);
    const gone = observed.find((r) => r.id === second.card.id);
    assert.match(changed.before, /Card written before history existed\./);
    assert.match(changed.after, /Card rewritten by hand\./);
    assert.match(gone.before, /Second old card\./);
    assert.equal(gone.after, null);
    assert.deepEqual((await healthMemory(f.opts)).history.outsideChanges, []);
  } finally {
    await f.cleanup();
  }
});

test('a write is refused, and nothing changes, when history cannot be written', async () => {
  const f = await fixture();

  try {
    await mkdir(join(f.globalDir, 'history.jsonl'));
    await assert.rejects(
      addCard(lesson('Must not be stored.'), f.opts),
      (error) => error.code === 'history_failed',
    );
    await assert.rejects(readFile(join(f.globalDir, 'lessons.md'), 'utf8'), { code: 'ENOENT' });
  } finally {
    await f.cleanup();
  }
});

test('an unreadable log.md no longer fails a completed write; the result carries a warning', async () => {
  const f = await fixture();

  try {
    await mkdir(join(f.globalDir, 'log.md'));
    const res = await addCard(lesson('Stored although the old log is broken.'), f.opts);
    assert.equal(res.created, true);
    assert.match(res.warnings.join(' '), /log\.md was not updated/);
    assert.equal((await getCard(res.card.id, f.opts)).rule, 'Stored although the old log is broken.');
  } finally {
    await f.cleanup();
  }
});

test('an intent without its done record is shown as uncertain and restore never uses it', async () => {
  const f = await fixture();

  try {
    const card = await addCard(lesson('Stable text.'), f.opts);
    const records = await historyRecords(f.globalDir);
    const line = records.find((r) => r.kind === 'intent').after;
    const crashed = {
      seq: records.at(-1).seq + 1,
      ts: new Date().toISOString(),
      kind: 'intent',
      action: 'update',
      id: card.card.id,
      scope: 'global',
      file: 'lessons.md',
      actor: { author: 'crashed-writer', via: 'cli' },
      before: line,
      after: line.replace('Stable text.', 'Text that never reached the file.'),
    };
    await writeFile(join(f.globalDir, 'history.jsonl'), `${JSON.stringify(crashed)}\n`, { flag: 'a' });

    const listed = await historyMemory({ ...f.opts, id: card.card.id });
    assert.equal(listed.records.at(-1).state, 'uncertain');

    await updateCard(card.card.id, { rule: 'Really changed text.' }, f.opts);
    await restoreCard(card.card.id, f.opts);
    assert.equal((await getCard(card.card.id, f.opts)).rule, 'Stable text.');
    const text = await readFile(join(f.globalDir, 'history.jsonl'), 'utf8');
    assert.equal(text.includes('"kind":"observed"'), false, 'an uncertain intent is not turned into an observation');
  } finally {
    await f.cleanup();
  }
});

test('a write whose acknowledgement was lost keeps its author once the result is seen on disk', async () => {
  const f = await fixture();

  try {
    const card = await addCard(lesson('First text.'), f.opts);
    await updateCard(card.card.id, { rule: 'Second text.' }, { ...f.opts, author: 'writer' });

    const path = join(f.globalDir, 'history.jsonl');
    const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
    assert.equal(JSON.parse(lines.at(-1)).kind, 'done');
    await writeFile(path, `${lines.slice(0, -1).join('\n')}\n`);

    let steps = (await historyMemory({ ...f.opts, id: card.card.id })).records;
    assert.equal(steps.at(-1).state, 'uncertain');
    assert.deepEqual((await healthMemory(f.opts)).history.outsideChanges, []);

    await addCard(lesson('Another write, which reconciles history.'), f.opts);
    steps = (await historyMemory({ ...f.opts, id: card.card.id })).records;
    assert.deepEqual(
      steps.map((r) => [r.kind, r.action, r.state]),
      [
        ['intent', 'add', 'recorded'],
        ['intent', 'update', 'recorded'],
      ],
    );
    assert.equal(steps.at(-1).actor.author, 'writer');
  } finally {
    await f.cleanup();
  }
});

test('history of one profile is not shown to another, and its cards cannot be restored from there', async () => {
  const f = await fixture();

  try {
    const coach = { ...f.opts, profile: 'coach' };
    const card = await addCard(
      { kind: 'trait', scope: 'profile', profile: 'coach', rule: 'SENTINEL-PRIVATE-COACH text.' },
      coach,
    );
    await deleteCard(card.card.id, { ...coach, scope: 'profile' });

    const other = { ...f.opts, profile: 'work' };
    assert.equal(JSON.stringify(await historyMemory({ ...other, all: true })).includes('SENTINEL-PRIVATE-COACH'), false);
    assert.equal(JSON.stringify(await healthMemory(other)).includes('SENTINEL-PRIVATE-COACH'), false);
    await assert.rejects(restoreCard(card.card.id, other), (error) => error.code === 'not_found');
    assert.equal(JSON.stringify(await historyMemory({ ...f.opts, all: true })).includes('SENTINEL-PRIVATE-COACH'), false);
  } finally {
    await f.cleanup();
  }
});

test('restore brings back the previous text, a chosen step, or a deleted card, and is itself recorded', async () => {
  const f = await fixture();

  try {
    const card = await addCard(lesson('Version one.'), f.opts);
    const id = card.card.id;
    await updateCard(id, { rule: 'Version two.' }, f.opts);
    await updateCard(id, { rule: 'Version three.' }, f.opts);

    await restoreCard(id, { ...f.opts, author: 'owner' });
    assert.equal((await getCard(id, f.opts)).rule, 'Version two.');

    const steps = (await historyMemory({ ...f.opts, id })).records;
    const addSeq = steps.find((r) => r.action === 'add').seq;
    await restoreCard(id, { ...f.opts, to: addSeq });
    assert.equal((await getCard(id, f.opts)).rule, 'Version one.');

    await deleteCard(id, { ...f.opts, scope: 'global' });
    await assert.rejects(getCard(id, f.opts), (error) => error.code === 'not_found');
    const restored = await restoreCard(id, f.opts);
    assert.equal(restored.restored, true);
    assert.equal((await getCard(id, f.opts)).rule, 'Version one.');

    const after = (await historyMemory({ ...f.opts, id })).records;
    assert.equal(after.filter((r) => r.action === 'restore').length, 3);
    assert.equal(after.find((r) => r.action === 'restore').actor.author, 'owner');
    assert.equal((await healthMemory(f.opts)).receiptIssues.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('a restored profile card comes back private even if the snapshot was shareable', async () => {
  const f = await fixture();

  try {
    const opts = { ...f.opts, profile: 'coach' };
    const card = await addCard(
      { kind: 'trait', scope: 'profile', profile: 'coach', rule: 'Shared while it lasted.', shareable: true },
      opts,
    );
    await deleteCard(card.card.id, { ...opts, scope: 'profile' });
    await restoreCard(card.card.id, opts);
    const back = await getCard(card.card.id, opts);
    assert.equal(back.rule, 'Shared while it lasted.');
    assert.notEqual(back.shareable, true);
  } finally {
    await f.cleanup();
  }
});

test('history and restore are refused in shareable-only mode', async () => {
  const f = await fixture();

  try {
    const opts = { ...f.opts, profile: 'coach', onlyShareableProfile: true };
    await assert.rejects(historyMemory(opts), (error) => error.code === 'scope_denied');
    await assert.rejects(restoreCard('m-0000000000000000', opts), (error) => error.code === 'scope_denied');
  } finally {
    await f.cleanup();
  }
});

test('health reports a hand-edited card whose receipt no longer matches, and files with conflict markers', async () => {
  const f = await fixture();

  try {
    const card = await addCard(lesson('Always ask first.'), f.opts);
    const path = join(f.globalDir, 'lessons.md');
    await writeFile(path, (await readFile(path, 'utf8')).replace('Always ask first.', 'Never ask first.'));

    const health = await healthMemory(f.opts);
    assert.deepEqual(
      health.receiptIssues.map((r) => [r.id, r.issue]),
      [[card.card.id, 'mismatch']],
    );

    await writeFile(path, `<<<<<<< HEAD\n${await readFile(path, 'utf8')}=======\n>>>>>>> branch\n`);
    assert.deepEqual((await healthMemory(f.opts)).conflicted, [path]);
    await assert.rejects(addCard(lesson('Blocked by the conflict.'), f.opts), (error) => error.code === 'conflict');
  } finally {
    await f.cleanup();
  }
});

test('add applies the same confinement and symlink checks as reads', async () => {
  const f = await fixture();
  const previous = process.env.SAMSK_PROJECT_CONFINEMENT_ROOT;

  try {
    process.env.SAMSK_PROJECT_CONFINEMENT_ROOT = join(f.root, 'elsewhere');
    await assert.rejects(
      addCard({ kind: 'lesson', scope: 'project', rule: 'Outside the allowed root.' }, f.opts),
      /path escapes scope root/,
    );
    delete process.env.SAMSK_PROJECT_CONFINEMENT_ROOT;

    const outside = join(f.root, 'outside-memory');
    await mkdir(outside, { recursive: true });
    await mkdir(join(f.projectDir, '.agents'), { recursive: true });
    await symlink(outside, join(f.projectDir, '.agents', 'memory'));
    await assert.rejects(
      addCard({ kind: 'lesson', scope: 'project', rule: 'Through a symlink.' }, f.opts),
      /symlinked memory path not allowed/,
    );
    await assert.rejects(readFile(join(outside, 'lessons.md'), 'utf8'), { code: 'ENOENT' });
  } finally {
    if (previous === undefined) {
      delete process.env.SAMSK_PROJECT_CONFINEMENT_ROOT;
    } else {
      process.env.SAMSK_PROJECT_CONFINEMENT_ROOT = previous;
    }

    await f.cleanup();
  }
});

test('history.jsonl that is a symlink is never read or written through', async () => {
  const f = await fixture();

  try {
    const victim = join(f.root, 'victim.txt');
    await writeFile(victim, 'untouched\n');
    await symlink(victim, join(f.globalDir, 'history.jsonl'));

    await assert.rejects(addCard(lesson('Must not leak into the link target.'), f.opts), (error) => error.code === 'history_failed');
    assert.equal(await readFile(victim, 'utf8'), 'untouched\n');
    await assert.rejects(readFile(join(f.globalDir, 'lessons.md'), 'utf8'), { code: 'ENOENT' });
    assert.equal((await healthMemory(f.opts)).history.stores[0].unreadable, true);
  } finally {
    await f.cleanup();
  }
});

test('a .git file pointing somewhere unverified is not followed when excluding history', async () => {
  const f = await fixture();

  try {
    const outside = join(f.root, 'outside-git');
    await mkdir(join(outside, 'elsewhere'), { recursive: true });
    await writeFile(join(outside, 'commondir'), 'elsewhere\n');
    await rm(join(f.projectDir, '.git'), { recursive: true });
    await writeFile(join(f.projectDir, '.git'), `gitdir: ${outside}\n`);

    const res = await addCard({ kind: 'lesson', scope: 'project', rule: 'Card in a checkout with a forged pointer.' }, f.opts);
    assert.equal(res.created, true);
    await assert.rejects(readFile(join(outside, 'elsewhere', 'info', 'exclude'), 'utf8'), { code: 'ENOENT' });
    assert.equal((await gitSetup(f.opts)).historyIgnore, 'unsupported');
    assert.equal((await healthMemory(f.opts)).history.stores.find((s) => s.scope === 'project').ignored, 'not-ignored');
  } finally {
    await f.cleanup();
  }
});

test('in a real linked worktree the exclude line goes to the shared Git directory', async () => {
  const f = await fixture();

  try {
    const main = join(f.root, 'main');
    const linked = join(f.root, 'linked');
    const adminDir = join(main, '.git', 'worktrees', 'linked');
    await mkdir(adminDir, { recursive: true });
    await mkdir(linked, { recursive: true });
    await writeFile(join(linked, '.git'), `gitdir: ${adminDir}\n`);
    await writeFile(join(adminDir, 'commondir'), '../..\n');
    await writeFile(join(adminDir, 'gitdir'), `${join(linked, '.git')}\n`);

    await addCard({ kind: 'lesson', scope: 'project', rule: 'Card in a linked worktree.' }, { ...f.opts, project: linked });
    assert.match(await readFile(join(main, '.git', 'info', 'exclude'), 'utf8'), /^\/\.agents\/memory\/history\.jsonl$/m);
  } finally {
    await f.cleanup();
  }
});

test('health in shareable-only mode gives no write-integrity details', async () => {
  const f = await fixture();

  try {
    const coach = { ...f.opts, profile: 'coach' };
    const card = await addCard({ kind: 'trait', scope: 'profile', profile: 'coach', rule: 'Private coach card.' }, coach);
    const path = join(f.globalDir, 'profiles', 'coach', 'traits.md');
    await writeFile(path, (await readFile(path, 'utf8')).replace('Private coach card.', 'Edited by hand.'));

    assert.equal((await healthMemory(coach)).receiptIssues[0].id, card.card.id);
    const restricted = await healthMemory({ ...coach, onlyShareableProfile: true });
    assert.deepEqual(restricted.receiptIssues, []);
    assert.deepEqual(restricted.history, { stores: [], outsideChanges: [] });
  } finally {
    await f.cleanup();
  }
});

test('project history is excluded from Git locally, and git-setup adds the log merge rule once', async () => {
  const f = await fixture();

  try {
    await addCard({ kind: 'lesson', scope: 'project', rule: 'Project card.' }, f.opts);
    const exclude = await readFile(join(f.projectDir, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /^\/\.agents\/memory\/history\.jsonl$/m);
    assert.equal((await healthMemory(f.opts)).history.stores.find((s) => s.scope === 'project').ignored, 'ignored');

    const attributes = join(f.projectDir, '.agents', 'memory', '.gitattributes');
    await writeFile(attributes, '*.md text\n');
    assert.equal((await gitSetup(f.opts)).changed, true);
    assert.equal((await gitSetup(f.opts)).changed, false);
    assert.equal(await readFile(attributes, 'utf8'), '*.md text\nlog.md merge=union\n');
  } finally {
    await f.cleanup();
  }
});

test('CLI: --author is recorded and `samsk history` lists the change', async () => {
  const f = await fixture();

  try {
    const env = { ...process.env, HOME: f.root, SAMSK_GLOBAL_DIR: f.globalDir, SAMSK_ALLOW_PROJECT: '0' };
    delete env.SAMSK_AUTHOR;
    const run = (args) => execFileAsync(process.execPath, [BIN, ...args], { env, cwd: f.root });

    const added = JSON.parse(
      (await run(['add', '--kind', 'lesson', '--scope', 'global', '--rule', 'From the CLI.', '--author', 'cli-agent', '--json']))
        .stdout,
    );
    const listed = JSON.parse((await run(['history', added.card.id, '--json'])).stdout);
    assert.deepEqual(listed.records.at(-1).actor, { author: 'cli-agent', via: 'cli' });

    const text = (await run(['history', added.card.id])).stdout;
    assert.match(text, /add .*cli-agent \(claimed\)/);
    assert.match(text, /\+ .*From the CLI\./);
  } finally {
    await f.cleanup();
  }
});
