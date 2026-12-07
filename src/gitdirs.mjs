/**
 * Reads Git's on-disk layout without spawning git: where a checkout keeps its
 * Git directory, and how to keep a local file out of Git through info/exclude.
 *
 * A `.git` file is data that anyone who can write the checkout controls, so its
 * pointers are only followed after `readGitLayout` has verified them.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

async function statOrNull(path) {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

async function readTextOrNull(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** Git's pointer files (`.git`, `commondir`, `gitdir`) hold one path; anything larger is not one. */
const POINTER_FILE_BYTES = 4096;

/**
 * A pointer file's text, or null: read only when it is a regular file (not a
 * symlink, never followed) of at most POINTER_FILE_BYTES, and, when a
 * confinement root is set, only when its canonical path lies inside it.
 */
async function readPointerFile(path, confinementRoot) {
  if (!(await insideConfinement(path, confinementRoot))) {
    return null;
  }

  const st = await statOrNull(path);

  if (!st?.isFile() || st.size > POINTER_FILE_BYTES) {
    return null;
  }

  let handle;

  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buffer = Buffer.alloc(POINTER_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);

    return bytesRead > POINTER_FILE_BYTES ? null : buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function realOrNull(path) {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

function isInside(parent, child) {
  const rel = relative(parent, child);

  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Nearest ancestor (or the folder itself) that holds a `.git` entry. Read-only use. */
export async function findCheckoutRoot(startDir) {
  let current = resolve(startDir);

  while (true) {
    if (await statOrNull(join(current, '.git'))) {
      return current;
    }

    const parent = dirname(current);

    if (parent === current) {
      return undefined;
    }

    current = parent;
  }
}

/**
 * A linked worktree is trusted only when both sides agree: its `.git` file
 * names a folder under `<common>/worktrees/`, the common directory is a real
 * directory called `.git`, and that folder's `gitdir` file points back at this
 * worktree's `.git` file.
 */
async function linkedLayout(dotGit, rawGitDir, rawCommonDir, confinementRoot) {
  // Every comparison is made on real (canonical) paths, never on the text of the pointers.
  const gitDir = (await realOrNull(rawGitDir)) ?? rawGitDir;
  const commonDir = (await realOrNull(rawCommonDir)) ?? rawCommonDir;

  if (!(await insideConfinement(commonDir, confinementRoot))) {
    return { kind: 'linked', gitDir, commonDir, mainRoot: dirname(commonDir), trusted: false };
  }

  const commonStat = await statOrNull(commonDir);
  const backPointer = ((await readPointerFile(join(gitDir, 'gitdir'), confinementRoot)) ?? '').trim();
  const pointsBack =
    backPointer !== '' && (await realOrNull(resolve(gitDir, backPointer))) === (await realOrNull(dotGit));
  const adminParts = relative(commonDir, gitDir).split(sep);
  const trusted =
    basename(commonDir) === '.git' &&
    Boolean(commonStat?.isDirectory()) &&
    adminParts.length === 2 &&
    adminParts[0] === 'worktrees' &&
    pointsBack;

  return { kind: 'linked', gitDir, commonDir, mainRoot: dirname(commonDir), trusted };
}

/** True when no confinement root is given, or the real path of `path` lies inside the real root. */
export async function insideConfinement(path, confinementRoot) {
  if (!confinementRoot) {
    return true;
  }

  const root = (await realOrNull(confinementRoot)) ?? resolve(confinementRoot);
  const real = (await realOrNull(path)) ?? resolve(path);
  const rel = relative(root, real);

  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * kind 'main': `.git` is a real directory. kind 'linked': `.git` is a file
 * whose Git directory has a `commondir` (a linked worktree). kind 'other':
 * `.git` is a file without `commondir` (submodule or separate Git directory),
 * or a symlink. Only `trusted` layouts may be written to or redirected through.
 * With `confinementRoot`, nothing the `.git` file points to is read outside
 * it: a Git directory outside the root makes the layout untrusted before its
 * contents are looked at.
 */
export async function readGitLayout(root, confinementRoot) {
  const dotGit = join(resolve(root), '.git');
  const st = await statOrNull(dotGit);

  if (!st) {
    return undefined;
  }

  if (st.isDirectory()) {
    return { kind: 'main', gitDir: dotGit, commonDir: dotGit, mainRoot: dirname(dotGit), trusted: true };
  }

  if (!st.isFile()) {
    return { kind: 'other', trusted: false };
  }

  // The checkout's own `.git` file is where the caller already is; what it points to is checked before it is read.
  const pointer = /^gitdir:\s*(.+)$/m.exec((await readPointerFile(dotGit)) ?? '');

  if (!pointer) {
    return { kind: 'other', trusted: false };
  }

  const gitDir = resolve(dirname(dotGit), pointer[1].trim());

  if (!(await insideConfinement(gitDir, confinementRoot))) {
    return { kind: 'other', gitDir, commonDir: gitDir, trusted: false };
  }

  const common = ((await readPointerFile(join(gitDir, 'commondir'), confinementRoot)) ?? '').trim();

  if (!common) {
    return { kind: 'other', gitDir, commonDir: gitDir, trusted: false };
  }

  return await linkedLayout(dotGit, gitDir, resolve(gitDir, common), confinementRoot);
}

function excludeLineFor(root, filePath) {
  return `/${relative(root, filePath).split(sep).join('/')}`;
}

async function readNoFollow(path) {
  let handle;

  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

    return await handle.readFile('utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return '';
    }

    throw error;
  } finally {
    await handle?.close();
  }
}

async function appendNoFollow(path, text) {
  const handle = await open(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o644,
  );

  try {
    await handle.appendFile(text, 'utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Adds the file to the local exclude list of the checkout rooted at
 * `checkoutRoot` (the folder the caller already knows holds `.git`; nothing
 * above it is consulted). Returns 'no-git', 'unsupported' (layout not
 * trusted, or its Git directory lies outside `confinementRoot`), 'present',
 * 'added' or 'failed'; never throws.
 */
export async function ensureLocallyIgnored(filePath, checkoutRoot, confinementRoot) {
  try {
    const root = resolve(checkoutRoot);

    if (!isInside(root, resolve(filePath))) {
      return 'failed';
    }

    const layout = await readGitLayout(root, confinementRoot);

    if (!layout) {
      return 'no-git';
    }

    if (!layout.trusted || !(await insideConfinement(layout.commonDir, confinementRoot))) {
      return 'unsupported';
    }

    const infoDir = join(layout.commonDir, 'info');
    const infoStat = await statOrNull(infoDir);

    if (infoStat && !infoStat.isDirectory()) {
      return 'failed';
    }

    if (!infoStat) {
      await mkdir(infoDir);
    }

    const excludePath = join(infoDir, 'exclude');
    const line = excludeLineFor(root, resolve(filePath));
    const existing = await readNoFollow(excludePath);

    if (existing.split('\n').some((entry) => entry.trim() === line)) {
      return 'present';
    }

    await appendNoFollow(excludePath, `${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`);

    return 'added';
  } catch {
    return 'failed';
  }
}

/**
 * What one .gitignore says about the file: 'reincluded' when a negation
 * (`!…`) could match it (Git then keeps it whatever info/exclude says),
 * 'covered' when a pattern ends with its name, else undefined.
 */
async function ignoreFileVerdict(dir, filePath) {
  const text = await readTextOrNull(join(dir, '.gitignore'));
  const patterns = (text ?? '').split('\n').map((entry) => entry.trim()).filter((entry) => entry && !entry.startsWith('#'));
  const fileName = basename(filePath);

  if (patterns.some((pattern) => pattern.startsWith('!') && negationCouldMatch(pattern.slice(1), dir, filePath))) {
    return 'reincluded';
  }

  return patterns.some((pattern) => pattern.endsWith(fileName)) ? 'covered' : undefined;
}

/** Conservative: a negation with a wildcard, the file name, or a leading folder of the path could match. */
function negationCouldMatch(pattern, dir, filePath) {
  const cleaned = pattern.replace(/^\//, '').replace(/\/$/, '');
  const relPath = relative(dir, filePath).split(sep).join('/');

  return /[*?[]/.test(cleaned) || cleaned.endsWith(basename(filePath)) || relPath.startsWith(`${cleaned}/`);
}

async function excludeListed(layout, root, filePath, confinementRoot) {
  if (!layout.trusted || !(await insideConfinement(layout.commonDir, confinementRoot))) {
    return false;
  }

  const excludeText = (await readTextOrNull(join(layout.commonDir, 'info', 'exclude'))) ?? '';
  const line = excludeLineFor(root, filePath);

  return excludeText.split('\n').some((entry) => entry.trim() === line);
}

/**
 * Read-only, textual check (no git process): 'no-git', 'ignored',
 * 'not-ignored' or 'unverified' (a .gitignore negation could re-include the
 * file, which beats info/exclude). Looks at every .gitignore between the file
 * and the checkout root, and at the exact local exclude line. Without
 * `checkoutRoot` the nearest ancestor holding `.git` is used.
 */
export async function localIgnoreState(filePath, checkoutRoot, confinementRoot) {
  const root = checkoutRoot ? resolve(checkoutRoot) : await findCheckoutRoot(dirname(filePath));
  const layout = root ? await readGitLayout(root, confinementRoot) : undefined;

  if (!root || !layout) {
    return 'no-git';
  }

  let covered = await excludeListed(layout, root, filePath, confinementRoot);
  let current = dirname(filePath);

  while (isInside(root, current) || current === root) {
    const verdict = await ignoreFileVerdict(current, filePath);

    if (verdict === 'reincluded') {
      return 'unverified';
    }

    covered = covered || verdict === 'covered';

    if (current === root) {
      break;
    }

    current = dirname(current);
  }

  return covered ? 'ignored' : 'not-ignored';
}
