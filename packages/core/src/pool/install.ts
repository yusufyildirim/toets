import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  devicePaths,
  readJson,
  removeFile,
  stateFileName,
  toetsStateDir,
  writeJson,
} from './state.js';

export interface InstallAppOptions {
  /** The device, unique on the machine: the device pool key (`android-tv:emulator-5554`, `tvos:<udid>`). */
  readonly device: string;
  /** Package name or bundle ID. */
  readonly appId: string;
  /** The local build: an `.apk` file or an `.app` directory. */
  readonly artifact: string;
  /**
   * What the device says about the installed app, changing with every install (Android: code
   * path and update time; tvOS: the bundle container). `null` when it is not installed.
   */
  readonly identity: () => Promise<string | null>;
  readonly install: () => Promise<void>;
  /** Install even when nothing changed. */
  readonly force?: boolean;
  /** Default {@link toetsStateDir}. */
  readonly stateDir?: string;
  readonly log?: (message: string) => void;
}

interface InstallRecord {
  readonly fingerprint: string;
  readonly identity: string;
}

/**
 * Installs an app build unless this exact build (by content) is what toets installed on this
 * device last time, and the device still has that install. Any doubt (a changed artifact,
 * another install in between, a fresh device, an unreadable record) means a reinstall. The
 * device pool drops a device's records when it stops or boots it afresh. Returns whether it
 * installed.
 */
export async function installAppIfChanged(opts: InstallAppOptions): Promise<boolean> {
  const stateDir = opts.stateDir ?? toetsStateDir();
  const path = join(
    devicePaths(stateDir, opts.device).installs,
    `${stateFileName(opts.appId)}.json`,
  );
  // An unreadable artifact is the install's to report (with its own error).
  const fingerprint = await artifactFingerprint(opts.artifact).catch(() => null);
  if (fingerprint !== null && !opts.force) {
    const record = await readJson<InstallRecord>(path);
    if (record?.fingerprint === fingerprint) {
      const identity = await opts.identity().catch(() => null);
      if (identity !== null && identity === record.identity) {
        opts.log?.(`${opts.appId} is up to date on ${opts.device}, skipping the install`);
        return false;
      }
    }
  }
  // No record survives an install that fails or whose result can not be identified.
  await removeFile(path);
  await opts.install();
  if (fingerprint === null) return true;
  const identity = await opts.identity().catch(() => null);
  if (identity !== null) await writeJson(path, { fingerprint, identity } satisfies InstallRecord);
  return true;
}

/**
 * Identifies a build by its content: a file by its bytes, a directory (an `.app` bundle) by
 * the path, mode and bytes of every file in it and the target of every symbolic link. Links
 * that lead outside the directory are followed, so a bundle assembled from links changes
 * with what they point to. Rebuilds that change anything change it; timestamps never matter.
 */
export async function artifactFingerprint(path: string): Promise<string> {
  const hash = createHash('sha256');
  const info = await stat(path);
  if (info.isDirectory()) {
    const root = await realpath(path);
    hash.update('dir\n');
    await hashDirectory(hash, root, root, '', new Set([root]));
  } else {
    hash.update('file\n');
    await hashFile(hash, path);
  }
  return hash.digest('hex');
}

async function hashDirectory(
  hash: Hash,
  root: string,
  dir: string,
  rel: string,
  visited: Set<string>,
): Promise<void> {
  const names = (await readdir(dir)).sort();
  for (const name of names) {
    const full = join(dir, name);
    const path = rel ? `${rel}/${name}` : name;
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      hash.update(`link\0${path}\0${await readlink(full)}\n`);
      const target = await realpath(full).catch(() => null);
      // Inside the bundle, the target is hashed where it lives.
      if (!target || target === root || target.startsWith(root + sep)) continue;
      await hashEntry(hash, root, target, path, visited);
    } else {
      await hashEntry(hash, root, full, path, visited);
    }
  }
}

async function hashEntry(
  hash: Hash,
  root: string,
  full: string,
  path: string,
  visited: Set<string>,
): Promise<void> {
  const info = await stat(full);
  if (info.isDirectory()) {
    hash.update(`dir\0${path}\n`);
    const real = await realpath(full);
    if (visited.has(real)) return;
    visited.add(real);
    await hashDirectory(hash, root, real, path, visited);
  } else if (info.isFile()) {
    hash.update(`file\0${path}\0${(info.mode & 0o777).toString(8)}\0${info.size}\n`);
    await hashFile(hash, full);
  } else {
    hash.update(`other\0${path}\n`);
  }
}

async function hashFile(hash: Hash, path: string): Promise<void> {
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
}
