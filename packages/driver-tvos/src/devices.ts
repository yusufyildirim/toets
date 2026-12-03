import {
  DevicePool,
  leaseEnvironment,
  throwIfAborted,
  withFileLock,
  type DeviceLease,
  type DeviceProvider,
  type DeviceSpec,
} from '@toets/core';
import { join } from 'node:path';
import { defaultRunner, type CommandRunner } from './command.js';
import { DOCS, TvosErrorCode, tvosError } from './errors.js';
import {
  Simctl,
  isTvosRuntime,
  versionFromRuntimeId,
  type SimDevice,
  type SimDeviceType,
  type SimRuntime,
} from './simctl.js';

/**
 * Models tried in order when the spec names none. The 1080p variant keeps screenshots and
 * videos at 1920x1080 (same as the point size), which is faster to capture and diff.
 */
export const DEFAULT_TVOS_MODELS: readonly string[] = [
  'Apple TV 4K (3rd generation) (at 1080p)',
  'Apple TV 4K (3rd generation)',
];

const DEFAULT_BOOT_TIMEOUT_MS = 300_000;
/** Simulator slots (`-w0` ... `-w15`) a worker tries when its own is held elsewhere. */
const MAX_SLOTS = 16;
/** `simctl shutdown` exit codes meaning there is nothing to stop: no such device, already shut down. */
const SHUTDOWN_GONE_EXIT_CODES = [148, 149];

/** Options of the `managed` device provider. */
export interface TvosManagedDeviceOptions {
  /** CoreSimulator device set to create simulators in. Default: Xcode's default set. */
  readonly deviceSet?: string;
  /** Maximum time to boot one simulator. Default 300000 (cold boots on CI are slow). */
  readonly bootTimeoutMs?: number;
  /**
   * Prefix of the simulator names toets creates and reuses, e.g. `toets-ci` to keep a second
   * checkout's simulators apart. Must start with `toets`: the provider only ever touches
   * simulators named so. Default `toets`.
   */
  readonly namePrefix?: string;
}

/** A tvOS simulator that is booted and ready for a session. */
export interface TvosSimulator {
  readonly udid: string;
  readonly name: string;
  readonly runtimeId: string;
  /** tvOS version, e.g. `27.2`. */
  readonly osVersion: string;
  readonly deviceSet: string | undefined;
}

/**
 * The `managed` provider: creates (once) and boots one Apple TV simulator per worker, named
 * `<prefix>-<model>-<os>-w<slot>`, and keeps it warm across workers and runs as the reuse
 * policy allows (see `DevicePool` in `@toets/core`). `spec.model` is an exact simulator device
 * type name; `spec.osVersion` a tvOS version prefix (`18` matches `18.4`). The newest matching
 * runtime wins.
 *
 * A worker first adopts a warm simulator of the same model, runtime and device set, whichever
 * slot it is in. Else it takes slot `w<parallelIndex>`, or the next free one when another
 * worker, session or checkout holds it (its lease lock), so simulators are never shared. A
 * simulator booted by someone else (no registry record: a person, another tool) is used as it
 * is and never shut down; one that is booting or shutting down without toets is skipped.
 */
export function createManagedDeviceProvider(
  options: TvosManagedDeviceOptions = {},
  deps: { readonly runner?: CommandRunner; readonly pool?: DevicePool } = {},
): DeviceProvider {
  const simctl = new Simctl(options.deviceSet, deps.runner ?? defaultRunner);
  const pool = deps.pool ?? new DevicePool({ platform: 'tvos', reuse: 'never' });
  const bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
  const prefix = options.namePrefix ?? 'toets';
  if (!/^toets(-|$)/.test(prefix)) {
    throw tvosError(
      TvosErrorCode.CONFIG,
      `managed.namePrefix "${prefix}" does not start with "toets".`,
      {
        hint: `Use e.g. "toets-${slug(prefix) || 'ci'}": toets only creates and reuses simulators named toets-*.`,
        docs: DOCS.simulators,
      },
    );
  }
  /** Leased simulators: registry key -> whether toets booted it (and may shut it down). */
  const held = new Map<string, { readonly udid: string; readonly owned: boolean }>();

  const stateOf = async (udid: string, sim = simctl): Promise<SimDevice | undefined> =>
    (await sim.listDevices()).find((d) => d.udid === udid);

  /**
   * Shuts a simulator toets booted down and drops it from the registry. When that fails and
   * it is still up, its record stays (the session end retries) and only the lock is released.
   */
  const stopOwned = async (key: string, udid: string): Promise<void> => {
    const stopped = await simctl.shutdown(udid).then(
      () => true,
      async () => (await stateOf(udid).catch(() => undefined))?.state !== 'Booted',
    );
    if (stopped) await pool.forget(key);
    else await pool.unlock(key);
  };

  const release = async (key: string): Promise<void> => {
    const sim = held.get(key);
    if (!sim) return;
    held.delete(key);
    if (!sim.owned) return pool.unlock(key);
    if ((await pool.release(key)) === 'keep') return;
    await stopOwned(key, sim.udid);
  };

  /** The simulator named `name`, created when missing (once, across processes). */
  const findOrCreate = async (
    sim: Simctl,
    name: string,
    type: SimDeviceType,
    runtime: SimRuntime,
    signal: AbortSignal | undefined,
  ) => {
    const find = (devices: readonly SimDevice[]) =>
      devices.find((d) => d.name === name && d.runtimeId === runtime.identifier && d.isAvailable);
    return withFileLock(
      join(pool.stateDir, 'locks', 'tvos-create'),
      async () => {
        const existing = find(await sim.listDevices());
        if (existing) return existing;
        const udid = await sim.create(name, type.identifier, runtime.identifier);
        return { udid, name, state: 'Shutdown', isAvailable: true, runtimeId: runtime.identifier };
      },
      signal ? { signal } : {},
    );
  };

  return {
    /**
     * Aborting `signal` stops whatever runs (a listing, the creation, the boot): a simulator
     * that was booting is shut down again, so none is left half booted, and a slot taken is
     * given back.
     */
    async acquire(spec: DeviceSpec, { parallelIndex, signal }): Promise<DeviceLease> {
      // Every call of this acquire ends when it is aborted; stopping a simulator never does.
      const live = simctl.withSignal(signal);
      const [types, runtimes] = await Promise.all([live.listDeviceTypes(), live.listRuntimes()]);
      const runtime = pickRuntime(runtimes, spec.osVersion);
      const type = pickDeviceType(types, runtime, spec.model);
      const base = `${prefix}-${slug(type.name)}-${runtime.version}`;
      const profile = JSON.stringify([base, options.deviceSet ?? null]);
      const lease = (key: string, udid: string, name: string, adopted: boolean): DeviceLease => ({
        id: key,
        platform: 'tvos',
        address: udid,
        meta: {
          name,
          model: type.name,
          osVersion: runtime.version,
          runtimeId: runtime.identifier,
          adopted,
          ...(options.deviceSet ? { deviceSet: options.deviceSet } : {}),
        },
        release: () => release(key),
      });

      // A warm simulator of this kind, in any slot.
      const warm = await pool.adopt(
        profile,
        async (d) => (await stateOf(d.address, live))?.state === 'Booted',
      );
      if (warm) {
        held.set(warm.key, { udid: warm.address, owned: true });
        if (signal?.aborted) {
          // Stopped while adopting: it stays warm for the next worker.
          await release(warm.key);
          throwIfAborted(signal);
        }
        return lease(warm.key, warm.address, String(warm.meta.name ?? ''), true);
      }

      const listed = await live.listDevices();
      for (const slot of new Set([
        parallelIndex,
        ...Array.from({ length: MAX_SLOTS }, (_, i) => i),
      ])) {
        const name = `${base}-w${slot}`;
        const sim =
          listed.find(
            (d) => d.name === name && d.runtimeId === runtime.identifier && d.isAvailable,
          ) ?? (await findOrCreate(live, name, type, runtime, signal));
        throwIfAborted(signal);
        const key = `tvos:${sim.udid}`;
        if (!(await pool.lock(key))) continue;
        let state: string | undefined;
        /** How the slot is taken: someone else's booted simulator, a warm one, or a boot. */
        let take: 'theirs' | 'warm' | 'boot';
        try {
          // Decide on what is true now that the slot is ours, not on what was listed before.
          const [current, record] = await Promise.all([stateOf(sim.udid, live), pool.get(key)]);
          state = current?.isAvailable ? current.state : undefined;
          const free =
            state !== undefined &&
            (record
              ? await pool.mayTake(record)
              : // Without a record: someone else's when booted (used as it is), never when moving.
                state === 'Booted' || state === 'Shutdown');
          throwIfAborted(signal);
          if (!free) {
            await pool.unlock(key);
            continue;
          }
          take = !record
            ? state === 'Booted'
              ? 'theirs'
              : 'boot'
            : record.ready !== false && state === 'Booted' && pool.keepsDevices
              ? 'warm'
              : 'boot';
          if (record && take === 'warm') await pool.retag(record);
        } catch (err) {
          // Nothing was started yet: only the slot is given back.
          await pool.unlock(key);
          throw err;
        }
        if (take === 'theirs') {
          held.set(key, { udid: sim.udid, owned: false });
          return lease(key, sim.udid, name, false);
        }
        if (take === 'warm') {
          held.set(key, { udid: sim.udid, owned: true });
          return lease(key, sim.udid, name, true);
        }
        try {
          // `never` boots every worker a fresh simulator, so a warm one restarts.
          if (state !== 'Shutdown') await simctl.shutdown(sim.udid).catch(() => {});
          throwIfAborted(signal);
          await pool.register({
            key,
            address: sim.udid,
            profile,
            stop: {
              command: 'xcrun',
              args: simctl.args(['shutdown', sim.udid]),
              goneExitCodes: SHUTDOWN_GONE_EXIT_CODES,
            },
            meta: { name },
          });
          await boot(simctl, sim.udid, bootTimeoutMs, signal);
          await pool.markReady(key);
        } catch (err) {
          // Never leave a half-booted simulator behind, unregistered.
          await stopOwned(key, sim.udid);
          throw err;
        }
        held.set(key, { udid: sim.udid, owned: true });
        return lease(key, sim.udid, name, false);
      }
      throw tvosError(
        TvosErrorCode.NO_FREE_SIMULATOR,
        `All ${MAX_SLOTS} ${base} simulators are held by other workers or sessions.`,
        {
          hint: 'Lower the worker count, end other toets sessions (UI mode, watch) on this machine, or give this checkout its own `managed.namePrefix`.',
          docs: DOCS.simulators,
        },
      );
    },
    async dispose(): Promise<void> {
      await Promise.allSettled([...held.keys()].map(release));
    },
  };
}

/**
 * Prepares a simulator handed over by the `external` or `command` provider: checks that it
 * exists and runs tvOS, boots it when needed and waits for boot completion.
 */
export async function prepareSimulator(
  udid: string,
  opts: {
    readonly deviceSet?: string | undefined;
    readonly bootTimeoutMs?: number;
    readonly runner?: CommandRunner;
    /** Stops every `simctl` call (the listing, the boot) when aborted. */
    readonly signal?: AbortSignal;
  } = {},
): Promise<TvosSimulator> {
  const simctl = new Simctl(opts.deviceSet, opts.runner ?? defaultRunner, opts.signal);
  const device = (await simctl.listDevices()).find(
    (d) => d.udid.toLowerCase() === udid.toLowerCase(),
  );
  if (!device) {
    throw tvosError(
      TvosErrorCode.SIMULATOR_NOT_FOUND,
      `No simulator with UDID ${udid} in ${opts.deviceSet ? `device set ${opts.deviceSet}` : "Xcode's default device set"}.`,
      {
        hint: 'If a lease broker created the simulator in its own device set, pass that path as `deviceSet` (driver option or `meta.deviceSet` of the lease).',
        docs: DOCS.simulators,
      },
    );
  }
  if (!isTvosRuntime(device.runtimeId)) {
    throw tvosError(
      TvosErrorCode.NOT_TVOS,
      `Simulator ${device.name} (${udid}) runs ${device.runtimeId}, not tvOS.`,
      { hint: 'Lease or create an Apple TV simulator.', docs: DOCS.simulators },
    );
  }
  if (device.state !== 'Booted') await boot(simctl, device.udid, opts.bootTimeoutMs, opts.signal);
  return {
    udid: device.udid,
    name: device.name,
    runtimeId: device.runtimeId,
    osVersion: versionFromRuntimeId(device.runtimeId) ?? '',
    deviceSet: opts.deviceSet,
  };
}

/**
 * The device set a lease lives in: `meta.deviceSet`, or the `SIMLOCK_IOS_DEVICE_SET` entry of
 * `meta.environment` (leases from simlock and the `command` provider). `undefined` = default.
 */
export function deviceSetFromLease(lease: DeviceLease | undefined): string | undefined {
  if (!lease) return undefined;
  const direct = lease.meta.deviceSet;
  if (typeof direct === 'string' && direct) return direct;
  return leaseEnvironment(lease).SIMLOCK_IOS_DEVICE_SET || undefined;
}

async function boot(
  simctl: Simctl,
  udid: string,
  timeoutMs = DEFAULT_BOOT_TIMEOUT_MS,
  signal?: AbortSignal,
) {
  try {
    await simctl.bootAndWait(udid, timeoutMs, signal);
  } catch (cause) {
    throwIfAborted(signal);
    throw tvosError(TvosErrorCode.BOOT_FAILED, `Simulator ${udid} did not boot.`, {
      hint: `Booting can take minutes on a cold machine; raise \`bootTimeoutMs\` (now ${timeoutMs}ms) or check free memory.`,
      docs: DOCS.simulators,
      cause,
    });
  }
}

export function pickRuntime(runtimes: readonly SimRuntime[], osVersion?: string): SimRuntime {
  const tvos = runtimes
    .filter((r) => r.isAvailable && (r.platform === 'tvOS' || isTvosRuntime(r.identifier)))
    .sort((a, b) => compareVersions(b.version, a.version));
  const match = osVersion ? tvos.find((r) => versionMatches(r.version, osVersion)) : tvos[0];
  if (!match) {
    const installed = tvos.map((r) => r.version).join(', ') || 'none';
    throw tvosError(
      TvosErrorCode.RUNTIME_MISSING,
      `No installed tvOS simulator runtime${osVersion ? ` matches ${osVersion}` : ''} (installed: ${installed}).`,
      {
        hint: 'Install one with `xcodebuild -downloadPlatform tvOS`, or change `osVersion`.',
        docs: DOCS.simulators,
      },
    );
  }
  return match;
}

export function pickDeviceType(
  types: readonly SimDeviceType[],
  runtime: SimRuntime,
  model?: string,
): SimDeviceType {
  const supported = (t: SimDeviceType) =>
    !runtime.supportedDeviceTypeIds || runtime.supportedDeviceTypeIds.includes(t.identifier);
  const appleTvs = types.filter((t) => isAppleTv(t) && supported(t));
  const pick = model
    ? appleTvs.find((t) => t.name === model)
    : (DEFAULT_TVOS_MODELS.map((name) => appleTvs.find((t) => t.name === name)).find(Boolean) ??
      appleTvs[0]);
  if (!pick) {
    throw tvosError(
      TvosErrorCode.DEVICE_TYPE_MISSING,
      `${model ? `Device type "${model}" is not` : 'No Apple TV device type is'} available for ${runtime.name}.`,
      {
        hint: `Use one of: ${appleTvs.map((t) => t.name).join(', ') || '(none; reinstall the tvOS runtime)'}.`,
        docs: DOCS.simulators,
      },
    );
  }
  return pick;
}

function isAppleTv(t: SimDeviceType): boolean {
  return t.productFamily === 'Apple TV' || t.identifier.includes('Apple-TV');
}

/** `18` matches `18.4`, `18.4` matches `18.4` and `18.4.1`, not `18.40`. */
export function versionMatches(version: string, requested: string): boolean {
  const have = version.split('.');
  return requested.split('.').every((part, i) => have[i] === part);
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}
