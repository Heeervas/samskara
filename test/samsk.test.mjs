import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  addCard,
  contextMemory,
  deleteCard,
  getCard,
  healthMemory,
  importZenith,
  listProfiles,
  searchMemory,
  updateCard,
} from '../src/store.mjs';

const execFileAsync = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/samsk', import.meta.url));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'samsk-test-'));
  const globalDir = join(root, 'global-mem');
  const agentsDir = join(root, 'agents');
  const projectDir = join(root, 'proj');
  await mkdir(join(projectDir, '.git'), { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  await writeFile(join(agentsDir, 'work.md'), '---\nname: work\n---\n');
  await writeFile(join(agentsDir, 'builder.md'), '---\nname: builder\n---\n');
  return {
    root,
    globalDir,
    agentsDir,
    projectDir,
    opts: { globalDir, agentsDir, project: projectDir },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('global -> profile -> project -> file lifecycle, BM25 + regex search, dedup, supersede, and context ordering', async () => {
  const f = await fixture();

  try {
    const g = await addCard(
      {
        kind: 'trait',
        scope: 'global',
        rule: 'Bots are autonomous Hermes-style; use limits instead of approval cards.',
        source: 'user, 2026-11-25',
        always: true,
      },
      f.opts,
    );
    assert.equal(g.created, true);

    const gDup = await addCard(
      {
        kind: 'trait',
        scope: 'global',
        rule: 'Bots are autonomous Hermes-style; use limits instead of approval cards.',
      },
      f.opts,
    );
    assert.equal(gDup.created, false);
    assert.equal(gDup.duplicate, true);
    assert.equal(gDup.card.id, g.card.id);

    const pCoach = await addCard(
      {
        kind: 'lesson',
        scope: 'profile',
        profile: 'Coach',
        rule: 'Keep coaching check-ins concise and action-oriented.',
        source: 'Hermes coach session',
        always: true,
      },
      f.opts,
    );
    assert.equal(pCoach.card.target, 'coach');

    const pWork = await addCard(
      {
        kind: 'lesson',
        scope: 'profile',
        profile: 'work.md',
        rule: 'Never send client emails without explicit approval.',
        always: true,
      },
      f.opts,
    );
    assert.equal(pWork.card.target, 'work');

    const proj = await addCard(
      {
        kind: 'decision',
        scope: 'project',
        rule: 'Use one-session-per-task mental model.',
        links: [g.card.id],
        always: true,
      },
      f.opts,
    );
    const fileCard = await addCard(
      {
        kind: 'fact',
        scope: 'file',
        target: 'src/server/app.ts',
        rule: 'PocketApp owns McpManager lifecycle.',
      },
      f.opts,
    );
    assert.equal(fileCard.card.target, 'src/server/app.ts');

    const ctxCoach = await contextMemory({ ...f.opts, profile: 'coach', budget: 1500 });
    assert.match(ctxCoach.text, /global/);
    assert.match(ctxCoach.text, /profile:coach/);
    assert.match(ctxCoach.text, /project/);
    assert.doesNotMatch(ctxCoach.text, /client emails/);
    assert.ok(ctxCoach.text.indexOf('[global]') < ctxCoach.text.indexOf('[profile:coach]'));
    assert.ok(ctxCoach.text.indexOf('[profile:coach]') < ctxCoach.text.indexOf('[project]'));

    // Multi-term BM25 search with words out of order
    const bm25 = await searchMemory('cards hermes approval', { ...f.opts, profile: 'coach' });
    assert.equal(bm25.mode, 'bm25');
    assert.equal(bm25.results[0].id, g.card.id);
    assert.ok(bm25.results[0].reasons.includes('all-terms'));
    assert.equal(bm25.results[0].neighbours[0].id, proj.card.id);

    // Explicit regex mode
    const rx = await searchMemory('hermes.*approval', { ...f.opts, profile: 'coach', regex: true });
    assert.equal(rx.mode, 'regex');
    assert.equal(rx.total, 1);
    assert.equal(rx.results[0].id, g.card.id);

    // Supersede
    const proj2 = await addCard(
      {
        kind: 'decision',
        scope: 'project',
        rule: 'Use one-session-per-task and keep routines out of Sessions.',
        always: true,
      },
      f.opts,
    );
    const upd = await updateCard(proj.card.id, { supersededBy: proj2.card.id }, { ...f.opts, profile: 'coach' });
    assert.equal(upd.card.status, `superseded:${proj2.card.id}`);
    assert.equal((await getCard(proj.card.id, f.opts)).status, `superseded:${proj2.card.id}`);

    const profs = await listProfiles(f.opts);
    assert.deepEqual(
      profs.profiles.map((p) => p.slug),
      ['builder', 'coach', 'work'],
    );

    const h = await healthMemory({ ...f.opts, profile: 'coach' });
    assert.equal(h.malformed.length, 0);
    assert.equal(h.brokenLinks.length, 0);
    assert.equal(h.exactDuplicates.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('stale facts (>30 days) flagged in health and context', async () => {
  const f = await fixture();

  try {
    await addCard(
      {
        kind: 'fact',
        scope: 'global',
        date: '2026-09-01',
        rule: 'Old server IP was 10.0.0.5.',
        always: true,
      },
      f.opts,
    );
    const nowMs = Date.parse('2026-11-25T12:00:00Z');
    const h = await healthMemory({ ...f.opts, nowMs, staleDays: 30 });
    assert.equal(h.staleFacts.length, 1);
    assert.ok(h.staleFacts[0].ageDays >= 80);

    const ctx = await contextMemory({ ...f.opts, nowMs, staleDays: 30 });
    assert.equal(ctx.staleFacts, 1);
    assert.match(ctx.text, /2026-09-01, \d+d — verify/);
  } finally {
    await f.cleanup();
  }
});

test('importZenith preserves Zenith card IDs and skips duplicates', async () => {
  const f = await fixture();

  try {
    await mkdir(join(f.projectDir, '.zenith', 'memory'), { recursive: true });
    await writeFile(
      join(f.projectDir, '.zenith', 'memory', 'decisions.md'),
      '- m-2ee56f69220dcfbc | decision | project | active | 2026-11-24 | Evals follow Zenith design. | src:user\n' +
        '<!-- memory-receipt:2ee56f69220dcfbcc68d501999a7038852fc9b8e2011373d101dbd84a09c81f2 m-2ee56f69220dcfbc -->\n',
    );

    const first = await importZenith(f.opts);
    assert.deepEqual(first.imported, ['m-2ee56f69220dcfbc']);

    const second = await importZenith(f.opts);
    assert.deepEqual(second.imported, []);
    assert.equal(second.skipped[0].reason, 'duplicate');

    await writeFile(
      join(f.projectDir, '.zenith', 'memory', 'lessons.md'),
      `- m-3aa56f69220dcfbd | lesson | project | active | 2026-11-24 | ${'Long Zenith rule '.repeat(6).trim()} | src:user\n`,
    );
    const third = await importZenith(f.opts);
    assert.deepEqual(third.imported, ['m-3aa56f69220dcfbd']);
  } finally {
    await f.cleanup();
  }
});

test('settings from when the tool was called engram still apply, and either name can switch projects off', async () => {
  const root = await mkdtemp(join(tmpdir(), 'samsk-legacy-env-'));
  const run = (args, env) =>
    execFileAsync(process.execPath, [BIN, ...args], { cwd: root, env: { PATH: process.env.PATH, HOME: root, ...env } });
  const addTo = (scope) => ['add', '--kind', 'lesson', '--scope', scope, '--rule', `A ${scope} rule.`];

  try {
    await mkdir(join(root, '.git'));
    const { stdout } = await run(addTo('global'), { ENGRAM_GLOBAL_DIR: join(root, 'old-setting') });
    assert.ok(stdout.includes(join(root, 'old-setting', 'lessons.md')));

    for (const env of [
      { ENGRAM_ALLOW_PROJECT: '0', SAMSK_ALLOW_PROJECT: '1' },
      { SAMSK_ALLOW_PROJECT: '0', ENGRAM_ALLOW_PROJECT: '1' },
    ]) {
      await assert.rejects(run(addTo('project'), env), /disabled in this runtime/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI smoke test respects HERMES_PROFILE env var', async () => {
  const f = await fixture();

  try {
    const env = {
      ...process.env,
      SAMSK_GLOBAL_DIR: f.globalDir,
      SAMSK_AGENTS_DIR: f.agentsDir,
      HERMES_PROFILE: 'default',
    };

    const add = await execFileAsync(
      process.execPath,
      [BIN, 'add', '--kind', 'lesson', '--scope', 'profile', '--rule', 'Hermes default profile rule.', '--always'],
      { cwd: f.projectDir, env },
    );
    assert.match(add.stdout, /Added m-/);

    const ctx = await execFileAsync(process.execPath, [BIN, 'context'], { cwd: f.projectDir, env });
    assert.match(ctx.stdout, /Samskara memory index/);
    assert.match(ctx.stdout, /## profile:default/);
    assert.match(ctx.stdout, /\* m-[0-9a-f]{8} Hermes default profile rule\./);

    const ctxFull = await execFileAsync(process.execPath, [BIN, 'context', '--full'], { cwd: f.projectDir, env });
    assert.match(ctxFull.stdout, /\[profile:default\]/);
    assert.match(ctxFull.stdout, /Hermes default profile rule\./);
  } finally {
    await f.cleanup();
  }
});

test('CLI search accepts positional words or --query, but not both', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);

  const run = (...args) => execFileAsync(process.execPath, [BIN, 'search', '--json', ...args], {
    cwd: f.projectDir,
    env: { ...process.env, SAMSK_GLOBAL_DIR: f.globalDir, SAMSK_AGENTS_DIR: f.agentsDir },
  });

  for (const args of [['two', 'words'], ['--query', 'two words']]) {
    const { stdout } = await run(...args);
    assert.equal(JSON.parse(stdout).query, 'two words');
  }

  await assert.rejects(run('two', '--query', 'words'), { code: 1, stderr: /either.*positional.*--query/ });
});

test('CLI --version and -v print the Samskara version', async () => {
  for (const flag of ['--version', '-v']) {
    const { stdout } = await execFileAsync(process.execPath, [BIN, flag]);
    assert.equal(stdout, 'samsk 0.3.0\n');
  }
});

test('CLI command help and validation errors share the exact add usage', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);

  const run = (...args) => execFileAsync(process.execPath, [BIN, 'add', ...args], {
    cwd: f.projectDir,
    env: { ...process.env, SAMSK_GLOBAL_DIR: f.globalDir, SAMSK_AGENTS_DIR: f.agentsDir },
  });
  const usage = 'samsk add --kind <decision|fact|lesson|trait> --scope <global|profile|project|file> [--profile <slug>] --rule "..." [--source "..."] [--always]';

  for (const flag of ['--help', '-h']) {
    const { stdout } = await run(flag);
    assert.ok(stdout.split('\n').includes(usage));
    assert.match(stdout, /^Example: samsk add .*--rule /m);
    assert.doesNotMatch(stdout, /samsk search/);
  }

  for (const [args, message] of [
    [['--bogus', '...'], 'unknown flag: --bogus'],
    [['--query', 'two words'], 'unknown flag: --query'],
    [['--kind', 'lesson', '--scope', 'global'], 'missing required flag: --rule'],
    [['--kind', 'lesson', '--scope', 'global', '--rule', '--title'], 'missing value for --rule'],
  ]) {
    await assert.rejects(run(...args), {
      code: 1,
      stderr: `samsk: ${message}\n${usage}\n`,
    });
  }
});

test('samsk mcp stdio JSON-RPC server enforces SAMSK_ALLOW_PROJECT=0 and executes tools', async () => {
  const f = await fixture();

  try {
    const child = spawn(process.execPath, [BIN, 'mcp'], {
      cwd: f.projectDir,
      env: {
        ...process.env,
        SAMSK_GLOBAL_DIR: f.globalDir,
        SAMSK_AGENTS_DIR: f.agentsDir,
        SAMSK_ALLOW_PROJECT: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'samsk_add',
          arguments: { kind: 'lesson', scope: 'global', rule: 'MCP server global card works.', always: true },
        },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'samsk_add',
          arguments: { kind: 'lesson', scope: 'project', rule: 'Should be refused in hub mode.' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'samsk_search', arguments: { query: 'works global mcp' } },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'samsk_context', arguments: {} },
      },
    ];

    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();

    const chunks = [];
    for await (const chunk of child.stdout) {
      chunks.push(chunk);
    }

    const lines = Buffer.concat(chunks)
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

    assert.equal(lines.length, 6);
    assert.deepEqual(lines[0].result.serverInfo, { name: 'samsk', version: '0.3.0' });
    assert.equal(lines[1].result.tools.length, 7);

    const added = JSON.parse(lines[2].result.content[0].text);
    assert.equal(added.created, true);

    // Project scope refused when SAMSK_ALLOW_PROJECT=0
    assert.equal(lines[3].result.isError, true);
    assert.match(lines[3].result.content[0].text, /SAMSK_ALLOW_PROJECT=0/);

    const searched = JSON.parse(lines[4].result.content[0].text);
    assert.equal(searched.total, 1);
    assert.equal(searched.results[0].id, added.card.id);

    assert.match(lines[5].result.content[0].text, /Samskara memory index/);
    assert.match(lines[5].result.content[0].text, /MCP server global card works\./);
  } finally {
    await f.cleanup();
  }
});

test('contextMemory keeps always cards in authority order and ranks non-always cards project > profile > global > file', async () => {
  const f = await fixture();

  try {
    await addCard(
      {
        kind: 'trait',
        scope: 'global',
        rule: 'Global always rule stays first.',
        always: true,
      },
      f.opts,
    );
    await addCard(
      {
        kind: 'lesson',
        scope: 'profile',
        profile: 'builder',
        rule: 'Builder always rule follows global always.',
        always: true,
      },
      f.opts,
    );
    await addCard(
      {
        kind: 'lesson',
        scope: 'global',
        title: 'Global non-always filler card',
        rule: 'Global non-always filler card that is long enough to be pushed out under tight budget.',
      },
      f.opts,
    );
    await addCard(
      {
        kind: 'fact',
        scope: 'profile',
        profile: 'builder',
        rule: 'Builder profile upload card must outrank non-always global filler.',
      },
      f.opts,
    );
    await addCard(
      {
        kind: 'decision',
        scope: 'project',
        rule: 'Project decision outranks profile and global non-always cards.',
      },
      f.opts,
    );
    await addCard(
      {
        kind: 'fact',
        scope: 'file',
        target: 'src/index.ts',
        rule: 'File-level note stays behind global non-always cards.',
      },
      f.opts,
    );

    const ctx = await contextMemory({ ...f.opts, profile: 'builder', budget: 1500 });
    const gAlways = ctx.text.indexOf('Global always rule stays first.');
    const pAlways = ctx.text.indexOf('Builder always rule follows global always.');
    const proj = ctx.text.indexOf('Project decision outranks profile and global non-always cards.');
    const prof = ctx.text.indexOf('Builder profile upload card must outrank non-always global filler.');
    const glob = ctx.text.indexOf('Global non-always filler card');
    const fileNote = ctx.text.indexOf('File-level note stays behind global non-always cards.');

    assert.ok(gAlways > 0 && pAlways > gAlways);
    assert.ok(proj > pAlways);
    assert.ok(prof > proj);
    assert.ok(glob > prof);
    assert.ok(fileNote > glob);
  } finally {
    await f.cleanup();
  }
});

test('updateCard enforces exact writable scope and FILE_BYTES cap before atomic rename', async () => {
  const f = await fixture();

  try {
    const g = await addCard(
      { kind: 'fact', scope: 'global', rule: 'Global card protected from profile-scoped update.' },
      f.opts,
    );
    const p = await addCard(
      { kind: 'fact', scope: 'profile', profile: 'builder', rule: 'Builder card updatable within builder scope.' },
      f.opts,
    );
    const w = await addCard(
      { kind: 'fact', scope: 'profile', profile: 'work', rule: 'Work card protected from builder scope.' },
      f.opts,
    );

    // Updating a global card or another profile's card with scope=profile & profile=builder fails cleanly.
    await assert.rejects(
      () => updateCard(g.card.id, { rule: 'mutated' }, { ...f.opts, scope: 'profile', profile: 'builder' }),
      /outside scope profile:builder/,
    );
    await assert.rejects(
      () => updateCard(w.card.id, { rule: 'mutated' }, { ...f.opts, scope: 'profile', profile: 'builder' }),
      /outside scope profile:builder/,
    );

    // Updating the matching profile card succeeds.
    const ok = await updateCard(
      p.card.id,
      { rule: 'Builder card updated cleanly.' },
      { ...f.opts, scope: 'profile', profile: 'builder' },
    );
    assert.equal(ok.updated, true);
    assert.equal(ok.card.rule, 'Builder card updated cleanly.');

    // Expanding a card past FILE_BYTES (128 KiB) is rejected before replacing the file.
    const padFile = p.path;
    const existing = await (await import('node:fs/promises')).readFile(padFile, 'utf8');
    const padBytes = 128 * 1024 - Buffer.byteLength(existing, 'utf8') - 40;
    await writeFile(padFile, `${existing}# ${'x'.repeat(padBytes)}\n`);
    await assert.rejects(
      () => updateCard(p.card.id, { rule: 'R'.repeat(400) }, { ...f.opts, scope: 'profile', profile: 'builder' }),
      /would exceed/,
    );
  } finally {
    await f.cleanup();
  }
});

test('onlyShareableProfile never opens global/project files and strips cross-scope links', async () => {
  const f = await fixture();

  try {
    const g = await addCard(
      { kind: 'fact', scope: 'global', rule: 'PRIVATE_GLOBAL_SECRET' },
      f.opts,
    );
    const priv = await addCard(
      { kind: 'fact', scope: 'profile', profile: 'builder', rule: 'PRIVATE_PROFILE_SECRET' },
      f.opts,
    );
    const pub = await addCard(
      {
        kind: 'fact',
        scope: 'profile',
        profile: 'builder',
        rule: 'PUBLIC_SHAREABLE_RULE',
        shareable: true,
        links: [g.card.id, priv.card.id],
      },
      f.opts,
    );
    assert.equal(pub.card.shareable, true);

    // Corrupt global and project files so opening them would throw (beyond the 4 MiB hard read limit).
    await writeFile(g.path, 'X'.repeat(5 * 1024 * 1024));
    await mkdir(join(f.projectDir, '.agents', 'memory'), { recursive: true });
    await writeFile(join(f.projectDir, '.agents', 'memory', 'facts.md'), 'Y'.repeat(5 * 1024 * 1024));

    // Normal context fails because the global file exceeds the hard read limit; restricted mode succeeds without opening global/project.
    await assert.rejects(() => contextMemory({ ...f.opts, profile: 'builder' }), /<= 4194304/);

    const { stdout } = await execFileAsync(process.execPath, [
      BIN,
      'context',
      '--profile',
      'builder',
      '--global-dir',
      f.globalDir,
      '--project',
      f.projectDir,
      '--only-shareable-profile',
      '--json',
    ]);
    const parsed = JSON.parse(stdout);

    assert.equal(parsed.included, 1);
    assert.equal(parsed.scopes.global, null);
    assert.equal(parsed.scopes.project, null);
    assert.equal(parsed.scopes.profile, 'builder');
    assert.equal(parsed.cards[0].id, pub.card.id);
    assert.deepEqual(parsed.cards[0].links, []);
    assert.ok(parsed.text.includes('PUBLIC_SHAREABLE_RULE'));
    assert.equal(parsed.text.includes('PRIVATE_GLOBAL_SECRET'), false);
    assert.equal(parsed.text.includes('PRIVATE_PROFILE_SECRET'), false);
  } finally {
    await f.cleanup();
  }
});

test('archive -> re-add rejects duplicate id and updateCard re-indexes locked file by exact scope', async () => {
  const f = await fixture();

  try {
    const added = await addCard(
      { kind: 'lesson', scope: 'profile', profile: 'builder', rule: 'Archive then re-add guard.' },
      f.opts,
    );
    await updateCard(added.card.id, { status: 'archived' }, { ...f.opts, scope: 'profile', profile: 'builder' });
    await assert.rejects(
      () =>
        addCard(
          { kind: 'lesson', scope: 'profile', profile: 'builder', rule: 'Archive then re-add guard.' },
          f.opts,
        ),
      /already exists with status archived/,
    );

    // Prepend a misplaced global row with the same ID into builder's profile file; update must rewrite the valid profile row.
    const raw = await (await import('node:fs/promises')).readFile(added.path, 'utf8');
    const bogus = `- ${added.card.id} | lesson | global | active | 2026-11-30 | Misplaced row.\n`;
    await writeFile(added.path, `${bogus}${raw}`);
    const restored = await updateCard(
      added.card.id,
      { status: 'active', rule: 'Restored valid profile row.' },
      { ...f.opts, scope: 'profile', profile: 'builder' },
    );
    assert.equal(restored.card.scope, 'profile');
    assert.equal(restored.card.rule, 'Restored valid profile row.');
    const after = await (await import('node:fs/promises')).readFile(added.path, 'utf8');
    assert.ok(after.includes('Misplaced row.'));
    assert.ok(after.includes('Restored valid profile row.'));
  } finally {
    await f.cleanup();
  }
});

test('deleteCard removes card and own receipt in exact scope, project scope included, and preserves foreign receipts', async () => {
  const f = await fixture();

  try {
    const keep = await addCard(
      { kind: 'fact', scope: 'global', rule: 'Sibling global card stays intact.' },
      f.opts,
    );
    const victim = await addCard(
      { kind: 'fact', scope: 'global', rule: 'Temporary global card to delete.' },
      f.opts,
    );
    const proj = await addCard(
      { kind: 'fact', scope: 'project', rule: 'Project card can be hard deleted since history records it.' },
      f.opts,
    );

    await assert.rejects(
      () => deleteCard(victim.card.id, { ...f.opts, scope: 'profile', profile: 'builder' }),
      /outside scope profile:builder/,
    );
    await assert.rejects(
      () => deleteCard(proj.card.id, { ...f.opts, scope: 'nowhere' }),
      /invalid scope: nowhere/,
    );
    await assert.rejects(
      () => deleteCard(proj.card.id, { ...f.opts, scope: 'global' }),
      /outside scope global/,
    );
    assert.equal((await deleteCard(proj.card.id, { ...f.opts, scope: 'project' })).deleted, true);
    await assert.rejects(
      () => deleteCard(proj.card.id, f.opts),
      /unknown id/,
    );

    // Replace victim's receipt with a misplaced receipt belonging to keep: delete must preserve keep's receipt.
    const { readFile } = await import('node:fs/promises');
    const foreignReceipt = `<!-- memory-receipt:${'a'.repeat(64)} ${keep.card.id} -->`;
    const before = await readFile(victim.path, 'utf8');
    const replaced = before.replace(new RegExp(`<!-- memory-receipt:[a-f0-9]{64} ${victim.card.id} -->`), foreignReceipt);
    await writeFile(victim.path, replaced);

    const res = await deleteCard(victim.card.id, { ...f.opts, scope: 'global' });
    assert.equal(res.deleted, true);
    assert.equal(res.id, victim.card.id);
    assert.equal(res.scope, 'global');

    const after = await readFile(victim.path, 'utf8');
    assert.ok(after.includes(foreignReceipt), 'adjacent receipt for another card must survive');

    const remaining = await searchMemory('card', { ...f.opts, scope: 'global', all: true });
    assert.equal(remaining.total, 1);
    assert.equal(remaining.results[0].id, keep.card.id);
  } finally {
    await f.cleanup();
  }
});

test('contextMemory emits explicit warning and omittedByScope breakdown when cards exceed budget', async () => {
  const f = await fixture();

  try {
    await addCard(
      {
        kind: 'trait',
        scope: 'global',
        always: true,
        rule: 'Always-injected global rule that consumes part of the small context budget.',
      },
      f.opts,
    );
    await addCard(
      {
        kind: 'decision',
        scope: 'project',
        rule: 'Project decision one with enough text to help fill a tight 180-token budget.',
      },
      f.opts,
    );
    await addCard(
      {
        kind: 'decision',
        scope: 'global',
        rule: 'Global non-always decision that gets omitted when the context budget is tight.',
      },
      f.opts,
    );

    const ctx = await contextMemory({ ...f.opts, budget: 180 });
    assert.ok(ctx.omitted >= 1, 'expected at least one omitted card');
    assert.equal(ctx.omittedByScope.global, 1);
    assert.ok(ctx.warning?.includes('WARNING:'));
    assert.ok(ctx.warning?.includes('global: 1'));
    assert.ok(ctx.text.includes('WARNING:'));
    assert.ok(ctx.tokens <= 180, `tokens (${ctx.tokens}) must stay within budget`);

    const wide = await contextMemory({ ...f.opts, budget: 2000 });
    assert.equal(wide.omitted, 0);
    assert.equal(wide.warning, undefined);
    assert.deepEqual(wide.omittedByScope, { global: 0, profile: 0, project: 0, file: 0 });
  } finally {
    await f.cleanup();
  }
});
