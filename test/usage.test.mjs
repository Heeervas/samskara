import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  addCard,
  contextIndex,
  getCard,
  getCards,
  gitSetup,
  healthMemory,
  updateCard,
} from '../src/store.mjs';
import { GRADUATION_COOLDOWN_MS, GRADUATION_MIN_OPENS, readUsage, usagePath } from '../src/usage.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'samsk-usage-'));
  const globalDir = join(root, 'global-mem');
  const agentsDir = join(root, 'agents');
  const projectDir = join(root, 'proj');
  await mkdir(join(projectDir, '.git'), { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await mkdir(globalDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const opts = {
    home: root,
    globalDir,
    agentsDir,
    project: projectDir,
    profile: 'dev',
    createProfile: true,
    allowProject: true,
  };

  return { root, globalDir, agentsDir, projectDir, opts };
}

test('graduationHint fires only on active lessons at 5 opens with a 5-day cooldown and scope-specific text', async (t) => {
  const { globalDir, projectDir, opts } = await fixture(t);
  const globalLesson = (
    await addCard(
      { kind: 'lesson', scope: 'global', title: 'Global lesson', rule: 'Verify schemas before deploy.' },
      opts,
    )
  ).card;
  const profileLesson = (
    await addCard(
      { kind: 'lesson', scope: 'profile', profile: 'dev', title: 'Profile lesson', rule: 'Run focused tests first.' },
      opts,
    )
  ).card;
  const projectLesson = (
    await addCard(
      { kind: 'lesson', scope: 'project', title: 'Project lesson', rule: 'Use the repo wrapper script.' },
      opts,
    )
  ).card;
  const globalFact = (
    await addCard(
      { kind: 'fact', scope: 'global', title: 'Fact card', rule: 'Server timezone is UTC.' },
      opts,
    )
  ).card;

  const baseNow = Date.UTC(2026, 11, 1, 12, 0, 0);
  const beforeIndex = (await contextIndex(opts)).text;
  const beforeLessonsMd = await readFile(join(globalDir, 'lessons.md'), 'utf8');

  // Opens 1..4 produce no hint; duplicates in one batch count once.
  for (let i = 1; i < GRADUATION_MIN_OPENS; i++) {
    const batch = await getCards(
      [globalLesson.id, globalLesson.id, profileLesson.id, projectLesson.id, globalFact.id],
      { ...opts, nowMs: baseNow + i * 1000 },
    );
    assert.equal(batch[0].graduationHint, undefined);
    assert.equal(batch[2].graduationHint, undefined);
    assert.equal(batch[3].graduationHint, undefined);
    assert.equal(batch[4].graduationHint, undefined);
  }

  // Open 5 fires scope-specific graduation hints on active lessons only, never on facts.
  const open5 = await getCards([globalLesson.id, profileLesson.id, projectLesson.id, globalFact.id], {
    ...opts,
    nowMs: baseNow + 10_000,
  });
  assert.match(open5[0].graduationHint ?? '', /ask.*user|asking the user/i);
  assert.match(open5[0].graduationHint ?? '', /global lesson/i);
  assert.match(open5[1].graduationHint ?? '', /\.agents\/skills\//);
  assert.match(open5[1].graduationHint ?? '', /bot's own/i);
  assert.match(open5[2].graduationHint ?? '', /project's \.agents\/skills\//i);
  assert.equal(open5[3].graduationHint, undefined);

  // Within 5-day cooldown: no repeat hint.
  const duringCooldown = await getCard(globalLesson.id, {
    ...opts,
    nowMs: baseNow + 10_000 + GRADUATION_COOLDOWN_MS - 1000,
  });
  assert.equal(duringCooldown.graduationHint, undefined);

  // At/after 5-day cooldown: hint fires again with updated count (7).
  const afterCooldown = await getCard(globalLesson.id, {
    ...opts,
    nowMs: baseNow + 10_000 + GRADUATION_COOLDOWN_MS,
  });
  assert.match(afterCooldown.graduationHint ?? '', /Opened 7 times/);

  // Prompt cache & tracked Markdown invariance: zero changes to index or .md bytes.
  assert.equal((await contextIndex(opts)).text, beforeIndex);
  assert.equal(await readFile(join(globalDir, 'lessons.md'), 'utf8'), beforeLessonsMd);

  // Project usage.jsonl was automatically excluded in .git/info/exclude.
  const exclude = await readFile(join(projectDir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /\/\.agents\/memory\/usage\.jsonl/);

  // Health reports graduationCandidates and gitSetup reports usageIgnore.
  const health = await healthMemory(opts);
  assert.equal(health.usage.graduationCandidates.length, 3);
  assert.equal(health.usage.graduationCandidates[0].id, globalLesson.id);
  assert.equal(health.usage.graduationCandidates[0].opens, 7);

  const setup = await gitSetup(opts);
  assert.ok(setup.usageIgnore === 'present' || setup.usageIgnore === 'added');

  // Archived lessons stop hinting even after cooldown.
  await updateCard(globalLesson.id, { status: 'archived' }, opts);
  const archived = await getCard(globalLesson.id, {
    ...opts,
    nowMs: baseNow + 10_000 + 2 * GRADUATION_COOLDOWN_MS,
  });
  assert.equal(archived.graduationHint, undefined);
});

test('usage telemetry stays safe on symlinks, read-only stores, git negation rules, and shareable-only callers', async (t) => {
  const { root, globalDir, projectDir, opts } = await fixture(t);
  const globalLesson = (
    await addCard(
      { kind: 'lesson', scope: 'global', title: 'Global lesson', rule: 'Check permissions safely.' },
      opts,
    )
  ).card;
  const shareableLesson = (
    await addCard(
      {
        kind: 'lesson',
        scope: 'profile',
        profile: 'dev',
        shareable: true,
        title: 'Shareable lesson',
        rule: 'Shareable profile tip.',
      },
      opts,
    )
  ).card;
  const projectLesson = (
    await addCard(
      { kind: 'lesson', scope: 'project', title: 'Project lesson', rule: 'Respect git ignore negations.' },
      opts,
    )
  ).card;

  // 1. Shareable-only callers never record telemetry or emit hints.
  const shareOpts = { ...opts, onlyShareableProfile: true };
  for (let i = 0; i < GRADUATION_MIN_OPENS + 1; i++) {
    const res = await getCard(shareableLesson.id, { ...shareOpts, nowMs: 1_000_000 + i * 1000 });
    assert.equal(res.graduationHint, undefined);
  }
  assert.equal((await readUsage(join(globalDir, 'profiles', 'dev'))).exists, false);

  // 2. Symlink at usage.jsonl is never followed and never fails getCard.
  const decoy = join(root, 'decoy.txt');
  await writeFile(decoy, 'untouched\n');
  await symlink(decoy, usagePath(globalDir));
  for (let i = 0; i < GRADUATION_MIN_OPENS + 1; i++) {
    const res = await getCard(globalLesson.id, { ...opts, nowMs: 2_000_000 + i * 1000 });
    assert.equal(res.id, globalLesson.id);
    assert.equal(res.graduationHint, undefined);
  }
  assert.equal(await readFile(decoy, 'utf8'), 'untouched\n');

  // 3. Project repo with `!usage.jsonl` negation in .gitignore skips writing rather than dirtying Git.
  await writeFile(join(projectDir, '.gitignore'), '!usage.jsonl\n');
  for (let i = 0; i < GRADUATION_MIN_OPENS + 1; i++) {
    const res = await getCard(projectLesson.id, { ...opts, nowMs: 3_000_000 + i * 1000 });
    assert.equal(res.graduationHint, undefined);
  }
  assert.equal((await readUsage(join(projectDir, '.agents', 'memory'))).exists, false);

  // 4. Read-only store never fails getCard and never spams hints when cooldown cannot persist.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const profileDir = join(globalDir, 'profiles', 'dev');
    // Seed 4 opens before locking directory read-only.
    for (let i = 0; i < GRADUATION_MIN_OPENS - 1; i++) {
      await getCard(shareableLesson.id, { ...opts, nowMs: 4_000_000 + i * 1000 });
    }
    await chmod(usagePath(profileDir), 0o400);
    await chmod(profileDir, 0o500);
    try {
      const ro = await getCard(shareableLesson.id, { ...opts, nowMs: 4_100_000 });
      assert.equal(ro.id, shareableLesson.id);
      assert.equal(ro.graduationHint, undefined);
    } finally {
      await chmod(profileDir, 0o700).catch(() => {});
      await chmod(usagePath(profileDir), 0o600).catch(() => {});
    }
  }
});

test('usage telemetry handles misleading .gitignore suffixes, symlinked globalDir repos, and unterminated tails', async (t) => {
  const { root, projectDir, opts } = await fixture(t);

  // 1. A misleading `.gitignore` entry `logs/usage.jsonl` must still add the exact anchored info/exclude entry.
  const projectLesson = (
    await addCard(
      { kind: 'lesson', scope: 'project', title: 'Suffix check', rule: 'Do not trust suffix-only gitignore.' },
      opts,
    )
  ).card;
  await writeFile(join(projectDir, '.gitignore'), 'logs/usage.jsonl\n');
  await getCard(projectLesson.id, { ...opts, nowMs: 5_000_000 });
  const exclude = await readFile(join(projectDir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^\/\.agents\/memory\/usage\.jsonl$/m);

  // 2. A symlinked globalDir pointing inside another Git repo must exclude usage.jsonl in that target repo.
  const targetRepo = join(root, 'target-repo');
  const realGlobal = join(targetRepo, 'mem');
  const linkedGlobal = join(root, 'linked-global');
  await mkdir(join(targetRepo, '.git'), { recursive: true });
  await mkdir(realGlobal, { recursive: true });
  await symlink(realGlobal, linkedGlobal);
  const linkedOpts = { ...opts, globalDir: linkedGlobal, project: undefined, allowProject: false };
  const realOpts = { ...opts, globalDir: realGlobal, project: undefined, allowProject: false };
  const linkedCard = (
    await addCard(
      { kind: 'lesson', scope: 'global', title: 'Linked global', rule: 'Exclude target checkout.' },
      realOpts,
    )
  ).card;
  await getCard(linkedCard.id, { ...linkedOpts, nowMs: 5_100_000 });
  const targetExclude = await readFile(join(targetRepo, '.git', 'info', 'exclude'), 'utf8');
  assert.match(targetExclude, /^\/mem\/usage\.jsonl$/m);

  // 3. An unterminated trailing line in usage.jsonl does not corrupt the next appended open.
  await writeFile(usagePath(realGlobal), `${JSON.stringify({ t: 'o', id: linkedCard.id, ts: 5_000_000 })}`, 'utf8');
  await getCard(linkedCard.id, { ...linkedOpts, nowMs: 5_200_000 });
  const stats = await readUsage(realGlobal);
  assert.equal(stats.corrupt, 0);
  assert.equal(stats.byId.get(linkedCard.id)?.opens, 2);
});
