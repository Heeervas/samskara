import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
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
  historyMemory,
  resolveProject,
  restoreCard,
  searchMemory,
  setTitle,
  updateCard,
} from '../src/store.mjs';
import { editDistance, likelyTypoOf } from '../src/similar.mjs';

const execFileAsync = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/samsk', import.meta.url));
const FILE_LIMIT = 128 * 1024;
const TOTAL_LIMIT = 1024 * 1024;

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'samsk-stores-')));
  const globalDir = join(root, 'global-mem');
  const agentsDir = join(root, 'agents');
  const projectDir = join(root, 'proj');
  await mkdir(join(projectDir, '.git'), { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(globalDir, { recursive: true });
  await writeFile(join(agentsDir, 'work.md'), '# work\n');
  await writeFile(join(agentsDir, 'builder.md'), '# builder\n');

  return {
    root,
    globalDir,
    agentsDir,
    projectDir,
    opts: { globalDir, agentsDir, project: projectDir },
    /** Options for a call that finds its project from a working directory. */
    from: (cwd) => ({ globalDir, agentsDir, cwd, home: root }),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/** A main checkout and a linked worktree laid out the way `git worktree add` leaves them. */
async function linkedWorktree(f, { relative = false, backPointer = true } = {}) {
  const main = join(f.root, 'main');
  const linked = join(f.root, 'linked');
  const admin = join(main, '.git', 'worktrees', 'linked');
  await mkdir(admin, { recursive: true });
  await mkdir(join(linked, 'src'), { recursive: true });
  await writeFile(join(linked, '.git'), `gitdir: ${relative ? '../main/.git/worktrees/linked' : admin}\n`);
  await writeFile(join(admin, 'commondir'), '../..\n');

  if (backPointer) {
    await writeFile(join(admin, 'gitdir'), `${join(linked, '.git')}\n`);
  }

  return { main, linked };
}

const projectLesson = (rule) => ({ kind: 'lesson', scope: 'project', rule });

test('from a linked worktree, project memory is read from and written to the main checkout', async () => {
  for (const relative of [false, true]) {
    const f = await fixture();

    try {
      const { main, linked } = await linkedWorktree(f, { relative });
      const fromWorktree = f.from(join(linked, 'src'));

      assert.deepEqual(await resolveProject(undefined, join(linked, 'src'), f.root), { dir: main, worktree: linked });

      const added = await addCard(projectLesson('Written from the worktree.'), fromWorktree);
      assert.equal(added.path, join(main, '.agents', 'memory', 'lessons.md'));
      await assert.rejects(readFile(join(linked, '.agents', 'memory', 'lessons.md'), 'utf8'), { code: 'ENOENT' });

      await addCard(projectLesson('Written from the main checkout.'), f.from(main));
      const seen = await searchMemory('written', { ...fromWorktree, scope: 'project' });
      assert.equal(seen.results.length, 2);
      assert.equal((await contextMemory(fromWorktree)).scopes.project, main);
    } finally {
      await f.cleanup();
    }
  }
});

test('--project is never redirected, and unverified layouts keep their own memory folder', async () => {
  const f = await fixture();

  try {
    const { linked } = await linkedWorktree(f);
    const explicit = await addCard(projectLesson('Explicitly in the worktree.'), { ...f.opts, project: linked });
    assert.equal(explicit.path, join(linked, '.agents', 'memory', 'lessons.md'));

    const unregistered = await linkedWorktree({ root: join(f.root, 'second') }, { backPointer: false });
    assert.deepEqual(await resolveProject(undefined, unregistered.linked, f.root), { dir: unregistered.linked });

    const submodule = join(f.root, 'submodule');
    await mkdir(join(f.root, 'super', '.git', 'modules', 'sub'), { recursive: true });
    await mkdir(submodule, { recursive: true });
    await writeFile(join(submodule, '.git'), `gitdir: ${join(f.root, 'super', '.git', 'modules', 'sub')}\n`);
    assert.deepEqual(await resolveProject(undefined, submodule, f.root), { dir: submodule });

    const bare = join(f.root, 'bare.git');
    const ofBare = join(f.root, 'of-bare');
    await mkdir(join(bare, 'worktrees', 'of-bare'), { recursive: true });
    await mkdir(ofBare, { recursive: true });
    await writeFile(join(ofBare, '.git'), `gitdir: ${join(bare, 'worktrees', 'of-bare')}\n`);
    await writeFile(join(bare, 'worktrees', 'of-bare', 'commondir'), '../..\n');
    await writeFile(join(bare, 'worktrees', 'of-bare', 'gitdir'), `${join(ofBare, '.git')}\n`);
    assert.deepEqual(await resolveProject(undefined, ofBare, f.root), { dir: ofBare });
  } finally {
    await f.cleanup();
  }
});

test('a worktree is not redirected to a main checkout that is HOME or outside the confinement root', async () => {
  const f = await fixture();
  const previous = process.env.SAMSK_PROJECT_CONFINEMENT_ROOT;

  try {
    const { main, linked } = await linkedWorktree(f);
    assert.deepEqual(await resolveProject(undefined, linked, main), { dir: linked });

    process.env.SAMSK_PROJECT_CONFINEMENT_ROOT = join(f.root, 'elsewhere');
    assert.deepEqual(await resolveProject(undefined, linked, f.root), { dir: linked });

    process.env.SAMSK_PROJECT_CONFINEMENT_ROOT = f.root;
    assert.deepEqual(await resolveProject(undefined, linked, f.root), { dir: main, worktree: linked });
  } finally {
    if (previous === undefined) {
      delete process.env.SAMSK_PROJECT_CONFINEMENT_ROOT;
    } else {
      process.env.SAMSK_PROJECT_CONFINEMENT_ROOT = previous;
    }

    await f.cleanup();
  }
});

test('cards left only in a worktree folder, or different there, are reported and not moved', async () => {
  const f = await fixture();

  try {
    const { main, linked } = await linkedWorktree(f);
    const shared = await addCard(projectLesson('Shared card.'), f.from(main));
    const stranded = await addCard(projectLesson('Stranded in the worktree.'), { ...f.opts, project: linked });
    const sharedLine = (await readFile(join(main, '.agents', 'memory', 'lessons.md'), 'utf8'))
      .split('\n')
      .find((line) => line.includes(shared.card.id) && line.startsWith('- '));
    const ownPath = join(linked, '.agents', 'memory', 'lessons.md');
    await writeFile(ownPath, `${await readFile(ownPath, 'utf8')}${sharedLine.replace('Shared card.', 'Shared card, older text.')}\n`);

    const health = await healthMemory(f.from(linked));
    assert.deepEqual(health.worktree.onlyInWorktree, [stranded.card.id]);
    assert.deepEqual(health.worktree.differing, [shared.card.id]);
    assert.equal(health.worktree.mainRoot, main);

    const context = await contextMemory(f.from(linked));
    assert.match(context.notices.join(' '), /2 card\(s\) in the worktree's own \.agents\/memory/);
    assert.equal(context.text.includes('Stranded in the worktree.'), false);
    assert.match(await readFile(ownPath, 'utf8'), /Stranded in the worktree\./);
    assert.equal((await contextMemory(f.from(main))).notices, undefined);
  } finally {
    await f.cleanup();
  }
});

test('with real git: a worktree made by `git worktree add` shares the main checkout memory', async (t) => {
  const f = await fixture();

  try {
    const main = join(f.root, 'repo');
    const linked = join(f.root, 'repo-wt');
    const git = (cwd, ...args) =>
      execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
        cwd,
        env: { ...process.env, HOME: f.root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      });

    await mkdir(main, { recursive: true });

    try {
      await git(main, 'init', '-q');
      await git(main, 'commit', '-q', '--allow-empty', '-m', 'first');
      await git(main, 'worktree', 'add', '-q', linked);
    } catch (error) {
      t.skip(`git not usable here: ${error.message}`);
      return;
    }

    const added = await addCard(projectLesson('From a real worktree.'), f.from(linked));
    assert.equal(added.path, join(main, '.agents', 'memory', 'lessons.md'));
    assert.match(await readFile(join(main, '.git', 'info', 'exclude'), 'utf8'), /^\/\.agents\/memory\/history\.jsonl$/m);

    const { stdout } = await git(main, 'status', '--porcelain', '--untracked-files=all');
    assert.equal(stdout.includes('history.jsonl'), false);
  } finally {
    await f.cleanup();
  }
});

test('a kind file larger than 128 KiB is read with a notice; it can shrink but not grow', async () => {
  const f = await fixture();

  try {
    const keep = await addCard({ kind: 'lesson', scope: 'global', rule: 'Card inside a merged, oversized file.' }, f.opts);
    const path = join(f.globalDir, 'lessons.md');
    const original = await readFile(path, 'utf8');
    const padding = `# ${'x'.repeat(98)}\n`.repeat(Math.ceil((FILE_LIMIT + 1 - Buffer.byteLength(original)) / 100));
    await writeFile(path, `${original}${padding}`);
    assert.ok(Buffer.byteLength(await readFile(path, 'utf8')) > FILE_LIMIT);

    assert.equal((await getCard(keep.card.id, f.opts)).rule, 'Card inside a merged, oversized file.');
    const context = await contextMemory(f.opts);
    assert.match(context.notices.join(' '), /larger than 131072 bytes; older builds cannot read it/);
    assert.equal((await healthMemory(f.opts)).sizes.nearLimit[0].path, path);

    await assert.rejects(addCard({ kind: 'lesson', scope: 'global', rule: 'One more card.' }, f.opts), /would exceed 131072 bytes/);
    await assert.rejects(updateCard(keep.card.id, { rule: `${'Longer '.repeat(20)}text.` }, f.opts), /would exceed 131072 bytes/);
    assert.equal((await deleteCard(keep.card.id, { ...f.opts, scope: 'global' })).deleted, true);
  } finally {
    await f.cleanup();
  }
});

test('a write warns from 75% of the file limit and is refused when the loaded total would pass 1 MiB', async () => {
  const f = await fixture();

  try {
    const filler = (bytes) => `# ${'y'.repeat(97)}\n`.repeat(Math.floor(bytes / 100));
    await writeFile(join(f.globalDir, 'facts.md'), filler(100 * 1024));
    const warned = await addCard({ kind: 'fact', scope: 'global', rule: 'A fact in a nearly full file.' }, f.opts);
    assert.match(warned.warnings.join(' '), /facts\.md is at \d+% of its size limit/);

    const profileDir = join(f.globalDir, 'profiles', 'work');
    const projectMem = join(f.projectDir, '.agents', 'memory');
    await mkdir(profileDir, { recursive: true });
    await mkdir(projectMem, { recursive: true });

    for (const dir of [f.globalDir, profileDir]) {
      for (const file of ['decisions.md', 'facts.md', 'lessons.md', 'traits.md']) {
        await writeFile(join(dir, file), filler(127 * 1024));
      }
    }

    for (const file of ['decisions.md', 'facts.md']) {
      await writeFile(join(projectMem, file), filler(20 * 1024));
    }

    await assert.rejects(
      addCard(projectLesson('The card that would pass the total.'), { ...f.opts, profile: 'work' }),
      /memory would exceed 1048576 bytes in total/,
    );
  } finally {
    await f.cleanup();
  }
});

test('compact moves old inactive cards to archive.md, records it, and --undo brings them back', async () => {
  const f = await fixture();

  try {
    const old = { ...f.opts, nowMs: Date.parse('2026-01-01T00:00:00Z') };
    const active = await addCard({ kind: 'lesson', scope: 'global', rule: 'Still active.', date: '2025-01-01' }, f.opts);
    const archived = await addCard({ kind: 'lesson', scope: 'global', rule: 'Archived long ago.' }, f.opts);
    const retired = await addCard({ kind: 'fact', scope: 'global', rule: 'Retracted long ago.' }, f.opts);
    const recent = await addCard({ kind: 'fact', scope: 'global', rule: 'Archived today.' }, f.opts);
    await updateCard(archived.card.id, { status: 'archived' }, f.opts);
    await updateCard(retired.card.id, { status: 'retracted' }, f.opts);
    await updateCard(recent.card.id, { status: 'archived' }, f.opts);

    const later = { ...f.opts, nowMs: Date.now() + 30 * 86_400_000, author: 'janitor' };
    const preview = await compactMemory({ ...later, dryRun: true });
    assert.deepEqual(preview.stores[0].moved.map((c) => c.id).sort(), [archived.card.id, retired.card.id, recent.card.id].sort());
    assert.equal(preview.stores[0].applied, false);
    assert.equal((await compactMemory({ ...old, dryRun: true })).stores[0].moved.length, 0);
    assert.equal((await compactMemory({ ...f.opts, olderThanDays: 0, dryRun: true })).stores[0].moved.length, 0);

    const done = await compactMemory(later);
    assert.equal(done.stores[0].applied, true);
    const lessons = await readFile(join(f.globalDir, 'lessons.md'), 'utf8');
    assert.equal(lessons.includes(archived.card.id), false);
    assert.equal(lessons.includes(active.card.id), true);
    const archive = await readFile(join(f.globalDir, 'archive.md'), 'utf8');
    assert.equal(archive.split('\n').filter((line) => line.includes('memory-receipt:')).length, 3);
    await assert.rejects(getCard(archived.card.id, f.opts), (error) => error.code === 'not_found');
    assert.deepEqual((await healthMemory(f.opts)).history.outsideChanges, []);

    const steps = (await historyMemory({ ...f.opts, id: archived.card.id })).records;
    assert.deepEqual([steps.at(-1).action, steps.at(-1).state, steps.at(-1).actor.author], ['archive', 'recorded', 'janitor']);

    const back = await compactMemory({ ...f.opts, undo: true });
    assert.equal(back.stores[0].restored.length, 3);
    assert.equal((await getCard(archived.card.id, f.opts)).status, 'archived');
    assert.equal((await getCard(retired.card.id, f.opts)).status, 'retracted');
    assert.equal((await healthMemory(f.opts)).receiptIssues.length, 0);
    assert.equal((await readFile(join(f.globalDir, 'archive.md'), 'utf8')).includes('m-'), false);
    assert.equal((await compactMemory({ ...f.opts, undo: true })).stores[0].applied, false);
  } finally {
    await f.cleanup();
  }
});

test('compact --undo leaves in the archive a card whose id is back in the kind file', async () => {
  const f = await fixture();

  try {
    const card = await addCard({ kind: 'lesson', scope: 'global', rule: 'Archived, then added again.' }, f.opts);
    await updateCard(card.card.id, { status: 'archived' }, f.opts);
    await compactMemory({ ...f.opts, nowMs: Date.now() + 30 * 86_400_000 });
    await addCard({ kind: 'lesson', scope: 'global', rule: 'Archived, then added again.' }, f.opts);

    const back = await compactMemory({ ...f.opts, undo: true });
    assert.deepEqual(back.stores[0].skipped, [{ id: card.card.id, reason: 'different-version-present' }]);
    assert.equal((await getCard(card.card.id, f.opts)).status, 'active');
    assert.equal((await readFile(join(f.globalDir, 'archive.md'), 'utf8')).includes(card.card.id), true);
  } finally {
    await f.cleanup();
  }
});

test('a first write to a profile that looks like a misspelling is refused unless createProfile is set; a new, distinct profile succeeds', async () => {
  const f = await fixture();

  try {
    assert.equal(editDistance('wrok', 'work'), 1);
    assert.equal(likelyTypoOf('wrok', ['work', 'builder']), 'work');
    assert.equal(likelyTypoOf('bulider', ['work', 'builder']), 'builder');
    assert.equal(likelyTypoOf('coach', ['work', 'builder']), undefined);
    assert.equal(likelyTypoOf('work', ['work', 'worm']), undefined);

    const trait = (profile) => ({ kind: 'trait', scope: 'profile', profile, rule: `Trait for ${profile}.` });
    await assert.rejects(addCard(trait('wrok'), f.opts), {
      code: 'validation',
      message: /profile "wrok" does not exist and looks like "work".*--create-profile/,
    });
    await assert.rejects(stat(join(f.globalDir, 'profiles', 'wrok')), { code: 'ENOENT' });

    assert.equal((await addCard(trait('coach'), f.opts)).warnings, undefined);
    assert.equal((await addCard(trait('work'), f.opts)).warnings, undefined);
    assert.equal((await addCard(trait('buildr'), { ...f.opts, createProfile: true })).warnings, undefined);
  } finally {
    await f.cleanup();
  }
});

test('re-adding a text whose card was edited since says so; a forced re-add names the fix', async () => {
  const f = await fixture();

  try {
    const first = await addCard({ kind: 'lesson', scope: 'global', rule: 'Original text.' }, f.opts);
    await updateCard(first.card.id, { rule: 'Edited text.' }, f.opts);

    const again = await addCard({ kind: 'lesson', scope: 'global', rule: 'Original text.' }, f.opts);
    assert.equal(again.duplicate, true);
    assert.equal(again.card.rule, 'Edited text.');
    assert.match(again.warnings.join(' '), /text was changed after it was created; kept the existing text/);

    await assert.rejects(
      addCard({ kind: 'lesson', scope: 'global', rule: 'Original text.', force: true }, f.opts),
      /already exists in this file with different text; change it with `samsk update/,
    );
    assert.equal((await addCard({ kind: 'lesson', scope: 'global', rule: 'Edited text.' }, f.opts)).warnings, undefined);
  } finally {
    await f.cleanup();
  }
});

test('health lists a superseded card whose replacement no longer exists', async () => {
  const f = await fixture();

  try {
    const oldCard = await addCard({ kind: 'lesson', scope: 'global', rule: 'Old rule.' }, f.opts);
    const newCard = await addCard({ kind: 'lesson', scope: 'global', rule: 'New rule.' }, f.opts);
    await updateCard(oldCard.card.id, { supersededBy: newCard.card.id }, f.opts);
    assert.deepEqual((await healthMemory(f.opts)).missingSuperseded, []);

    await deleteCard(newCard.card.id, { ...f.opts, scope: 'global' });
    assert.deepEqual((await healthMemory(f.opts)).missingSuperseded, [{ id: oldCard.card.id, target: newCard.card.id }]);
  } finally {
    await f.cleanup();
  }
});

test('CLI: numeric flags reject non-numbers; compact and project delete work end to end', async () => {
  const f = await fixture();

  try {
    const env = { ...process.env, HOME: f.root, SAMSK_GLOBAL_DIR: f.globalDir, SAMSK_AGENTS_DIR: f.agentsDir };
    delete env.SAMSK_ALLOW_PROJECT;
    delete env.SAMSK_PROJECT_CONFINEMENT_ROOT;
    const run = (args) => execFileAsync(process.execPath, [BIN, ...args], { env, cwd: f.projectDir });

    for (const args of [
      ['context', '--budget', 'lots'],
      ['search', 'word', '--limit', 'ten'],
      ['health', '--stale-days', 'x'],
      ['compact', '--older-than', 'soon'],
    ]) {
      await assert.rejects(run(args), (error) => /must be a number/.test(error.stderr), args.join(' '));
    }

    const added = JSON.parse((await run(['add', '--kind', 'lesson', '--scope', 'project', '--rule', 'Project card.', '--json'])).stdout);
    await run(['update', added.card.id, '--status', 'archived']);
    assert.match((await run(['compact', '--dry-run', '--older-than', '0'])).stdout, /project: 0 card\(s\) would be moved to archive\.md/);
    assert.match((await run(['compact', '--undo'])).stdout, /global: 0 card\(s\) would be moved back/);
    assert.match((await run(['delete', added.card.id, '--scope', 'project'])).stdout, /^Deleted /);
    await assert.rejects(
      run(['add', '--kind', 'trait', '--scope', 'profile', '--profile', 'wrok', '--rule', 'Typo.']),
      { code: 1, stderr: /profile "wrok" does not exist and looks like "work"/ },
    );
    await assert.rejects(stat(join(f.globalDir, 'profiles', 'wrok')), { code: 'ENOENT' });
    assert.match(
      (await run(['add', '--kind', 'trait', '--scope', 'profile', '--profile', 'wrok', '--rule', 'Typo.', '--create-profile'])).stdout,
      /^Added /,
    );
  } finally {
    await f.cleanup();
  }
});

// Review round 1 (P1/P2) regressions. Each test failed on the candidate before its fix.

/** Runs `fn` with SAMSK_PROJECT_CONFINEMENT_ROOT set, restoring the previous value afterwards. */
async function withConfinement(root, fn) {
  const previous = process.env.SAMSK_PROJECT_CONFINEMENT_ROOT;
  process.env.SAMSK_PROJECT_CONFINEMENT_ROOT = root;

  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.SAMSK_PROJECT_CONFINEMENT_ROOT;
    } else {
      process.env.SAMSK_PROJECT_CONFINEMENT_ROOT = previous;
    }
  }
}

const history = async (dir) =>
  (await readFile(join(dir, 'history.jsonl'), 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test('R1-1 shareable-only health reports nothing derived from files that hold private cards', async () => {
  const f = await fixture();

  try {
    const opts = { ...f.opts, profile: 'work' };
    await addCard({ kind: 'lesson', scope: 'profile', rule: 'Private profile lesson.' }, opts);
    const path = join(f.globalDir, 'profiles', 'work', 'lessons.md');
    const padding = `# ${'p'.repeat(98)}\n`.repeat(Math.ceil((FILE_LIMIT * 0.8) / 100));
    await appendFile(path, `- not a card line\n${padding}`);

    const full = await healthMemory(opts);
    assert.ok(full.malformed.length > 0 && full.sizes.nearLimit.length > 0, 'the normal view sees the damage');

    const shared = await healthMemory({ ...opts, onlyShareableProfile: true });
    assert.deepEqual(shared.malformed, []);
    assert.deepEqual(shared.conflicted, []);
    assert.deepEqual(shared.notices, []);
    assert.deepEqual(shared.sizes, { totalBytes: 0, totalPercent: 0, nearLimit: [] });
    assert.deepEqual(shared.receiptIssues, []);
    assert.equal(shared.worktree, undefined);
  } finally {
    await f.cleanup();
  }
});

test('R1-2a an explicit worktree inside the confinement root never writes the exclude of a main checkout outside it', async () => {
  const f = await fixture();

  try {
    const { main, linked } = await linkedWorktree(f);
    const res = await withConfinement(linked, () =>
      addCard(projectLesson('Card in a confined worktree.'), { ...f.opts, project: linked }),
    );
    assert.equal(res.created, true);
    await assert.rejects(readFile(join(main, '.git', 'info', 'exclude'), 'utf8'), { code: 'ENOENT' });
    assert.match(res.warnings.join(' '), /may show up in Git.*samsk git-setup.*\.gitignore/);
  } finally {
    await f.cleanup();
  }
});

test('R1-2 inside a confinement root that holds both checkouts, nothing changes', async () => {
  const f = await fixture();

  try {
    const { main, linked } = await linkedWorktree(f);
    const own = await addCard(projectLesson('Only in the worktree, in the root.'), { ...f.opts, project: linked });

    await withConfinement(f.root, async () => {
      const fromWorktree = f.from(join(linked, 'src'));
      assert.deepEqual(await resolveProject(undefined, join(linked, 'src'), f.root), { dir: main, worktree: linked });
      const res = await addCard(projectLesson('Written through the redirect.'), fromWorktree);
      assert.equal(res.path, join(main, '.agents', 'memory', 'lessons.md'));
      assert.equal((res.warnings ?? []).some((w) => w.includes('may show up in Git')), false);
      assert.match(await readFile(join(main, '.git', 'info', 'exclude'), 'utf8'), /history\.jsonl/);
      assert.deepEqual((await healthMemory(fromWorktree)).worktree.onlyInWorktree, [own.card.id]);
    });
  } finally {
    await f.cleanup();
  }
});

test('R1-2b an implicit redirect never reads the worktree memory folder when the worktree is outside the root', async () => {
  const f = await fixture();

  try {
    const { main, linked } = await linkedWorktree(f);
    const own = await addCard(projectLesson('Only in the worktree.'), { ...f.opts, project: linked });
    const health = await withConfinement(main, () => healthMemory(f.from(join(linked, 'src'))));
    assert.equal(health.worktree.onlyInWorktree.includes(own.card.id), false);
    assert.deepEqual(health.worktree.onlyInWorktree, []);
  } finally {
    await f.cleanup();
  }
});

test('R1-2c the worktree registration is checked on real paths, not on the text of the pointers', async () => {
  const f = await fixture();

  try {
    const main = join(f.root, 'main');
    const linked = join(f.root, 'linked');
    const elsewhere = join(f.root, 'elsewhere', 'admin');
    await mkdir(join(main, '.git', 'worktrees'), { recursive: true });
    await mkdir(elsewhere, { recursive: true });
    await mkdir(linked, { recursive: true });
    // `worktrees/linked` is a symlink: lexically under worktrees/, really somewhere else.
    await symlink(elsewhere, join(main, '.git', 'worktrees', 'linked'));
    await writeFile(join(elsewhere, 'commondir'), `${join(main, '.git')}\n`);
    await writeFile(join(elsewhere, 'gitdir'), `${join(linked, '.git')}\n`);
    await writeFile(join(linked, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'linked')}\n`);

    assert.deepEqual(await resolveProject(undefined, linked, f.root), { dir: linked });
  } finally {
    await f.cleanup();
  }
});

test('R1-3 an append after a torn history line starts on a fresh line and loses nothing', async () => {
  const f = await fixture();

  try {
    await addCard({ kind: 'lesson', scope: 'global', rule: 'Before the crash.' }, f.opts);
    await appendFile(join(f.globalDir, 'history.jsonl'), '{"seq":99,"kind":"inte');
    const after = await addCard({ kind: 'lesson', scope: 'global', rule: 'After the crash.' }, f.opts);

    const lines = (await readFile(join(f.globalDir, 'history.jsonl'), 'utf8')).split('\n').filter(Boolean);
    assert.equal(lines.filter((line) => line.startsWith('{"seq":99')).length, 1);
    assert.equal(lines.find((line) => line.startsWith('{"seq":99')), '{"seq":99,"kind":"inte');
    const steps = (await historyMemory({ ...f.opts, id: after.card.id })).records;
    assert.deepEqual(
      steps.map((r) => [r.action, r.state]),
      [['add', 'recorded']],
    );
    const store = (await healthMemory(f.opts)).history.stores.find((s) => s.scope === 'global');
    assert.equal(store.corrupt, 1);
  } finally {
    await f.cleanup();
  }
});

test('R1-4a a profile folder that is a symlink is refused before any lock or history access', async () => {
  const f = await fixture();

  try {
    const elsewhere = join(f.root, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    await mkdir(join(f.globalDir, 'profiles'), { recursive: true });
    await symlink(elsewhere, join(f.globalDir, 'profiles', 'work'));

    await assert.rejects(
      addCard({ kind: 'lesson', scope: 'profile', rule: 'Into an aliased folder.' }, { ...f.opts, profile: 'work' }),
      /symlink/i,
    );
    await assert.rejects(readFile(join(elsewhere, '.engram.lock'), 'utf8'), { code: 'ENOENT' });
    await assert.rejects(readFile(join(elsewhere, 'history.jsonl'), 'utf8'), { code: 'ENOENT' });
    await assert.rejects(contextMemory({ ...f.opts, profile: 'work' }), /symlink/i);
  } finally {
    await f.cleanup();
  }
});

test('R1-4b history records of another store (a copied history.jsonl) are ignored by history, restore and health', async () => {
  const f = await fixture();

  try {
    const opts = { ...f.opts, profile: 'work' };
    const card = await addCard({ kind: 'lesson', scope: 'global', rule: 'Global first text.' }, opts);
    await updateCard(card.card.id, { rule: 'Global second text.' }, opts);
    const profileDir = join(f.globalDir, 'profiles', 'work');
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, 'history.jsonl'), await readFile(join(f.globalDir, 'history.jsonl'), 'utf8'));

    const steps = (await historyMemory({ ...opts, id: card.card.id })).records;
    assert.ok(steps.every((r) => r.scope === 'global'));
    assert.equal(steps.length, 2);
    const health = await healthMemory(opts);
    assert.equal(health.history.stores.find((s) => s.scope === 'profile:work').records, 0);
    assert.deepEqual(health.history.outsideChanges, []);

    await restoreCard(card.card.id, opts);
    assert.equal((await getCard(card.card.id, opts)).rule, 'Global first text.');
  } finally {
    await f.cleanup();
  }
});

test('R1-5 restore writes into the snapshot\'s own kind file and refuses when the id now lives in another one', async () => {
  const f = await fixture();

  try {
    const card = await addCard({ kind: 'lesson', scope: 'global', rule: 'Lesson first text.' }, f.opts);
    await updateCard(card.card.id, { rule: 'Lesson second text.' }, f.opts);
    const records = await history(f.globalDir);
    const last = records.findLast((r) => r.kind === 'intent');
    const seq = records.at(-1).seq + 1;
    const forged = [
      { ...last, seq, ts: new Date().toISOString(), file: 'facts.md', before: last.after },
      { seq: seq + 1, ts: new Date().toISOString(), kind: 'done', of: seq },
    ];
    await appendFile(join(f.globalDir, 'history.jsonl'), forged.map((r) => `${JSON.stringify(r)}\n`).join(''));

    const res = await restoreCard(card.card.id, f.opts);
    assert.equal(res.path, join(f.globalDir, 'lessons.md'));
    await assert.rejects(readFile(join(f.globalDir, 'facts.md'), 'utf8'), { code: 'ENOENT' });
    assert.equal((await getCard(card.card.id, f.opts)).rule, 'Lesson first text.');

    // The same id now sits in facts.md (an id reused for another kind): refused, nothing written.
    const lessons = await readFile(join(f.globalDir, 'lessons.md'), 'utf8');
    const block = lessons.split('\n').filter((line) => line.includes(card.card.id));
    await writeFile(join(f.globalDir, 'lessons.md'), '# lessons\n\n');
    await writeFile(join(f.globalDir, 'facts.md'), `# facts\n\n${block.join('\n').replace('| lesson |', '| fact |')}\n`);
    const before = await readFile(join(f.globalDir, 'lessons.md'), 'utf8');
    await assert.rejects(restoreCard(card.card.id, f.opts), /now lives in facts\.md/);
    assert.equal(await readFile(join(f.globalDir, 'lessons.md'), 'utf8'), before);
  } finally {
    await f.cleanup();
  }
});

test('R1-6 a card that disappeared never confirms a crashed deletion: the intent stays uncertain and the change is observed', async () => {
  const f = await fixture();

  try {
    const card = await addCard({ kind: 'lesson', scope: 'global', rule: 'Removed by someone.' }, f.opts);
    const records = await history(f.globalDir);
    const intent = records.find((r) => r.kind === 'intent');
    const crashed = {
      ...intent,
      seq: records.at(-1).seq + 1,
      ts: new Date().toISOString(),
      action: 'delete',
      actor: { author: 'crashed-writer', via: 'cli' },
      before: intent.after,
      after: null,
    };
    await appendFile(join(f.globalDir, 'history.jsonl'), `${JSON.stringify(crashed)}\n`);
    await writeFile(join(f.globalDir, 'lessons.md'), '# lessons\n\n');

    await addCard({ kind: 'fact', scope: 'global', rule: 'A later write that syncs history.' }, f.opts);
    const after = await history(f.globalDir);
    assert.equal(after.some((r) => r.kind === 'done' && r.of === crashed.seq), false);
    assert.ok(after.some((r) => r.kind === 'observed' && r.id === card.card.id && r.after === null));
    const steps = (await historyMemory({ ...f.opts, id: card.card.id })).records;
    assert.ok(steps.some((r) => r.seq === crashed.seq && r.state === 'uncertain'));
  } finally {
    await f.cleanup();
  }
});

test('R1-7a a .gitignore negation that can re-include history.jsonl makes the ignore state unverified', async () => {
  const f = await fixture();

  try {
    await addCard(projectLesson('Project card with history.'), f.opts);
    const ignored = () =>
      healthMemory(f.opts).then((h) => h.history.stores.find((s) => s.scope === 'project').ignored);
    assert.equal(await ignored(), 'ignored');

    await writeFile(join(f.projectDir, '.agents', 'memory', '.gitignore'), '!history.jsonl\n');
    assert.equal(await ignored(), 'unverified');
    await writeFile(join(f.projectDir, '.gitignore'), '!.agents/\n');
    await rm(join(f.projectDir, '.agents', 'memory', '.gitignore'));
    assert.equal(await ignored(), 'unverified');
  } finally {
    await f.cleanup();
  }
});

test('R1-7b a project write whose exclude line could not be confirmed says history may show up in Git', async () => {
  const f = await fixture();

  try {
    const outside = join(f.root, 'outside-git');
    await mkdir(join(outside, 'elsewhere'), { recursive: true });
    await writeFile(join(outside, 'commondir'), 'elsewhere\n');
    await rm(join(f.projectDir, '.git'), { recursive: true });
    await writeFile(join(f.projectDir, '.git'), `gitdir: ${outside}\n`);

    const res = await addCard(projectLesson('Card in an unsupported layout.'), f.opts);
    assert.match(res.warnings.join(' '), /history\.jsonl could not be verified as ignored by Git.*samsk git-setup/);
    const global = await addCard({ kind: 'lesson', scope: 'global', rule: 'A global card warns about nothing.' }, f.opts);
    assert.equal((global.warnings ?? []).some((w) => w.includes('may show up in Git')), false);

    // Once the advice is followed (.gitignore covers the file), the warning stops.
    await writeFile(join(f.projectDir, '.gitignore'), '.agents/memory/history.jsonl\n');
    const covered = await addCard(projectLesson('After adding the .gitignore line.'), f.opts);
    assert.equal((covered.warnings ?? []).some((w) => w.includes('may show up in Git')), false);
  } finally {
    await f.cleanup();
  }
});

async function archiveNow(f, id) {
  await updateCard(id, { status: 'archived' }, f.opts);
  await compactMemory({ ...f.opts, scope: 'global', nowMs: Date.now() + 30 * 86_400_000 });
}

const archiveText = (f) => readFile(join(f.globalDir, 'archive.md'), 'utf8');
const countOf = (text, id) => text.split('\n').filter((line) => line.startsWith('- ') && line.includes(id)).length;

test('R1-8a archive.md keeps one copy per id; the newest wins', async () => {
  const f = await fixture();

  try {
    const card = await addCard({ kind: 'lesson', scope: 'global', rule: 'Archived version one.' }, f.opts);
    await archiveNow(f, card.card.id);
    const stale = await archiveText(f);
    await compactMemory({ ...f.opts, scope: 'global', undo: true });
    await updateCard(card.card.id, { status: 'active' }, f.opts);
    await updateCard(card.card.id, { rule: 'Archived version two.' }, f.opts);
    await writeFile(join(f.globalDir, 'archive.md'), stale);
    await archiveNow(f, card.card.id);

    const text = await archiveText(f);
    assert.equal(countOf(text, card.card.id), 1);
    assert.match(text, /Archived version two\./);
  } finally {
    await f.cleanup();
  }
});

test('R1-8b restore of an archived card takes it out of archive.md in the same recorded write', async () => {
  const f = await fixture();

  try {
    const card = await addCard({ kind: 'lesson', scope: 'global', rule: 'Restored from the archive.' }, f.opts);
    await archiveNow(f, card.card.id);
    await restoreCard(card.card.id, f.opts);

    assert.equal((await getCard(card.card.id, f.opts)).status, 'archived');
    assert.equal(countOf(await archiveText(f), card.card.id), 0);
    const steps = (await historyMemory({ ...f.opts, id: card.card.id })).records;
    assert.deepEqual([steps.at(-1).action, steps.at(-1).state], ['restore', 'recorded']);
  } finally {
    await f.cleanup();
  }
});

test('R1-8c compact --undo drops an archived copy identical to the card already back; a different one stays, with a reason', async () => {
  const f = await fixture();

  try {
    const same = await addCard({ kind: 'lesson', scope: 'global', rule: 'Back already, identical.' }, f.opts);
    const other = await addCard({ kind: 'fact', scope: 'global', rule: 'Back already, but changed.' }, f.opts);
    await updateCard(same.card.id, { status: 'archived' }, f.opts);
    await archiveNow(f, other.card.id);

    const archived = (await archiveText(f)).split('\n');
    const blockOf = (id) => archived.filter((line) => line.includes(id));
    await appendFile(join(f.globalDir, 'lessons.md'), `${blockOf(same.card.id).join('\n')}\n`);
    await addCard({ kind: 'fact', scope: 'global', rule: 'Back already, but changed.' }, f.opts);

    const back = await compactMemory({ ...f.opts, scope: 'global', undo: true });
    assert.deepEqual(back.stores[0].reconciled, [same.card.id]);
    assert.deepEqual(back.stores[0].skipped, [{ id: other.card.id, reason: 'different-version-present' }]);
    const text = await archiveText(f);
    assert.equal(countOf(text, same.card.id), 0);
    assert.equal(countOf(text, other.card.id), 1);
    assert.equal(countOf(await readFile(join(f.globalDir, 'lessons.md'), 'utf8'), same.card.id), 1);
  } finally {
    await f.cleanup();
  }
});

const filler = (bytes) => `# ${'z'.repeat(97)}\n`.repeat(Math.floor(bytes / 100));

test('R1-8d compact --undo is refused when putting cards back would pass the 1 MiB total', async () => {
  const f = await fixture();

  try {
    const card = await addCard({ kind: 'decision', scope: 'global', rule: 'Archived while memory was small.' }, f.opts);
    await archiveNow(f, card.card.id);
    const archiveBefore = await archiveText(f);

    for (const file of ['decisions.md', 'facts.md', 'lessons.md', 'traits.md']) {
      await appendFile(join(f.globalDir, file), filler(127 * 1024));
    }

    const projectMem = join(f.projectDir, '.agents', 'memory');
    await mkdir(projectMem, { recursive: true });

    for (const file of ['decisions.md', 'facts.md', 'lessons.md', 'traits.md']) {
      await writeFile(join(projectMem, file), filler(127 * 1024));
    }

    const profileDir = join(f.globalDir, 'profiles', 'big');
    await mkdir(profileDir, { recursive: true });
    await writeFile(join(profileDir, 'facts.md'), filler(20 * 1024));

    await assert.rejects(compactMemory({ ...f.opts, scope: 'global', undo: true }), /exceed 1048576 bytes in total/);
    assert.equal(await archiveText(f), archiveBefore);
  } finally {
    await f.cleanup();
  }
});

test('R1-9 a write to the global store is checked against the largest profile, not only the caller\'s', async () => {
  const f = await fixture();

  try {
    const bigProfile = join(f.globalDir, 'profiles', 'big');
    await mkdir(bigProfile, { recursive: true });

    for (const dir of [f.globalDir, bigProfile]) {
      for (const file of ['decisions.md', 'facts.md', 'lessons.md', 'traits.md']) {
        await writeFile(join(dir, file), filler(127 * 1024));
      }
    }

    const projectMem = join(f.projectDir, '.agents', 'memory');
    await mkdir(projectMem, { recursive: true });
    await writeFile(join(projectMem, 'facts.md'), filler(20 * 1024));

    await assert.rejects(
      addCard({ kind: 'lesson', scope: 'global', rule: 'Pushes the big profile past the total.' }, f.opts),
      /memory would exceed 1048576 bytes in total/,
    );
    await assert.rejects(
      addCard({ kind: 'lesson', scope: 'global', rule: 'Same, with a trailing slash.' }, { ...f.opts, globalDir: `${f.globalDir}/` }),
      /memory would exceed 1048576 bytes in total/,
    );
  } finally {
    await f.cleanup();
  }
});

test('R1-10 an agents-folder entry that is not a profile name never makes add fail', async () => {
  const f = await fixture();

  try {
    await writeFile(join(f.agentsDir, '.md'), 'not an agent\n');
    const res = await addCard(
      { kind: 'lesson', scope: 'profile', rule: 'First card of a new profile.' },
      { ...f.opts, profile: 'fresh' },
    );
    assert.equal(res.created, true);
  } finally {
    await f.cleanup();
  }
});

// Review round 2 regressions. Each test reproduces the reviewer's concrete trigger and failed on f25d6a8.

const work = (f) => ({ ...f.opts, profile: 'work' });
const restricted = (f) => ({ ...f.opts, profile: 'work', onlyShareableProfile: true });
const profileLesson = (rule, extra = {}) => ({ kind: 'lesson', scope: 'profile', rule, ...extra });

test('R2-1a a shareable-only add is refused and never returns the private card it duplicates', async () => {
  const f = await fixture();

  try {
    const secret = await addCard(profileLesson('Original private wording.', { source: 'private-source' }), work(f));
    await updateCard(secret.card.id, { rule: 'Edited private wording.' }, work(f));

    await assert.rejects(addCard(profileLesson('Original private wording.'), restricted(f)), (error) => {
      assert.equal(error.code, 'scope_denied');
      assert.equal(/Edited private wording|private-source/.test(error.message), false);
      return true;
    });
  } finally {
    await f.cleanup();
  }
});

test('R2-1b a shareable-only update returns no link or replacement id of a private card', async () => {
  const f = await fixture();

  try {
    const hidden = await addCard(profileLesson('Private target.'), work(f));
    const open = await addCard(profileLesson('Shareable card.', { shareable: true }), work(f));
    await updateCard(open.card.id, { links: [hidden.card.id] }, work(f));
    assert.deepEqual((await getCard(open.card.id, restricted(f))).links, []);

    const res = await updateCard(open.card.id, { rule: 'Shareable card, edited.' }, restricted(f));
    assert.equal(JSON.stringify(res).includes(hidden.card.id), false);
    assert.deepEqual(res.card.links, []);
  } finally {
    await f.cleanup();
  }
});

test('R2-1c a shareable-only update rechecks visibility on the card re-read under the lock', async () => {
  const f = await fixture();

  try {
    const card = await addCard(profileLesson('Shareable now, private soon.', { shareable: true }), work(f));
    const dir = join(f.globalDir, 'profiles', 'work');
    const lock = join(dir, '.engram.lock');
    await writeFile(lock, 'held by a test\n');

    const pending = updateCard(card.card.id, { rule: 'Written by the restricted caller.' }, restricted(f));
    pending.catch(() => {});
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    const path = join(dir, 'lessons.md');
    await writeFile(path, (await readFile(path, 'utf8')).replace(' | shareable', ''));
    await rm(lock);

    await assert.rejects(pending, (error) => error.code === 'not_found');
    assert.match(await readFile(path, 'utf8'), /Shareable now, private soon\./);
  } finally {
    await f.cleanup();
  }
});

test('R2-1d restricted health and get never show a private replacement id', async () => {
  const f = await fixture();

  try {
    const hidden = await addCard(profileLesson('Private replacement.'), work(f));
    const open = await addCard(profileLesson('Shareable, superseded.', { shareable: true }), work(f));
    await updateCard(open.card.id, { supersededBy: hidden.card.id }, work(f));

    const health = await healthMemory(restricted(f));
    assert.equal(JSON.stringify(health).includes(hidden.card.id), false);
    assert.deepEqual(health.missingSuperseded, []);
    assert.equal((await getCard(open.card.id, restricted(f))).status, 'superseded:private');
  } finally {
    await f.cleanup();
  }
});

/** Records the paths every file read opens, through the builtin fs module. */
async function recordingReads(fn) {
  const seen = [];
  const original = { open: fs.promises.open, readFile: fs.promises.readFile };
  fs.promises.open = (path, ...rest) => {
    seen.push(String(path));
    return original.open(path, ...rest);
  };
  fs.promises.readFile = (path, ...rest) => {
    seen.push(String(path));
    return original.readFile(path, ...rest);
  };
  syncBuiltinESMExports();

  try {
    await fn();
  } finally {
    Object.assign(fs.promises, original);
    syncBuiltinESMExports();
  }

  return seen;
}

test('R2-2 with a confinement root, Git registration files outside it are never read', async () => {
  const f = await fixture();

  try {
    const { main, linked } = await linkedWorktree(f);
    const seen = await recordingReads(() =>
      withConfinement(linked, async () => {
        await healthMemory(f.from(linked));
        await addCard(projectLesson('Explicit, confined.'), { ...f.opts, project: linked });
      }),
    );
    assert.ok(seen.length > 0, 'reads are recorded');
    assert.deepEqual(
      seen.filter((path) => path.startsWith(join(main, '.git'))),
      [],
    );
  } finally {
    await f.cleanup();
  }
});

/** A real Git repository in the fixture; returns a git runner bound to it. */
async function realRepo(f) {
  const repo = join(f.root, 'repo');
  await mkdir(repo, { recursive: true });
  const git = (...args) =>
    execFileAsync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: repo,
      env: { ...process.env, HOME: f.root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
  await git('init', '-q');
  const untracked = async () => (await git('status', '--porcelain', '--untracked-files=all')).stdout;

  return { repo, untracked };
}

const mayShowUp = (res) => (res.warnings ?? []).some((warning) => warning.includes('may show up in Git'));

test('R2-3a a .gitignore negation that re-includes history makes the write warn, though the exclude line was added', async () => {
  const f = await fixture();

  try {
    const { repo, untracked } = await realRepo(f);
    await mkdir(join(repo, '.agents', 'memory'), { recursive: true });
    await writeFile(join(repo, '.agents', 'memory', '.gitignore'), '!history.jsonl\n');

    const res = await addCard(projectLesson('Card in a repo that re-includes history.'), { ...f.opts, project: repo });
    assert.match(await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8'), /history\.jsonl/);
    assert.match(await untracked(), /\.agents\/memory\/history\.jsonl/, 'Git really lists it');
    assert.equal(mayShowUp(res), true);
  } finally {
    await f.cleanup();
  }
});

test('R2-3b --project naming a subdirectory excludes history in the checkout that owns it', async () => {
  const f = await fixture();

  try {
    const { repo, untracked } = await realRepo(f);
    const sub = join(repo, 'packages', 'app');
    await mkdir(sub, { recursive: true });

    const res = await addCard(projectLesson('Card in a subdirectory project.'), { ...f.opts, project: sub });
    assert.equal(/history\.jsonl/.test(await untracked()), false);
    assert.match(await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8'), /^\/packages\/app\/\.agents\/memory\/history\.jsonl$/m);
    assert.equal(mayShowUp(res), false);
  } finally {
    await f.cleanup();
  }
});

test('R2-4 a card line of another profile pasted into a store is not followed by history or named by health', async () => {
  const f = await fixture();

  try {
    await addCard(profileLesson('Work lesson with history.'), work(f));
    const coach = await addCard(profileLesson('Coach lesson.'), { ...f.opts, profile: 'coach', createProfile: true });
    const coachText = await readFile(join(f.globalDir, 'profiles', 'coach', 'lessons.md'), 'utf8');
    const pasted = coachText.split('\n').filter((line) => line.includes(coach.card.id));
    await appendFile(join(f.globalDir, 'profiles', 'work', 'lessons.md'), `${pasted.join('\n')}\n`);

    const health = await healthMemory(work(f));
    assert.equal(JSON.stringify(health.history).includes(coach.card.id), false);
    await addCard(profileLesson('A later work write syncs history.'), work(f));
    const workHistory = await readFile(join(f.globalDir, 'profiles', 'work', 'history.jsonl'), 'utf8');
    assert.equal(workHistory.includes(coach.card.id), false);
  } finally {
    await f.cleanup();
  }
});

test('R2-5 a title batch whose titles each fit but together pass the 1 MiB total is refused whole', async () => {
  const f = await fixture();

  try {
    const long = (word) => `${word} ${'long rule text '.repeat(8)}`.trim();
    const one = await addCard({ kind: 'lesson', scope: 'global', rule: long('Lesson'), allowUntitled: true }, f.opts);
    const two = await addCard({ kind: 'fact', scope: 'global', rule: long('Fact'), allowUntitled: true }, f.opts);
    const profileDir = join(f.globalDir, 'profiles', 'big');
    const projectMem = join(f.projectDir, '.agents', 'memory');
    await mkdir(profileDir, { recursive: true });
    await mkdir(projectMem, { recursive: true });

    for (const dir of [profileDir, projectMem]) {
      for (const file of ['decisions.md', 'facts.md', 'lessons.md', 'traits.md']) {
        await writeFile(join(dir, file), filler(127 * 1024));
      }
    }

    const title = 'A sixty character title for the size accounting regression.';
    const growth = Buffer.byteLength(`"title":"${title}","for":"${'0'.repeat(12)}",`);
    const files = [
      ...['decisions.md', 'facts.md', 'lessons.md', 'traits.md'].flatMap((file) => [join(profileDir, file), join(projectMem, file)]),
      join(f.globalDir, 'lessons.md'),
      join(f.globalDir, 'facts.md'),
    ];
    let used = 0;

    for (const path of files) {
      used += Buffer.byteLength(await readFile(path, 'utf8'));
    }

    const pad = TOTAL_LIMIT - Math.floor(growth * 1.5) - used;
    await writeFile(join(f.globalDir, 'traits.md'), `# ${'p'.repeat(pad - 3)}\n`);
    const before = await readFile(join(f.globalDir, 'lessons.md'), 'utf8');

    await assert.rejects(
      applyTitles(
        [
          { id: one.card.id, title },
          { id: two.card.id, title },
        ],
        f.opts,
      ),
      /exceed 1048576 bytes in total; no title of this batch was written/,
    );
    assert.equal(await readFile(join(f.globalDir, 'lessons.md'), 'utf8'), before);
    assert.equal((await applyTitles([{ id: one.card.id, title }], f.opts)).applied.length, 1, 'one alone fits');
  } finally {
    await f.cleanup();
  }
});

test('R2-6a compact --undo does not bring back an id that is live in another kind file', async () => {
  const f = await fixture();

  try {
    const id = 'm-eeeeeeee22222222';
    await addCard({ kind: 'lesson', scope: 'global', rule: 'Archived lesson.', id }, f.opts);
    await archiveNow(f, id);
    await addCard({ kind: 'fact', scope: 'global', rule: 'A fact reusing the id.', id }, f.opts);

    const back = await compactMemory({ ...f.opts, scope: 'global', undo: true });
    assert.deepEqual(back.stores[0].skipped, [{ id, reason: 'different-version-present' }]);
    assert.equal((await getCard(id, f.opts)).kind, 'fact');
    assert.equal(countOf(await archiveText(f), id), 1);
  } finally {
    await f.cleanup();
  }
});

test('R2-6b compact --undo keeps archived a copy with the same card line but a different title', async () => {
  const f = await fixture();

  try {
    const card = await addCard({ kind: 'lesson', scope: 'global', rule: 'Same line, other title.', title: 'Archived title' }, f.opts);
    await archiveNow(f, card.card.id);
    const block = (await archiveText(f)).split('\n').filter((line) => line.includes(card.card.id));
    const retitled = block.map((line) => line.replace('Archived title', 'A different title'));
    assert.notDeepEqual(retitled, block);
    await appendFile(join(f.globalDir, 'lessons.md'), `${retitled.join('\n')}\n`);

    const back = await compactMemory({ ...f.opts, scope: 'global', undo: true });
    assert.equal(back.stores[0].reconciled, undefined);
    assert.deepEqual(back.stores[0].skipped, [{ id: card.card.id, reason: 'different-version-present' }]);
    assert.match(await archiveText(f), /Archived title/);
  } finally {
    await f.cleanup();
  }
});

test('R2-7 restore brings back the chosen step without a title when it had none (default target and --to)', async () => {
  const f = await fixture();

  try {
    const rule = `Untitled at first: ${'a long rule that needs a title '.repeat(3)}`.trim();
    const card = await addCard({ kind: 'lesson', scope: 'global', rule, allowUntitled: true }, f.opts);
    assert.equal((await getCard(card.card.id, f.opts)).title, null);

    await setTitle(card.card.id, 'Titled later', f.opts);
    await restoreCard(card.card.id, f.opts);
    assert.equal((await getCard(card.card.id, f.opts)).title, null);

    await setTitle(card.card.id, 'Titled again', f.opts);
    const addStep = (await historyMemory({ ...f.opts, id: card.card.id })).records.find((r) => r.action === 'add');
    await restoreCard(card.card.id, { ...f.opts, to: addStep.seq });
    assert.equal((await getCard(card.card.id, f.opts)).title, null);
  } finally {
    await f.cleanup();
  }
});

test('R2-minor two visible cards sharing one explicit id get different index handles that get resolves', async () => {
  const f = await fixture();

  try {
    const id = 'm-ffffffff33333333';
    await addCard({ kind: 'lesson', scope: 'global', rule: 'Global card with the id.', id }, f.opts);
    await addCard({ kind: 'lesson', scope: 'project', rule: 'Project card with the id.', id }, f.opts);

    const lines = (await contextIndex(f.opts)).text.split('\n').filter((line) => line.includes(id));
    assert.equal(lines.length, 2);
    const handles = lines.map((line) => line.split(' ')[1]);
    assert.notEqual(handles[0], handles[1]);
    assert.ok(handles.every((handle) => handle.startsWith(`${id}@`)));

    const fetched = await getCards(handles, f.opts);
    assert.equal(fetched.length, 2);
    assert.equal(fetched[0].scope, 'global');
    assert.equal(fetched[0].rule, 'Global card with the id.');
    assert.equal(fetched[1].scope, 'project');
    assert.equal(fetched[1].rule, 'Project card with the id.');

    await assert.rejects(() => getCard(`${id}@profile:missing`, f.opts), { code: 'not_found' });
    await assert.rejects(() => getCard(`${id}@`, f.opts), /invalid id/);
    await assert.rejects(() => getCard(id, f.opts), { code: 'ambiguous' });
  } finally {
    await f.cleanup();
  }
});
