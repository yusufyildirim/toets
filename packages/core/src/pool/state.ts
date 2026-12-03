import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Directory where toets keeps machine-wide device state: the warm device registry, lease locks,
 * sessions, install records and the device journal. Devices (emulator ports, simulators) are
 * shared by every checkout on the machine, so this is per user, not per project.
 *
 * `TOETS_STATE_DIR`, else `~/Library/Caches/toets/state` on macOS, else
 * `$XDG_CACHE_HOME/toets/state` (default `~/.cache/toets/state`).
 */
export function toetsStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TOETS_STATE_DIR) return env.TOETS_STATE_DIR;
  const home = env.HOME || homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Caches', 'toets', 'state');
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'toets', 'state');
}

/** A file name for a key such as `android-tv:5556` or `tvos:<udid>`. */
export function stateFileName(key: string): string {
  return key.replace(/[^\w.-]/g, '_');
}

/**
 * Where toets keeps what it knows about one device (`key` as in `WarmDevice.key`, e.g.
 * `android-tv:emulator-5554` or `tvos:<udid>`): its registry record, its journal and its
 * install records (one file per app).
 */
export function devicePaths(
  stateDir: string,
  key: string,
): { readonly record: string; readonly journal: string; readonly installs: string } {
  const name = stateFileName(key);
  return {
    record: join(stateDir, 'devices', `${name}.json`),
    journal: join(stateDir, 'journal', `${name}.json`),
    installs: join(stateDir, 'installs', name),
  };
}

/** Reads a JSON file; `undefined` when it is missing or unreadable (state is best effort). */
export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Writes a JSON file atomically (temp file and rename), creating its directory. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
  await rename(tmp, path);
}

export async function removeFile(path: string): Promise<void> {
  await rm(path, { force: true });
}

/** Whether a process with this pid is running (on this machine). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists, it is just not ours to signal.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
