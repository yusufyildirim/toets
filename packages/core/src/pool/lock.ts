import { createHash, randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ToetsError, packageDocsLink } from '../errors.js';
import { sleep, throwIfAborted } from '../process/abort.js';
import { isProcessAlive } from './state.js';

/**
 * Cross-process locks on the local file system, safe by construction:
 *
 * - A lock is a file holding its owner (`pid` and a token unique to this hold), created with
 *   its content in one atomic step (hard link of a written temp file). It is never seen empty
 *   or half written.
 * - Only {@link removeHold} removes a lock file, and only the hold it was asked to remove
 *   (matched by token). Removals of one hold are serialized by a guard file named after that
 *   token, so a contender can never remove a lock somebody else took in the meantime, and a
 *   release never removes a lock that was taken over.
 * - A lock is taken over only when its owner process is gone (or, with `staleMs`, it is older
 *   than that). A missing lock is free, never "stale".
 */

/** A lock file whose content cannot be read is abandoned once it is older than this. */
const UNREADABLE_STALE_MS = 10_000;

interface Owner {
  /** `undefined` when the lock file could not be parsed. */
  readonly pid: number | undefined;
  readonly token: string;
}

/** One hold of a lock taken with {@link tryLock}. */
export interface FileLock {
  readonly path: string;
  /** Unique to this hold: tells it apart from earlier and later holds of the same lock. */
  readonly token: string;
  /**
   * Releases the lock when this hold still owns it; a lock that was taken over meanwhile (its
   * `staleMs` passed) is left to its new owner. Calling it again does nothing.
   */
  release(): Promise<void>;
}

/**
 * Takes a cross-process lock (a file at `path`) without waiting. Resolves `undefined` when a
 * live process holds it. A lock whose owner process is gone, or (with `staleMs`) that is older
 * than that, is taken over.
 */
export async function tryLock(
  path: string,
  opts: { readonly staleMs?: number } = {},
): Promise<FileLock | undefined> {
  await mkdir(dirname(path), { recursive: true });
  const owner: Owner = { pid: process.pid, token: newToken() };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await createExclusive(path, owner)) return hold(path, owner.token);
    const current = await readOwner(path);
    // Released in the meantime: try again.
    if (!current) continue;
    if (!(await isStale(path, current, opts.staleMs))) return undefined;
    // Removes exactly the stale hold we saw; when another contender got there first, the
    // next attempt finds the lock free or taken by a live owner.
    await removeHold(path, current.token);
  }
  return undefined;
}

/**
 * Runs `fn` while holding a cross-process lock, waiting for it up to `timeoutMs` (default 15
 * minutes). Playwright workers are separate processes, so one-time device setup (creating an
 * AVD, its clean snapshot, a simulator) is serialized on disk. A hold older than `staleMs`
 * (default 20 minutes) is taken over. Throws `DEVICE_LOCK_TIMEOUT` when the wait times out.
 * `signal` aborts the wait (with the abort reason); `fn` gets it too.
 */
export async function withFileLock<T>(
  path: string,
  fn: (signal: AbortSignal | undefined) => Promise<T>,
  opts: { timeoutMs?: number; staleMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const staleMs = opts.staleMs ?? 20 * 60_000;
  const deadline = Date.now() + timeoutMs;
  let lock: FileLock | undefined;
  throwIfAborted(opts.signal);
  while (!(lock = await tryLock(path, { staleMs }))) {
    if (Date.now() > deadline) {
      const owner = await readOwner(path);
      throw new ToetsError(
        'DEVICE_LOCK_TIMEOUT',
        `Timed out after ${timeoutMs}ms waiting for the lock ${path}${owner?.pid ? ` (held by process ${owner.pid})` : ''}.`,
        {
          hint: 'Another toets process is setting up the same device (creating an emulator image, a snapshot or a simulator). Let it finish or stop it; a lock whose process is gone is taken over automatically.',
          docs: packageDocsLink('test', 'devices'),
        },
      );
    }
    await sleep(opts.pollMs ?? 500, opts.signal);
  }
  try {
    throwIfAborted(opts.signal);
    return await fn(opts.signal);
  } finally {
    await lock.release();
  }
}

function hold(path: string, token: string): FileLock {
  let released: Promise<void> | undefined;
  return {
    path,
    token,
    release: () => (released ??= removeHold(path, token).then(() => {})),
  };
}

/**
 * Removes the lock at `path` if it is the hold `token`. Concurrent removals of one hold are
 * serialized by a guard (itself a lock, named after the token): while the guard is held the
 * lock file can only be that hold (its owner is the guard holder or gone, and nobody can
 * create a lock over an existing file), so checking and removing it can not race. Resolves
 * whether this call removed it.
 */
async function removeHold(path: string, token: string): Promise<boolean> {
  const guard = `${path}.release-${createHash('sha256').update(token).digest('hex').slice(0, 20)}`;
  const me: Owner = { pid: process.pid, token: newToken() };
  if (!(await createExclusive(guard, me))) {
    // Another process is removing this hold right now, or died doing so.
    const other = await readOwner(guard);
    if (other && (await isStale(guard, other, undefined))) await removeHold(guard, other.token);
    return false;
  }
  try {
    const current = await readOwner(path);
    if (current?.token !== token) return false;
    // A directory left by an older toets is unreadable as a lock file: remove it the same way.
    await rm(path, { recursive: true, force: true });
    return true;
  } finally {
    await unlink(guard).catch(ignoreMissing);
  }
}

/** Creates `path` with the owner as content, atomically. `false` when it exists. */
async function createExclusive(path: string, owner: Owner): Promise<boolean> {
  const tmp = `${path}.${owner.token}.tmp`;
  await writeFile(tmp, JSON.stringify(owner));
  try {
    await link(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    await unlink(tmp).catch(ignoreMissing);
  }
}

/** The owner of a lock file; `undefined` when there is none. */
async function readOwner(path: string): Promise<Owner | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    // Unreadable (a directory left by an older toets, permissions): stale by age only.
    return { pid: undefined, token: `unreadable:${(e as NodeJS.ErrnoException).code}` };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Owner>;
    if (typeof parsed.token === 'string' && typeof parsed.pid === 'number') {
      return { pid: parsed.pid, token: parsed.token };
    }
  } catch {
    // Not ours or corrupt: handled below.
  }
  return { pid: undefined, token: `raw:${raw}` };
}

async function isStale(path: string, owner: Owner, staleMs: number | undefined): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  // Gone: free, but not ours to remove; the caller tries to create it again.
  if (!info) return false;
  const age = Date.now() - info.mtimeMs;
  if (owner.pid === undefined) return age > UNREADABLE_STALE_MS;
  if (!isProcessAlive(owner.pid)) return true;
  return staleMs !== undefined && age > staleMs;
}

function newToken(): string {
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
}

function ignoreMissing(e: unknown): void {
  if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
}
