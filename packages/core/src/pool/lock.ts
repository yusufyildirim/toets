import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isProcessAlive } from './state.js';

/** A lock directory without an owner file is being created; older than this it is abandoned. */
const UNOWNED_STALE_MS = 10_000;

/**
 * Takes a cross-process lock on a directory (`mkdir` is atomic) without waiting. Returns
 * `false` when a live process holds it. A lock whose owner process is gone, or (with
 * `staleMs`) that is older than that, is taken over.
 */
export async function tryLock(lockDir: string, opts: { staleMs?: number } = {}): Promise<boolean> {
  await mkdir(dirname(lockDir), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, 'owner'), String(process.pid));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (!(await isStale(lockDir, opts.staleMs))) return false;
      await rm(lockDir, { recursive: true, force: true });
    }
  }
  return false;
}

/** Releases a lock taken with {@link tryLock} or {@link withFileLock}. */
export async function unlock(lockDir: string): Promise<void> {
  await rm(lockDir, { recursive: true, force: true });
}

/** The pid holding a lock, `undefined` when it is free or its owner is unknown. */
export async function lockOwner(lockDir: string): Promise<number | undefined> {
  const pid = Number(await readFile(join(lockDir, 'owner'), 'utf8').catch(() => ''));
  return pid > 0 ? pid : undefined;
}

/**
 * Runs `fn` while holding a cross-process lock, waiting for it up to `timeoutMs` (default 15
 * minutes). Playwright workers are separate processes, so one-time device setup (creating an
 * AVD, its clean snapshot, a simulator) is serialized on disk.
 */
export async function withFileLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number; staleMs?: number; pollMs?: number } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
  const staleMs = opts.staleMs ?? 20 * 60_000;
  const deadline = Date.now() + timeoutMs;
  while (!(await tryLock(lockDir, { staleMs }))) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for lock ${lockDir}.`);
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 500));
  }
  try {
    return await fn();
  } finally {
    await unlock(lockDir);
  }
}

async function isStale(lockDir: string, staleMs: number | undefined): Promise<boolean> {
  try {
    const info = await stat(lockDir);
    const age = Date.now() - info.mtimeMs;
    if (staleMs !== undefined && age > staleMs) return true;
    const pid = await lockOwner(lockDir);
    if (!pid) return age > UNOWNED_STALE_MS;
    return !isProcessAlive(pid);
  } catch {
    // Gone in the meantime: free.
    return true;
  }
}
