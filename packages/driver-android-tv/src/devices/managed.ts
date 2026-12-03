import {
  DevicePool,
  withFileLock,
  type DeviceAcquireOptions,
  type DeviceLease,
  type DeviceProvider,
  type DeviceSpec,
  type WarmDevice,
} from '@toets/core';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { arch, homedir } from 'node:os';
import { join } from 'node:path';
import { Adb } from '../adb.js';
import { nodeCommandRunner, type CommandRunner, type SpawnedProcess } from '../command.js';
import { DOCS, androidError } from '../errors.js';
import { resolveAndroidSdk, type AndroidSdk } from '../sdk.js';

/** Settings of the `managed` device provider (`platforms.androidTV({ managed: { ... } })`). */
export interface ManagedDeviceOptions {
  /** System image tag. Default `android-tv` (`google-tv` images work too). */
  readonly imageTag?: 'android-tv' | 'google-tv';
  /** Image ABI. Default: `arm64-v8a` on arm64 hosts; `x86_64`, then `x86` otherwise. */
  readonly abi?: string;
  /** Boot timeout per emulator. Default 300 000 ms. */
  readonly bootTimeoutMs?: number;
  /** First emulator console port; worker `n` starts searching at `basePort + 2n`. Default 5554. */
  readonly basePort?: number;
  /** Extra `emulator` arguments, e.g. `['-gpu', 'swiftshader_indirect']` on CI. */
  readonly emulatorArgs?: readonly string[];
  /** AVD directory. Default: `ANDROID_AVD_HOME`, then `~/.android/avd`. */
  readonly avdHome?: string;
}

/**
 * Settings of a {@link ManagedDeviceProvider}: the user's `managed` options plus what the
 * runner decides.
 */
export interface ManagedProviderOptions extends ManagedDeviceOptions {
  /**
   * Boot emulators without a window (`-no-window`). Default `true`. The test runner passes
   * Playwright's `headless` (`--headed` shows the window). A warm emulator is adopted only with
   * the same window mode.
   */
  readonly headless?: boolean;
}

/** Name of the snapshot every managed emulator boots from. */
export const CLEAN_SNAPSHOT = 'toets_clean';

/** `emulator` arguments of a worker instance: boots from the clean snapshot, never writes it. */
const READ_ONLY_BOOT = ['-read-only', '-snapshot', CLEAN_SNAPSHOT, '-no-snapshot-save'];

const DEFAULT_MODEL = 'tv_1080p';
const MAX_PORT = 5682;

/** Seams for unit tests, and the runner's warm device registry. */
export interface ManagedDeviceDeps {
  readonly runner?: CommandRunner;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Warm device registry with the run's reuse policy (`DeviceProviderContext.pool`). Default: a
   * pool with the `never` policy.
   */
  readonly pool?: DevicePool;
  readonly isPortFree?: (port: number) => Promise<boolean>;
  readonly log?: (message: string) => void;
  /** Pause between boot and saving the clean snapshot. Default 10 000 ms. */
  readonly settleMs?: number;
  /** Host CPU architecture override for ABI selection. Defaults to `os.arch()`. */
  readonly hostArch?: string;
}

interface ManagedDevice {
  /** Registry key, lease lock and journal: `android-tv:emulator-<console port>`. */
  readonly key: string;
  readonly avd: string;
  readonly serial: string;
  readonly port: number;
  /** Set when this provider booted it; adopted emulators are stopped through adb and `pid`. */
  readonly proc: SpawnedProcess | undefined;
  readonly pid: number | undefined;
}

/**
 * Creates, boots and stops Android TV emulators, one per worker, keeping them warm across
 * workers and runs as the reuse policy allows (see `DevicePool` in `@toets/core`).
 *
 * - The AVD (`toets_<model>_api<level>_<tag>`) is created from an installed system image.
 * - On first use it is cold-booted once and saved as the `toets_clean` snapshot.
 * - Workers boot `-read-only` instances from that snapshot: several run at once, none can
 *   modify it, and boots take seconds.
 * - A warm emulator of the same AVD, window mode and arguments is adopted as it is: no
 *   snapshot load (read-only instances refuse it and would restart, losing the installed app
 *   and the UiAutomator2 server).
 * - Each console port is leased with a lock, so parallel workers and checkouts never boot on,
 *   or adopt, the same emulator.
 */
export class ManagedDeviceProvider implements DeviceProvider {
  private readonly runner: CommandRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly pool: DevicePool;
  private readonly devices: ManagedDevice[] = [];
  private sdkCache: AndroidSdk | undefined;

  constructor(
    private readonly options: ManagedProviderOptions = {},
    private readonly sdkRoot?: string,
    private readonly deps: ManagedDeviceDeps = {},
  ) {
    this.runner = deps.runner ?? nodeCommandRunner;
    this.env = deps.env ?? process.env;
    this.pool = deps.pool ?? new DevicePool({ platform: 'android-tv', reuse: 'never' });
  }

  async acquire(spec: DeviceSpec, opts: DeviceAcquireOptions): Promise<DeviceLease> {
    const image = this.resolveImage(spec);
    const avd = avdName(image.model, image.api, image.tag);
    const profile = this.profile(avd);

    const warm = await this.pool.adopt(profile, (d) => this.isRunning(d.address, avd));
    if (warm) {
      const device = this.track(warm, avd);
      this.deps.log?.(`android-tv: adopted warm emulator ${device.serial}`);
      return this.lease(device, image.api, true);
    }
    if (this.pool.keepsDevices) await this.stopOtherProfiles(avd, profile);
    await this.ensureCleanSnapshot(avd, image);
    const device = await this.boot(avd, profile, opts.parallelIndex);
    return this.lease(device, image.api, false);
  }

  /** Releases every device this provider still holds (see the lease's `release`). */
  async dispose(): Promise<void> {
    await Promise.all([...this.devices].map((d) => this.releaseDevice(d)));
  }

  /**
   * What a warm emulator must match to be adopted: the AVD (and its directory), the window mode
   * and the extra emulator arguments, all fixed at boot.
   */
  private profile(avd: string): string {
    const window = this.options.headless === false ? 'window' : 'no-window';
    return JSON.stringify([avd, this.avdHome, window, ...(this.options.emulatorArgs ?? [])]);
  }

  private track(record: WarmDevice, avd: string): ManagedDevice {
    const device: ManagedDevice = {
      key: record.key,
      avd,
      serial: record.address,
      port: Number(record.meta.port),
      proc: undefined,
      pid: record.pid,
    };
    this.devices.push(device);
    return device;
  }

  /** Whether `serial` is online and runs `avd`. */
  private async isRunning(serial: string, avd: string): Promise<boolean> {
    if (!(await this.runningEmulators()).includes(serial)) return false;
    const name = await this.adb(serial)
      .emu(['avd', 'name'], 10_000)
      .catch(() => '');
    return name.split(/\r?\n/)[0]?.trim() === avd;
  }

  /**
   * Stops warm emulators of this AVD booted with another window mode or arguments (`--headed`
   * now, headless before), so switching does not leave the old ones running beside new ones.
   * Emulators kept under `always` are left alone unless this run is under `always` too.
   */
  private async stopOtherProfiles(avd: string, profile: string): Promise<void> {
    const stoppable = async (d: WarmDevice) =>
      d.meta.avd === avd &&
      d.profile !== profile &&
      (d.reuse !== 'always' || this.pool.reuse === 'always') &&
      (await this.pool.mayTake(d));
    for (const record of await this.pool.list()) {
      if (!(await stoppable(record)) || !(await this.pool.lock(record.key))) continue;
      // Decide again on the record as it is now that it is ours.
      const current = await this.pool.get(record.key);
      if (!current || !(await stoppable(current))) {
        await this.pool.unlock(record.key);
        continue;
      }
      this.deps.log?.(`android-tv: stopping ${current.address}, booted with other settings`);
      const device = this.track(current, avd);
      await this.stopDevice(device);
    }
  }

  private lease(device: ManagedDevice, api: string, adopted: boolean): DeviceLease {
    let released = false;
    return {
      id: `${device.avd}@${device.serial}`,
      platform: 'android-tv',
      address: device.serial,
      meta: { avd: device.avd, port: device.port, api, snapshot: CLEAN_SNAPSHOT, adopted },
      release: async () => {
        if (released) return;
        released = true;
        await this.releaseDevice(device);
      },
    };
  }

  /** Keeps the emulator for the next worker, or stops it, as the reuse policy says. */
  private async releaseDevice(device: ManagedDevice): Promise<void> {
    const i = this.devices.indexOf(device);
    if (i < 0) return;
    this.devices.splice(i, 1);
    if ((await this.pool.release(device.key)) === 'stop') await this.stopDevice(device);
  }

  /**
   * Stops an emulator with `emu kill`, waits until it is gone (SIGKILL to its process group
   * after 30 s) and drops it from the registry. When it can not be confirmed gone, its record
   * stays (the session end retries) and only its lock is released.
   */
  private async stopDevice(device: ManagedDevice): Promise<void> {
    const i = this.devices.indexOf(device);
    if (i >= 0) this.devices.splice(i, 1);
    await this.adb(device.serial)
      .run(['emu', 'kill'], { timeoutMs: 30_000 })
      .catch(() => null);
    let gone: boolean;
    if (device.proc) {
      const exited = device.proc.exited.then(() => true);
      if (!(await within(exited, 30_000, false))) {
        device.proc.kill('SIGKILL');
        if (device.pid) killGroup(device.pid);
      }
      gone = await within(exited, 5_000, false);
    } else {
      gone = await this.waitUntilGone(device).then(
        () => true,
        async () => {
          if (!device.pid) return false;
          killGroup(device.pid);
          return this.waitUntilGone(device, 5_000).then(
            () => true,
            () => false,
          );
        },
      );
    }
    if (gone) await this.pool.forget(device.key);
    else await this.pool.unlock(device.key);
  }

  private get sdk(): AndroidSdk {
    this.sdkCache ??= resolveAndroidSdk(this.sdkRoot, this.env);
    return this.sdkCache;
  }

  private adb(serial: string): Adb {
    return new Adb(this.runner, this.sdk.adb, serial, this.env);
  }

  private get avdHome(): string {
    return (
      this.options.avdHome ??
      this.env.ANDROID_AVD_HOME ??
      join(this.env.ANDROID_USER_HOME ?? join(homedir(), '.android'), 'avd')
    );
  }

  /** Picks the system image from the spec (`osVersion` = API level, `model` = device profile). */
  resolveImage(spec: DeviceSpec): {
    api: string;
    tag: string;
    abi: string;
    model: string;
    pkg: string;
  } {
    const tag = this.options.imageTag ?? 'android-tv';
    const abis = this.options.abi
      ? [this.options.abi]
      : (this.deps.hostArch ?? arch()) === 'arm64'
        ? ['arm64-v8a']
        : ['x86_64', 'x86'];
    const model = spec.model ?? DEFAULT_MODEL;
    const imagesDir = join(this.sdk.root, 'system-images');
    const findInstalled = (abi: string) =>
      existsSync(imagesDir)
        ? readdirSync(imagesDir)
            .filter((d) => existsSync(join(imagesDir, d, tag, abi)))
            .map((d) => d.replace(/^android-/, ''))
        : [];
    for (const abi of abis) {
      const installed = findInstalled(abi);
      const api =
        spec.osVersion ?? installed.sort((a, b) => Number.parseFloat(b) - Number.parseFloat(a))[0];
      if (api && installed.includes(api)) {
        return { api, tag, abi, model, pkg: `system-images;android-${api};${tag};${abi}` };
      }
    }
    const abi = abis.at(-1)!;
    const installed = [...new Set(abis.flatMap(findInstalled))];
    const pkg = `system-images;android-${spec.osVersion ?? '<api>'};${tag};${abi}`;
    throw androidError(
      'ANDROID_SYSTEM_IMAGE_MISSING',
      `No ${tag} system image for API ${spec.osVersion ?? '(any)'} (${abis.join(' / ')}) is installed.`,
      {
        hint: `Install it with \`sdkmanager "${pkg}"\`. Installed ${tag} images: ${installed.join(', ') || 'none'}.`,
        docs: DOCS.devices,
      },
    );
  }

  private async ensureCleanSnapshot(
    avd: string,
    image: { pkg: string; model: string },
  ): Promise<void> {
    const avdDir = join(this.avdHome, `${avd}.avd`);
    const snapshotDir = join(avdDir, 'snapshots', CLEAN_SNAPSHOT);
    if (existsSync(snapshotDir)) return;
    await mkdir(this.avdHome, { recursive: true });
    await withFileLock(join(this.avdHome, `${avd}.toets-lock`), async () => {
      if (!existsSync(join(this.avdHome, `${avd}.ini`))) await this.createAvd(avd, image);
      if (existsSync(snapshotDir)) return;
      this.deps.log?.(
        `android-tv: cold-booting ${avd} once to create the ${CLEAN_SNAPSHOT} snapshot`,
      );
      const port = await this.claimPort(0);
      let proc: SpawnedProcess | undefined;
      const adb = this.adb(`emulator-${port}`);
      try {
        proc = this.spawnEmulator(avd, port, ['-no-snapshot-load'], false);
        await this.waitForBootOrExit(adb, proc, avd);
        // Let the launcher and boot-time jobs settle so the snapshot starts quiet, then re-verify
        // system_server is still healthy before persisting the clean snapshot.
        await new Promise((r) => setTimeout(r, this.deps.settleMs ?? 10_000));
        await this.waitForBootOrExit(adb, proc, avd);
        await adb.emu(['avd', 'snapshot', 'save', CLEAN_SNAPSHOT]);
      } finally {
        if (proc) {
          await adb.run(['emu', 'kill'], { timeoutMs: 30_000 }).catch(() => null);
          await within(proc.exited, 30_000, null);
          proc.kill('SIGKILL');
        }
        await this.pool.unlock(portKey(port));
      }
    });
  }

  private async createAvd(avd: string, image: { pkg: string; model: string }): Promise<void> {
    const res = await this.runner.run(
      this.sdk.avdmanager,
      ['create', 'avd', '--name', avd, '--package', image.pkg, '--device', image.model, '--force'],
      // avdmanager asks whether to create a custom hardware profile.
      { input: 'no\n', env: { ...this.env, ANDROID_AVD_HOME: this.avdHome }, timeoutMs: 120_000 },
    );
    if (res.exitCode !== 0) {
      throw androidError(
        'ANDROID_AVD_FAILED',
        `Creating AVD ${avd} failed: ${(res.stderr || res.stdout).trim()}`,
        {
          hint: `Check that the device profile '${image.model}' exists (\`avdmanager list device\`) and cmdline-tools are installed.`,
          docs: DOCS.devices,
        },
      );
    }
  }

  /** Boots a read-only instance from the clean snapshot on a leased port and registers it. */
  private async boot(avd: string, profile: string, slot: number): Promise<ManagedDevice> {
    const port = await this.claimPort(slot);
    const serial = `emulator-${port}`;
    let proc: SpawnedProcess;
    try {
      proc = this.spawnEmulator(avd, port, READ_ONLY_BOOT, this.pool.keepsDevices);
    } catch (err) {
      await this.pool.unlock(portKey(port));
      throw err;
    }
    const device: ManagedDevice = { key: portKey(port), avd, serial, port, proc, pid: proc.pid };
    this.devices.push(device);
    try {
      await this.pool.register({
        key: device.key,
        address: serial,
        profile,
        stop: {
          command: this.sdk.adb,
          args: ['-s', serial, 'emu', 'kill'],
          ...(this.env.ANDROID_ADB_SERVER_PORT
            ? { env: { ANDROID_ADB_SERVER_PORT: this.env.ANDROID_ADB_SERVER_PORT } }
            : {}),
        },
        ...(proc.pid ? { pid: proc.pid } : {}),
        // Read-only boots from the clean snapshot: nothing done to it survives a stop.
        resetsOnStop: true,
        meta: { avd, port },
      });
      await this.waitForBootOrExit(this.adb(serial), proc, avd);
    } catch (err) {
      await this.stopDevice(device);
      throw err;
    }
    return device;
  }

  private async runningEmulators(): Promise<string[]> {
    const res = await this.runner.run(this.sdk.adb, ['devices'], { env: this.env });
    return res.stdout
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter(([serial, state]) => serial?.startsWith('emulator-') && state === 'device')
      .map(([serial]) => serial!);
  }

  /**
   * Leases a free console port pair (console and adb), searching from `basePort + 2 * slot`.
   * The port's lock keeps parallel workers and other checkouts off it while this one boots.
   */
  private async claimPort(slot: number): Promise<number> {
    const base = this.options.basePort ?? 5554;
    const taken = new Set([
      ...(await this.runningEmulators()),
      ...this.devices.map((d) => d.serial),
    ]);
    const isFree = this.deps.isPortFree ?? isPortFree;
    for (let port = base + 2 * slot; port <= MAX_PORT; port += 2) {
      if (taken.has(`emulator-${port}`)) continue;
      if (!(await this.pool.lock(portKey(port)))) continue;
      if ((await isFree(port)) && (await isFree(port + 1))) return port;
      await this.pool.unlock(portKey(port));
    }
    throw androidError(
      'ANDROID_EMULATOR_FAILED',
      `No free emulator port from ${base} to ${MAX_PORT}.`,
      {
        hint: 'Too many emulators are running. Stop unused ones or lower the worker count.',
        docs: DOCS.devices,
      },
    );
  }

  /**
   * Starts an emulator with its output in a log file (never piped through this process).
   * `detached` lets it outlive the worker, and a Ctrl+C in the terminal, to stay warm.
   */
  private spawnEmulator(
    avd: string,
    port: number,
    extra: readonly string[],
    detached: boolean,
  ): SpawnedProcess {
    const args = [
      '-avd',
      avd,
      '-port',
      String(port),
      '-no-boot-anim',
      '-no-audio',
      ...(this.options.headless === false ? [] : ['-no-window']),
      ...extra,
      ...(this.options.emulatorArgs ?? []),
    ];
    this.deps.log?.(`android-tv: starting emulator ${avd} on port ${port}`);
    return this.runner.spawn(this.sdk.emulator, args, {
      env: { ...this.env, ANDROID_AVD_HOME: this.avdHome },
      detached,
      logFile: join(this.avdHome, `${avd}.avd`, `toets-emulator-${port}.log`),
    });
  }

  private async waitForBootOrExit(adb: Adb, proc: SpawnedProcess, avd: string): Promise<void> {
    const timeoutMs = this.options.bootTimeoutMs ?? 300_000;
    const abort = new AbortController();
    const exit = proc.exited.then((code) => {
      throw androidError(
        'ANDROID_EMULATOR_FAILED',
        `Emulator ${avd} exited (code ${code}) while booting.`,
        {
          hint: `See ${join(this.avdHome, `${avd}.avd`)}/toets-emulator-*.log. On Linux, check KVM access.`,
          docs: DOCS.devices,
        },
      );
    });
    try {
      await Promise.race([adb.waitForBoot(timeoutMs, 1000, abort.signal), exit]);
    } finally {
      abort.abort();
    }
  }

  /** Waits until adb no longer lists the emulator and its console ports are free. */
  private async waitUntilGone(device: ManagedDevice, timeoutMs = 30_000): Promise<void> {
    const isFree = this.deps.isPortFree ?? isPortFree;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const listed = (await this.runningEmulators()).includes(device.serial);
      if (!listed && (await isFree(device.port)) && (await isFree(device.port + 1))) return;
      if (Date.now() > deadline) {
        throw androidError(
          'ANDROID_EMULATOR_FAILED',
          `Emulator ${device.serial} did not stop within ${timeoutMs}ms.`,
          {
            hint: `Stop it by hand (\`adb -s ${device.serial} emu kill\`) and run again.`,
            docs: DOCS.devices,
          },
        );
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/** AVD name for an image: `toets_tv_1080p_api33_android-tv`. */
export function avdName(model: string, api: string, tag: string): string {
  return `toets_${model}_api${api}_${tag}`.replace(/[^\w.-]/g, '_');
}

/**
 * Registry key, lease lock and journal of the emulator on a console port: the same
 * `android-tv:<serial>` the driver keeps its journal and install records under.
 */
function portKey(port: number): string {
  return `android-tv:emulator-${port}`;
}

/** SIGKILL to a process group (a detached emulator leads its own), else to the process. */
function killGroup(pid: number): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
      return;
    } catch {
      // Not a group leader, or already gone.
    }
  }
}

/** `promise`, or `fallback` once `ms` passed; the timer never outlives the race. */
async function within<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<F>((r) => {
        timer = setTimeout(() => r(fallback), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
