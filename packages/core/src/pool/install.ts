import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { readJson, stateFileName, toetsStateDir, writeJson } from './state.js';

export interface InstallAppOptions {
  /** The device, unique on the machine: `android-tv:emulator-5554`, `tvos:<udid>`. */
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
 * Installs an app build unless this exact build is what toets installed on this device last
 * time, and the device still has that install. Any doubt (a rebuilt artifact, another install
 * in between, a fresh device, an unreadable record) means a reinstall. Returns whether it
 * installed.
 */
export async function installAppIfChanged(opts: InstallAppOptions): Promise<boolean> {
  const stateDir = opts.stateDir ?? toetsStateDir();
  const path = join(stateDir, 'installs', `${stateFileName(`${opts.device}@${opts.appId}`)}.json`);
  // An unreadable artifact is the install's to report (with its own error).
  const fingerprint = await artifactFingerprint(opts.artifact).catch(() => null);
  if (fingerprint === null) {
    await opts.install();
    return true;
  }
  if (!opts.force) {
    const record = await readJson<InstallRecord>(path);
    if (record?.fingerprint === fingerprint) {
      const identity = await opts.identity().catch(() => null);
      if (identity !== null && identity === record.identity) {
        opts.log?.(`${opts.appId} is up to date on ${opts.device}, skipping the install`);
        return false;
      }
    }
  }
  await opts.install();
  const identity = await opts.identity().catch(() => null);
  if (identity !== null) await writeJson(path, { fingerprint, identity } satisfies InstallRecord);
  return true;
}

/**
 * Identifies a build: a file by its content hash, a directory (an `.app` bundle) by the path,
 * size and modification time of every file in it. Rebuilds change it; copies of the same file
 * hash the same.
 */
export async function artifactFingerprint(path: string): Promise<string> {
  const info = await stat(path);
  const hash = createHash('sha256');
  if (info.isDirectory()) {
    const files = await readdir(path, { recursive: true, withFileTypes: true });
    const entries: string[] = [];
    for (const entry of files) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const full = join(entry.parentPath, entry.name);
      const s = await stat(full).catch(() => null);
      entries.push(`${relative(path, full)}\0${s?.size ?? -1}\0${s?.mtimeMs ?? -1}`);
    }
    hash.update(`dir\n${entries.sort().join('\n')}`);
  } else {
    hash.update('file\n');
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}
