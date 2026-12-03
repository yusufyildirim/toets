import { randomBytes } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ToetsError, packageDocsLink } from '../errors.js';
import type { Platform } from '../platform.js';
import { processReaper, type ReaperHandle } from '../process/reaper.js';
import { runProcess, signalProcessGroup } from '../process/spawn.js';
import { tryLock, type FileLock } from './lock.js';
import {
  devicePaths,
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
 *   Without a session (a config not built with `defineConfig`, the MCP server) it acts as
 *   `never`: nobody would stop the devices later.
 * - `always`: kept after the session too, for repeated CLI runs; stop it yourself. A device
 *   once kept under `always` stays kept when a `session` run borrows it.
 */
export type DeviceReuse = 'never' | 'session' | 'always';

const REUSE_VALUES: readonly DeviceReuse[] = ['never', 'session', 'always'];

/** Default time limit of one stop command (see {@link runStopCommand}). */
const STOP_TIMEOUT_MS = 20_000;
/** How long a killed device process gets to exit. */
const KILL_WAIT_MS = 5_000;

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
  /**
   * Exit codes besides 0 that mean the device is already stopped or gone, e.g. `simctl
   * shutdown`'s 148 (no such device) and 149 (already shut down).
   */
  readonly goneExitCodes?: readonly number[];
}

/** A device toets booted and may keep warm, as recorded in the machine-wide registry. */
export interface WarmDevice {
  /**
   * Unique on the machine, e.g. `android-tv:emulator-5556` or `tvos:<udid>`: the lease lock
   * name, and the `device` of its {@link DeviceJournal} and install records.
   */
  readonly key: string;
  readonly platform: Platform;
  /** What drivers connect to: an emulator serial, a simulator UDID. */
  readonly address: string;
  /**
   * What the device can serve, defined by the driver (image, window mode, boot arguments). Only
   * a request with an equal profile adopts it.
   */
  readonly profile: string;
  /** `always` once any run kept it under `always`, else the policy of the run that used it last. */
  readonly reuse: DeviceReuse;
  /** Session that used it last; `null` outside a session. */
  readonly session: string | null;
  readonly stop: DeviceStopCommand;
  /**
   * The device's host process (an emulator), when it has one. When the stop command fails, it
   * is killed with its process group; once it is gone, so is the device.
   */
  readonly pid?: number;
  /**
   * Stopping the device discards every change made to it (an emulator booted read-only from a
   * snapshot), so its journal goes with it. Install records always do.
   */
  readonly resetsOnStop?: boolean;
  /**
   * `false` from {@link DevicePool.register} until the provider calls
   * {@link DevicePool.markReady} once the device finished booting. A device that is not ready
   * is never kept or adopted: whoever gets its lock next stops it, so no half-booted device is
   * left behind. Records without the field (older toets) count as ready.
   */
  readonly ready?: boolean;
  /** Driver data, e.g. the AVD name and console port. */
  readonly meta: Readonly<Record<string, unknown>>;
  readonly bootedAt: number;
}

/** What a provider records when it boots a device; the pool adds the policy and session. */
export type NewWarmDevice = Omit<
  WarmDevice,
  'reuse' | 'session' | 'bootedAt' | 'platform' | 'ready'
>;

/**
 * Runs a device's stop command. Resolves `true` when the device is stopped (exit 0 or one of
 * its `goneExitCodes`), `false` on any other exit, a spawn error or a timeout. Never rejects.
 */
export type DeviceStopRunner = (stop: DeviceStopCommand) => Promise<boolean>;

export interface DevicePoolOptions {
  readonly platform: Platform;
  /** Default `never`. */
  readonly reuse?: DeviceReuse;
  /** Session id. Default: `TOETS_SESSION` (set by the `@toets/test` session hook), else none. */
  readonly session?: string | null;
  /** Default {@link toetsStateDir}. */
  readonly stateDir?: string;
  /** Runs stop commands of dead devices found while adopting. Default {@link runStopCommand}. */
  readonly runStop?: DeviceStopRunner;
}

/**
 * The machine-wide registry of devices toets booted, with one lease lock per device: what
 * managed device providers on every platform share, so warm devices are adopted, kept and
 * stopped the same way everywhere.
 *
 * - A worker holds the lease lock of its device for its whole life; no other worker, session
 *   or checkout can adopt or stop it meanwhile. Locks of dead processes are taken over.
 * - Every decision about a device is made under its lock, on its record as read after locking.
 * - A device may be taken over ({@link mayTake}) when it was last used by this session, by a
 *   session that is over, outside any session, or under `always` (by runs that keep devices).
 * - A released device stays up while its policy says so: `always`, or `session` while the
 *   session is open. Otherwise the releasing worker stops it, even when the session ended
 *   while the worker was still running (UI mode closed).
 * - {@link endDeviceSession} stops the session's devices, and orphans of sessions that are
 *   over, except `always` ones.
 *
 * - Every lock this pool holds is registered with the process reaper: when this process dies
 *   without releasing it (a hard kill, a teardown timeout), the reaper releases it the same way
 *   {@link release} would, stopping the device unless its policy keeps it.
 *
 * Providers: lease with {@link adopt}; else {@link lock} a device, {@link register} it, boot
 * it and {@link markReady} it. On release, {@link release} says whether to stop it; after
 * stopping it, {@link forget} it (or {@link unlock} it when the stop failed, so a later
 * session retries).
 */
export class DevicePool {
  readonly platform: Platform;
  /** The policy in effect: `session` without a session is `never`. */
  readonly reuse: DeviceReuse;
  readonly session: string | null;
  readonly stateDir: string;
  private readonly runStop: DeviceStopRunner;
  private readonly held = new Map<string, { lock: FileLock; reaped: ReaperHandle }>();

  constructor(opts: DevicePoolOptions) {
    this.platform = opts.platform;
    this.session = opts.session === undefined ? process.env.TOETS_SESSION || null : opts.session;
    const reuse = opts.reuse ?? 'never';
    this.reuse = reuse === 'session' && this.session === null ? 'never' : reuse;
    this.stateDir = opts.stateDir ?? toetsStateDir();
    this.runStop = opts.runStop ?? ((stop) => runStopCommand(stop));
  }

  /** Whether released devices may stay up (the policy in effect is not `never`). */
  get keepsDevices(): boolean {
    return this.reuse !== 'never';
  }

  /** Takes the lease lock of `key` without waiting. `false` when anyone else holds it. */
  async lock(key: string): Promise<boolean> {
    if (this.held.has(key)) return false;
    const lock = await tryLock(lockPath(this.stateDir, key));
    if (!lock) return false;
    // Another call of this pool took it meanwhile (the lock is per process).
    if (this.held.has(key)) {
      await lock.release();
      return false;
    }
    const reaped = processReaper().track({ kind: 'release-device', stateDir: this.stateDir, key });
    this.held.set(key, { lock, reaped });
    return true;
  }

  /** Releases the lease lock of `key`, if this pool holds it. */
  async unlock(key: string): Promise<void> {
    const held = this.held.get(key);
    if (!held) return;
    this.held.delete(key);
    await held.lock.release();
    held.reaped.done();
  }

  /** Whether this pool holds the lease lock of `key`. */
  holds(key: string): boolean {
    return this.held.has(key);
  }

  /** The registry record of `key`, if any. */
  get(key: string): Promise<WarmDevice | undefined> {
    return readRecord(this.stateDir, key);
  }

  /** Records of this platform. */
  async list(): Promise<WarmDevice[]> {
    return (await listDevices(this.stateDir)).filter((d) => d.platform === this.platform);
  }

  /**
   * Whether this run may take `device` over (adopt it, or restart it) once it holds its lock:
   * it was last used by this session, outside a session, or by a session that is over. A run
   * under `never` leaves `always` devices alone; other runs may take them.
   */
  async mayTake(device: WarmDevice): Promise<boolean> {
    if (device.reuse === 'always') return this.keepsDevices;
    if (device.session === null || device.session === this.session) return true;
    return !(await isSessionOpen(this.stateDir, device.session));
  }

  /**
   * Leases a warm device with this profile: locks it, re-reads its record, checks that this
   * run may take it ({@link mayTake}) and that it is still up with `isAlive`, and records this
   * run's session on it. Devices that are down are stopped for good and dropped. `null` under
   * `never`, or when there is none.
   */
  async adopt(
    profile: string,
    isAlive: (device: WarmDevice) => Promise<boolean>,
  ): Promise<WarmDevice | null> {
    if (!this.keepsDevices) return null;
    for (const candidate of await this.list()) {
      if (candidate.profile !== profile || this.held.has(candidate.key)) continue;
      if (!(await this.mayTake(candidate))) continue;
      if (!(await this.lock(candidate.key))) continue;
      const device = await this.get(candidate.key);
      if (!device || device.profile !== profile || !(await this.mayTake(device))) {
        await this.unlock(candidate.key);
        continue;
      }
      if (device.ready === false || !(await isAlive(device).catch(() => false))) {
        // Half booted (its worker died while booting it) or half dead (an emulator adb lost):
        // make sure nothing is left running.
        if (await stopDevice(device, this.runStop)) await this.forget(device.key);
        else await this.unlock(device.key);
        continue;
      }
      return this.retag(device);
    }
    return null;
  }

  /**
   * Records this run's session on a device it holds, and its policy unless the device is kept
   * under `always` (which a borrowing run never downgrades).
   */
  async retag(device: WarmDevice): Promise<WarmDevice> {
    const updated: WarmDevice = {
      ...device,
      reuse: device.reuse === 'always' ? 'always' : this.reuse,
      session: this.session,
    };
    await writeJson(devicePaths(this.stateDir, device.key).record, updated);
    return updated;
  }

  /**
   * Records a device this worker is about to boot. The caller holds its lock ({@link lock}).
   * What toets knew about an earlier device under the same key (install records, and its
   * journal when it `resetsOnStop`) is dropped: a fresh boot starts from nothing.
   */
  async register(device: NewWarmDevice): Promise<WarmDevice> {
    await dropDeviceState(this.stateDir, device);
    const record: WarmDevice = {
      ...device,
      platform: this.platform,
      reuse: this.reuse,
      session: this.session,
      ready: false,
      bootedAt: Date.now(),
    };
    await writeJson(devicePaths(this.stateDir, device.key).record, record);
    return record;
  }

  /**
   * Marks a device this worker registered as booted: from now on it may be kept warm and
   * adopted. The caller holds its lock.
   */
  async markReady(key: string): Promise<void> {
    const record = await this.get(key);
    if (!record || record.ready !== false) return;
    await writeJson(devicePaths(this.stateDir, key).record, { ...record, ready: true });
  }

  /**
   * Ends this worker's hold on a device. `keep`: the lock is released and the device stays up
   * for the next worker. `stop`: the caller stops it, then calls {@link forget} (or
   * {@link unlock} when stopping failed). Devices stay up under `always`, and under `session`
   * while the session is open.
   */
  async release(key: string): Promise<'stop' | 'keep'> {
    if (!(await keeps(this.stateDir, await this.get(key)))) return 'stop';
    await this.unlock(key);
    return 'keep';
  }

  /**
   * Drops a stopped (or dead) device from the registry, with its install records and, when
   * it `resetsOnStop`, its journal, then releases its lock.
   */
  async forget(key: string): Promise<void> {
    await forgetDevice(this.stateDir, (await this.get(key)) ?? { key });
    await this.unlock(key);
  }
}

/** Whether a released device stays up: ready, and `always` or `session` while it is open. */
async function keeps(stateDir: string, device: WarmDevice | undefined): Promise<boolean> {
  if (!device || device.ready === false) return false;
  if (device.reuse === 'always') return true;
  if (device.reuse !== 'session' || device.session === null) return false;
  return isSessionOpen(stateDir, device.session);
}

function lockPath(stateDir: string, key: string): string {
  return join(stateDir, 'locks', `${stateFileName(key)}.lock`);
}

function sessionPath(stateDir: string, id: string): string {
  return join(stateDir, 'sessions', `${stateFileName(id)}.json`);
}

async function readRecord(stateDir: string, key: string): Promise<WarmDevice | undefined> {
  const record = await readJson<WarmDevice>(devicePaths(stateDir, key).record);
  return record && record.key === key ? record : undefined;
}

async function listDevices(stateDir: string): Promise<WarmDevice[]> {
  const dir = join(stateDir, 'devices');
  const names = await readdir(dir).catch(() => [] as string[]);
  const records = await Promise.all(
    names.filter((n) => n.endsWith('.json')).map((n) => readJson<WarmDevice>(join(dir, n))),
  );
  return records.filter((r): r is WarmDevice => !!r && typeof r.key === 'string');
}

/** Drops what toets knew about a device that is stopped or about to boot afresh. */
async function dropDeviceState(
  stateDir: string,
  device: Pick<WarmDevice, 'key'> & Partial<Pick<WarmDevice, 'resetsOnStop'>>,
): Promise<void> {
  const paths = devicePaths(stateDir, device.key);
  await rm(paths.installs, { recursive: true, force: true });
  if (device.resetsOnStop) await removeFile(paths.journal);
}

async function forgetDevice(
  stateDir: string,
  device: Pick<WarmDevice, 'key'> & Partial<Pick<WarmDevice, 'resetsOnStop'>>,
): Promise<void> {
  await removeFile(devicePaths(stateDir, device.key).record);
  await dropDeviceState(stateDir, device);
}

interface SessionFile {
  readonly pid: number;
  readonly startedAt: number;
  /** Set when its teardown started: its workers stop devices on release from then on. */
  readonly ending?: boolean;
}

/** Whether a session is open: its process runs and its teardown has not started. */
async function isSessionOpen(stateDir: string, id: string): Promise<boolean> {
  const session = await readJson<SessionFile>(sessionPath(stateDir, id));
  return !!session?.pid && !session.ending && isProcessAlive(session.pid);
}

/**
 * Stops a recorded device: its stop command, and when that fails, its host process (with its
 * process group). Resolves whether the device is gone.
 */
async function stopDevice(device: WarmDevice, runStop: DeviceStopRunner): Promise<boolean> {
  if (await runStop(device.stop).catch(() => false)) return true;
  const pid = device.pid;
  if (!pid) return false;
  if (!isProcessAlive(pid)) return true;
  // Devices lead their own process group (an emulator and its qemu).
  signalProcessGroup(pid, 'SIGKILL');
  const deadline = Date.now() + KILL_WAIT_MS;
  while (isProcessAlive(pid) && Date.now() < deadline) await delay(100);
  return !isProcessAlive(pid);
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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
  /** Runs stop commands. Default {@link runStopCommand} (20 s limit each, all at once). */
  readonly runStop?: DeviceStopRunner;
  /**
   * Stop orphans of other sessions right away instead of handing them to the process reaper,
   * which stops them once this process exits. Default `false`: a session's end only waits for
   * its own devices, never for an orphan that is slow to stop.
   */
  readonly stopOrphansNow?: boolean;
}

/**
 * Opens a device session owned by this process. Workers learn its id from `TOETS_SESSION`,
 * which the caller sets; their `session` devices stay warm until {@link DeviceSession.end}.
 * When this process exits without ending it (killed, or a VS Code disconnect, which skips
 * global teardown), the process reaper ends it.
 */
export async function startDeviceSession(opts: DeviceSessionOptions = {}): Promise<DeviceSession> {
  const stateDir = opts.stateDir ?? toetsStateDir();
  const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  await writeJson(sessionPath(stateDir, id), {
    pid: process.pid,
    startedAt: Date.now(),
  } satisfies SessionFile);
  const reaped = processReaper().track({ kind: 'end-session', stateDir, id });
  let ended: Promise<void> | undefined;
  return {
    id,
    end: () =>
      (ended ??= endDeviceSession(id, opts).finally(() => {
        reaped.done();
      })),
  };
}

/**
 * Ends a device session:
 *
 * 1. Marks it as ending, so its workers still running (UI mode closed mid-run) stop their
 *    devices when they release them, and nobody adopts them for it anymore.
 * 2. Stops every device nobody holds that it used last, except `always` ones. Each is locked
 *    and its record re-read first, so a device another session adopted meanwhile is left
 *    alone. Stops run at once, each bounded by its time limit; a device that does not stop
 *    stays in the registry for the next session to retry.
 * 3. Orphans of sessions that are over (their runner and its reaper were killed) are handed to
 *    this process's reaper, which stops them once this process exits: the session's end never
 *    waits for them (unless `stopOrphansNow`).
 * 4. Removes the session.
 *
 * A session without devices ends at once. Failures are logged, never thrown.
 */
export async function endDeviceSession(id: string, opts: DeviceSessionOptions = {}): Promise<void> {
  const stateDir = opts.stateDir ?? toetsStateDir();
  const runStop = opts.runStop ?? ((stop) => runStopCommand(stop));
  const log = opts.log ?? (() => {});
  const path = sessionPath(stateDir, id);
  try {
    const session = await readJson<SessionFile>(path);
    await writeJson(path, {
      pid: session?.pid ?? process.pid,
      startedAt: session?.startedAt ?? Date.now(),
      ending: true,
    } satisfies SessionFile);
    const devices = (await listDevices(stateDir)).filter((d) => d.reuse !== 'always');
    const own = devices.filter((d) => d.session === id);
    const orphans = devices.filter((d) => d.session !== id);
    if (opts.stopOrphansNow) own.push(...orphans);
    else {
      const reaper = processReaper();
      for (const d of orphans) {
        // A cheap check only: whether it is really an orphan is decided under its lock.
        if (d.session !== null && (await isSessionOpen(stateDir, d.session))) continue;
        reaper.track({ kind: 'end-session-device', stateDir, id, key: d.key });
      }
    }
    await Promise.all(own.map((d) => endSessionDevice(stateDir, id, d.key, runStop, log)));
  } catch (e) {
    log(`ending device session ${id} failed: ${String(e)}`);
  } finally {
    await removeFile(path).catch(() => {});
    await pruneSessions(stateDir).catch(() => {});
  }
}

/**
 * Stops one device at the end of session `id`, if it is the session's or an orphan. It gets
 * the key only: whatever was listed before may be stale, so every decision is made on the
 * record as read once the device is locked. Exported for tests.
 */
export async function endSessionDevice(
  stateDir: string,
  id: string,
  key: string,
  runStop: DeviceStopRunner,
  log: (message: string) => void,
): Promise<void> {
  const lock = await tryLock(lockPath(stateDir, key)).catch(() => undefined);
  // Held by a live worker: it stops the device on release, the session being over.
  if (!lock) return;
  try {
    const device = await readRecord(stateDir, key);
    if (!device || device.reuse === 'always') return;
    if (device.session !== id && device.session !== null) {
      if (await isSessionOpen(stateDir, device.session)) return;
    }
    log(`stopping ${device.platform} device ${device.address}`);
    if (await stopDevice(device, runStop)) {
      await forgetDevice(stateDir, device);
    } else {
      log(
        `could not stop ${device.platform} device ${device.address} (\`${[device.stop.command, ...device.stop.args].join(' ')}\` failed); the next session retries`,
      );
    }
  } catch (e) {
    log(`stopping ${key} failed: ${String(e)}`);
  } finally {
    await lock.release();
  }
}

/**
 * Releases the lock of `key` left by a process that died holding it (what the process reaper
 * does): keeps the device when its policy says so, as {@link DevicePool.release} would, and
 * stops it otherwise. A lock held by a live process is left alone. Never throws.
 */
export async function releaseOrphanedLock(
  stateDir: string,
  key: string,
  runStop: DeviceStopRunner = (stop) => runStopCommand(stop),
  log: (message: string) => void = () => {},
): Promise<void> {
  const lock = await tryLock(lockPath(stateDir, key)).catch(() => undefined);
  if (!lock) return;
  try {
    const device = await readRecord(stateDir, key);
    if (!device || (await keeps(stateDir, device))) return;
    log(`stopping ${device.platform} device ${device.address} (its worker is gone)`);
    if (await stopDevice(device, runStop)) await forgetDevice(stateDir, device);
    else
      log(`could not stop ${device.platform} device ${device.address}; the next session retries`);
  } catch (e) {
    log(`releasing ${key} failed: ${String(e)}`);
  } finally {
    await lock.release();
  }
}

/** Removes session files of processes that are gone. */
async function pruneSessions(stateDir: string): Promise<void> {
  const dir = join(stateDir, 'sessions');
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) continue;
    const session = await readJson<SessionFile>(join(dir, name));
    if (!session?.pid || !isProcessAlive(session.pid)) await removeFile(join(dir, name));
  }
}

/**
 * Spawns a stop command and waits for it, killing it after `timeoutMs` (default 20 s). Resolves
 * `true` when it exits with 0 or one of `goneExitCodes`. Never rejects.
 */
export async function runStopCommand(
  stop: DeviceStopCommand,
  timeoutMs = STOP_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const res = await runProcess(stop.command, stop.args, {
      env: { ...process.env, ...stop.env },
      timeoutMs,
    });
    const code = res.exitCode;
    return (
      !res.timedOut && code !== null && (code === 0 || (stop.goneExitCodes ?? []).includes(code))
    );
  } catch {
    return false;
  }
}
