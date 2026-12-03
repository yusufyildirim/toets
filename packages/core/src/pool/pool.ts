import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ToetsError, packageDocsLink } from '../errors.js';
import type { Platform } from '../platform.js';
import { tryLock, unlock } from './lock.js';
import {
  isProcessAlive,
  readJson,
  removeFile,
  stateFileName,
  toetsStateDir,
  writeJson,
} from './state.js';

/**
 * How long a `managed` device stays up after the worker that booted it is done:
 * - `never`: stopped when the worker releases it. Every worker gets a freshly booted device.
 * - `session`: kept for the Playwright session (one CLI run, or a whole UI mode, watch mode or
 *   VS Code session), so later workers and reruns adopt it; stopped when the session ends.
 * - `always`: kept after the session too, for repeated CLI runs; stop it yourself.
 */
export type DeviceReuse = 'never' | 'session' | 'always';

const REUSE_VALUES: readonly DeviceReuse[] = ['never', 'session', 'always'];

/**
 * The reuse policy in effect: `TOETS_REUSE`, else the configured one, else `never` on CI
 * (`CI` set) and `session` elsewhere. Throws `INVALID_DEVICE_REUSE` for an unknown value.
 */
export function resolveDeviceReuse(
  configured: DeviceReuse | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DeviceReuse {
  const fromEnv = env.TOETS_REUSE?.trim();
  const value = fromEnv || configured;
  if (value === undefined) return env.CI ? 'never' : 'session';
  if (!REUSE_VALUES.includes(value as DeviceReuse)) {
    throw new ToetsError(
      'INVALID_DEVICE_REUSE',
      `Unknown device reuse policy ${JSON.stringify(value)}${fromEnv ? ' in TOETS_REUSE' : ''}.`,
      {
        hint: `Use one of ${REUSE_VALUES.map((v) => `'${v}'`).join(', ')}.`,
        docs: packageDocsLink('test', 'devices'),
      },
    );
  }
  return value as DeviceReuse;
}

/** A command that stops a device, run by whichever process ends its life (often another one). */
export interface DeviceStopCommand {
  readonly command: string;
  readonly args: readonly string[];
  /** Variables added to the environment, e.g. `ANDROID_ADB_SERVER_PORT`. */
  readonly env?: Readonly<Record<string, string>>;
}

/** A device toets booted and may keep warm, as recorded in the machine-wide registry. */
export interface WarmDevice {
  /** Unique on the machine, e.g. `android-tv:5556` or `tvos:<udid>`. Also the lease lock name. */
  readonly key: string;
  readonly platform: Platform;
  /** What drivers connect to: an emulator serial, a simulator UDID. */
  readonly address: string;
  /**
   * What the device can serve, defined by the driver (image, window mode, boot arguments). Only
   * a request with an equal profile adopts it.
   */
  readonly profile: string;
  /** Policy of the run that used it last. */
  readonly reuse: DeviceReuse;
  /** Session that used it last; `null` outside a session. */
  readonly session: string | null;
  readonly stop: DeviceStopCommand;
  /** Driver data, e.g. the AVD name, console port and emulator pid. */
  readonly meta: Readonly<Record<string, unknown>>;
  readonly bootedAt: number;
}

/** What a provider records when it boots a device; the pool adds the policy and session. */
export type NewWarmDevice = Omit<WarmDevice, 'reuse' | 'session' | 'bootedAt' | 'platform'>;

/** Runs a device's stop command. Resolves when it exits (or times out); never rejects. */
export type DeviceStopRunner = (stop: DeviceStopCommand) => Promise<void>;

export interface DevicePoolOptions {
  readonly platform: Platform;
  /** Default `never`. */
  readonly reuse?: DeviceReuse;
  /** Session id. Default: `TOETS_SESSION` (set by the `@toets/test` session hook), else none. */
  readonly session?: string | null;
  /** Default {@link toetsStateDir}. */
  readonly stateDir?: string;
}

/**
 * The machine-wide registry of devices toets booted, with one lease lock per device: what
 * managed device providers on every platform share, so warm devices are adopted, kept and
 * stopped the same way everywhere.
 *
 * - A worker holds the lease lock of its device for its whole life; no other worker, session
 *   or checkout can adopt or stop it meanwhile. Locks of dead processes are taken over.
 * - A device is adoptable when nobody holds it and it was last used by this session, by a
 *   session that is gone (its teardown never ran), or under `always`.
 * - {@link endDeviceSession} stops the session's devices, and orphans of dead sessions, unless
 *   their policy is `always`.
 */
export class DevicePool {
  readonly platform: Platform;
  readonly reuse: DeviceReuse;
  readonly session: string | null;
  readonly stateDir: string;
  private readonly held = new Set<string>();

  constructor(opts: DevicePoolOptions) {
    this.platform = opts.platform;
    this.reuse = opts.reuse ?? 'never';
    this.session = opts.session === undefined ? process.env.TOETS_SESSION || null : opts.session;
    this.stateDir = opts.stateDir ?? toetsStateDir();
  }

  /**
   * Whether released devices stay up. `session` without a session (a config not built with
   * `defineConfig`, the MCP server) has nobody to stop them later, so it acts as `never`.
   */
  get keepsDevices(): boolean {
    return this.reuse === 'always' || (this.reuse === 'session' && this.session !== null);
  }

  /** Takes the lease lock of `key` without waiting. `false` when another live process holds it. */
  async lock(key: string): Promise<boolean> {
    if (this.held.has(key)) return false;
    const ok = await tryLock(lockPath(this.stateDir, key));
    if (ok) this.held.add(key);
    return ok;
  }

  async unlock(key: string): Promise<void> {
    if (!this.held.delete(key)) return;
    await unlock(lockPath(this.stateDir, key));
  }

  /** The registry record of `key`, if any. */
  get(key: string): Promise<WarmDevice | undefined> {
    return readJson<WarmDevice>(recordPath(this.stateDir, key));
  }

  /** Records of this platform. */
  async list(): Promise<WarmDevice[]> {
    return (await listDevices(this.stateDir)).filter((d) => d.platform === this.platform);
  }

  /** Whether this run may take over `device` once it holds its lock (see the class docs). */
  async canAdopt(device: WarmDevice): Promise<boolean> {
    if (device.reuse === 'always' || device.session === null) return true;
    if (device.session === this.session) return true;
    return !(await isSessionAlive(this.stateDir, device.session));
  }

  /**
   * Leases a warm device with this profile: locks it, checks it is still alive with `isAlive`
   * and records this run's policy and session on it. Dead devices are dropped from the
   * registry. `null` under `never`, or when there is none.
   */
  async adopt(
    profile: string,
    isAlive: (device: WarmDevice) => Promise<boolean>,
  ): Promise<WarmDevice | null> {
    if (this.reuse === 'never') return null;
    for (const candidate of await this.list()) {
      if (candidate.profile !== profile) continue;
      if (!(await this.lock(candidate.key))) continue;
      const device = await this.get(candidate.key);
      if (!device || device.profile !== profile || !(await this.canAdopt(device))) {
        await this.unlock(candidate.key);
        continue;
      }
      if (!(await isAlive(device).catch(() => false))) {
        await this.forget(device.key);
        continue;
      }
      return this.retag(device);
    }
    return null;
  }

  /** Records this run's policy and session on a device it holds. */
  async retag(device: WarmDevice): Promise<WarmDevice> {
    const updated: WarmDevice = { ...device, reuse: this.reuse, session: this.session };
    await writeJson(recordPath(this.stateDir, device.key), updated);
    return updated;
  }

  /** Records a device this worker booted. The caller holds its lock ({@link lock}). */
  async register(device: NewWarmDevice): Promise<WarmDevice> {
    const record: WarmDevice = {
      ...device,
      platform: this.platform,
      reuse: this.reuse,
      session: this.session,
      bootedAt: Date.now(),
    };
    await writeJson(recordPath(this.stateDir, device.key), record);
    return record;
  }

  /**
   * Ends this worker's hold on a device. `keep`: the lock is released and the device stays up
   * for the next worker. `stop`: the caller stops it, then calls {@link forget}.
   */
  async release(key: string): Promise<'stop' | 'keep'> {
    if (!this.keepsDevices) return 'stop';
    await this.unlock(key);
    return 'keep';
  }

  /** Drops a device from the registry (stopped or dead) and releases its lock. */
  async forget(key: string): Promise<void> {
    await removeFile(recordPath(this.stateDir, key));
    await this.unlock(key);
  }
}

function recordPath(stateDir: string, key: string): string {
  return join(stateDir, 'devices', `${stateFileName(key)}.json`);
}

function lockPath(stateDir: string, key: string): string {
  return join(stateDir, 'locks', stateFileName(key));
}

function sessionPath(stateDir: string, id: string): string {
  return join(stateDir, 'sessions', `${stateFileName(id)}.json`);
}

async function listDevices(stateDir: string): Promise<WarmDevice[]> {
  const dir = join(stateDir, 'devices');
  const names = await readdir(dir).catch(() => [] as string[]);
  const records = await Promise.all(
    names.filter((n) => n.endsWith('.json')).map((n) => readJson<WarmDevice>(join(dir, n))),
  );
  return records.filter((r): r is WarmDevice => !!r && typeof r.key === 'string');
}

async function isSessionAlive(stateDir: string, id: string): Promise<boolean> {
  const session = await readJson<{ pid?: number }>(sessionPath(stateDir, id));
  return !!session?.pid && isProcessAlive(session.pid);
}

/** A device session: what `@toets/test`'s global setup opens and its teardown ends. */
export interface DeviceSession {
  readonly id: string;
  /** Stops the session's devices (see {@link endDeviceSession}). */
  end(): Promise<void>;
}

export interface DeviceSessionOptions {
  readonly stateDir?: string;
  readonly log?: (message: string) => void;
  /** Runs stop commands. Default: spawns them with a 60 s timeout. */
  readonly runStop?: DeviceStopRunner;
}

/**
 * Opens a device session owned by this process. Workers learn its id from `TOETS_SESSION`,
 * which the caller sets; their `session` devices stay warm until {@link DeviceSession.end}.
 */
export async function startDeviceSession(opts: DeviceSessionOptions = {}): Promise<DeviceSession> {
  const stateDir = opts.stateDir ?? toetsStateDir();
  const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  await writeJson(sessionPath(stateDir, id), { pid: process.pid, startedAt: Date.now() });
  return { id, end: () => endDeviceSession(id, opts) };
}

/**
 * Ends a device session: stops every device nobody holds that this session used last, plus
 * orphans of sessions that are gone (a hard-killed run skips its teardown), except devices
 * under `always`. Failures are logged, never thrown.
 */
export async function endDeviceSession(id: string, opts: DeviceSessionOptions = {}): Promise<void> {
  const stateDir = opts.stateDir ?? toetsStateDir();
  const runStop = opts.runStop ?? runStopCommand;
  const log = opts.log ?? (() => {});
  await removeFile(sessionPath(stateDir, id));
  for (const device of await listDevices(stateDir)) {
    if (device.reuse === 'always') continue;
    if (device.session !== null && device.session !== id) {
      if (await isSessionAlive(stateDir, device.session)) continue;
    }
    const lock = lockPath(stateDir, device.key);
    if (!(await tryLock(lock).catch(() => false))) continue;
    try {
      log(`stopping ${device.platform} device ${device.address}`);
      await runStop(device.stop);
      await removeFile(recordPath(stateDir, device.key));
    } catch (e) {
      log(`stopping ${device.address} failed: ${String(e)}`);
    } finally {
      await unlock(lock);
    }
  }
  await pruneSessions(stateDir);
}

/** Removes session files of processes that are gone. */
async function pruneSessions(stateDir: string): Promise<void> {
  const dir = join(stateDir, 'sessions');
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const session = await readJson<{ pid?: number }>(join(dir, name));
    if (!session?.pid || !isProcessAlive(session.pid)) await removeFile(join(dir, name));
  }
}

/** Spawns a stop command and waits for it, killing it after `timeoutMs`. Never rejects. */
export function runStopCommand(stop: DeviceStopCommand, timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(stop.command, [...stop.args], {
      env: { ...process.env, ...stop.env },
      stdio: 'ignore',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once('error', done);
    child.once('close', done);
  });
}
