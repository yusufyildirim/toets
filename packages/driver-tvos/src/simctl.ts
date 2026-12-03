import {
  defaultRunner,
  tail,
  type CommandResult,
  type CommandRunner,
  type SpawnedProcess,
  type SpawnOptions,
} from './command.js';
import { DOCS, TvosErrorCode, tvosError } from './errors.js';

export interface SimDevice {
  readonly udid: string;
  readonly name: string;
  /** e.g. `Booted`, `Shutdown`, `Booting`. */
  readonly state: string;
  readonly isAvailable: boolean;
  readonly runtimeId: string;
  readonly deviceTypeId: string | undefined;
}

export interface SimDeviceType {
  readonly name: string;
  readonly identifier: string;
  readonly productFamily: string | undefined;
}

export interface SimRuntime {
  readonly identifier: string;
  readonly name: string;
  readonly version: string;
  readonly platform: string;
  readonly isAvailable: boolean;
  readonly supportedDeviceTypeIds: readonly string[] | undefined;
}

/** How long `simctl shutdown` may take before it is killed (a wedged simulator). */
export const SHUTDOWN_TIMEOUT_MS = 15_000;
/**
 * Time limit of a `simctl` call that sets none: a wedged CoreSimulatorService never answers,
 * and nothing may wait on it forever.
 */
export const SIMCTL_TIMEOUT_MS = 120_000;

/**
 * Thin, typed wrapper over `xcrun simctl`. `deviceSet` targets a custom CoreSimulator device
 * set (`simctl --set <path>`) such as one owned by a lease broker. Every call is bounded
 * ({@link SIMCTL_TIMEOUT_MS} unless it sets its own limit).
 */
export class Simctl {
  constructor(
    readonly deviceSet: string | undefined = undefined,
    private readonly runner: CommandRunner = defaultRunner,
    /** Aborts every call of this `Simctl` (see {@link withSignal}). */
    readonly signal?: AbortSignal,
  ) {}

  /**
   * The same device set, with every call aborted (killed, rejecting with the abort reason)
   * when `signal` aborts: for a start that a stopped run must end at once.
   */
  withSignal(signal: AbortSignal | undefined): Simctl {
    if (!signal) return this;
    const both = this.signal ? AbortSignal.any([this.signal, signal]) : signal;
    return new Simctl(this.deviceSet, this.runner, both);
  }

  /** Full argument list for `xcrun`, including the device set. */
  args(subcommand: readonly string[]): string[] {
    return ['simctl', ...(this.deviceSet ? ['--set', this.deviceSet] : []), ...subcommand];
  }

  async exec(
    subcommand: readonly string[],
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const res = await this.run(subcommand, timeoutMs, signal);
    if (res.exitCode !== 0) {
      throw tvosError(
        TvosErrorCode.SIMCTL_FAILED,
        `\`xcrun ${this.args(subcommand).join(' ')}\` failed (exit ${res.exitCode}):\n${tail(res.stderr || res.stdout)}`,
        {
          hint: 'Check that Xcode and its command line tools are selected (`xcode-select -p`) and that the simulator exists in the device set toets uses.',
          docs: DOCS.simulators,
        },
      );
    }
    return res.stdout;
  }

  async listDevices(): Promise<SimDevice[]> {
    const json = parseJson<{ devices?: Record<string, RawDevice[]> }>(
      await this.exec(['list', 'devices', '--json']),
    );
    const out: SimDevice[] = [];
    for (const [runtimeId, devices] of Object.entries(json.devices ?? {})) {
      for (const d of devices) {
        out.push({
          udid: d.udid,
          name: d.name,
          state: d.state,
          isAvailable: d.isAvailable !== false,
          runtimeId,
          deviceTypeId: d.deviceTypeIdentifier,
        });
      }
    }
    return out;
  }

  async listDeviceTypes(): Promise<SimDeviceType[]> {
    const json = parseJson<{ devicetypes?: RawDeviceType[] }>(
      await this.exec(['list', 'devicetypes', '--json']),
    );
    return (json.devicetypes ?? []).map((t) => ({
      name: t.name,
      identifier: t.identifier,
      productFamily: t.productFamily,
    }));
  }

  async listRuntimes(): Promise<SimRuntime[]> {
    const json = parseJson<{ runtimes?: RawRuntime[] }>(
      await this.exec(['list', 'runtimes', '--json']),
    );
    return (json.runtimes ?? []).map((r) => ({
      identifier: r.identifier,
      name: r.name,
      version: r.version,
      platform: r.platform ?? platformFromRuntimeId(r.identifier) ?? 'unknown',
      isAvailable: r.isAvailable !== false,
      supportedDeviceTypeIds: r.supportedDeviceTypes?.map((t) => t.identifier),
    }));
  }

  /** Creates a simulator and returns its UDID. */
  async create(name: string, deviceTypeId: string, runtimeId: string): Promise<string> {
    return (await this.exec(['create', name, deviceTypeId, runtimeId])).trim();
  }

  /**
   * Boots the simulator if needed and waits until it finished booting. Aborting `signal`
   * stops waiting (the simulator keeps booting: shut it down).
   */
  async bootAndWait(udid: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    await this.exec(['bootstatus', udid, '-b'], timeoutMs, signal);
  }

  /** Shuts the simulator down, killing `simctl` after {@link SHUTDOWN_TIMEOUT_MS}. */
  async shutdown(udid: string): Promise<void> {
    await this.exec(['shutdown', udid], SHUTDOWN_TIMEOUT_MS);
  }

  /** Runs `simctl <subcommand>` and returns the raw result; a non-zero exit is not thrown. */
  run(
    subcommand: readonly string[],
    timeoutMs = SIMCTL_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<CommandResult> {
    const signals = [this.signal, signal].filter((s): s is AbortSignal => s !== undefined);
    const both = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    return this.runner.run('xcrun', this.args(subcommand), {
      timeoutMs,
      ...(both ? { signal: both } : {}),
    });
  }

  /** Path of an installed app's bundle, or `null` when the app is not installed. */
  appBundlePath(udid: string, bundleId: string): Promise<string | null> {
    return this.appContainer(udid, bundleId, 'app');
  }

  /** Path of an installed app's data container, or `null` when the app is not installed. */
  appDataPath(udid: string, bundleId: string): Promise<string | null> {
    return this.appContainer(udid, bundleId, 'data');
  }

  private async appContainer(
    udid: string,
    bundleId: string,
    kind: 'app' | 'data',
  ): Promise<string | null> {
    const res = await this.run(['get_app_container', udid, bundleId, kind]);
    return res.exitCode === 0 ? res.stdout.trim() || null : null;
  }

  /** Starts a long-running `simctl` process (log stream, screen recording). */
  spawn(subcommand: readonly string[], opts?: SpawnOptions): SpawnedProcess {
    return this.runner.spawn('xcrun', this.args(subcommand), opts);
  }
}

/** `com.apple.CoreSimulator.SimRuntime.tvOS-27-2` -> `tvOS`. */
export function platformFromRuntimeId(runtimeId: string): string | undefined {
  return /SimRuntime\.([A-Za-z]+)-/.exec(runtimeId)?.[1];
}

/** `com.apple.CoreSimulator.SimRuntime.tvOS-27-2` -> `27.2`. */
export function versionFromRuntimeId(runtimeId: string): string | undefined {
  return /SimRuntime\.[A-Za-z]+-([\d-]+)$/.exec(runtimeId)?.[1]?.replaceAll('-', '.');
}

export function isTvosRuntime(runtimeId: string): boolean {
  return platformFromRuntimeId(runtimeId) === 'tvOS';
}

interface RawDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable?: boolean;
  deviceTypeIdentifier?: string;
}

interface RawDeviceType {
  name: string;
  identifier: string;
  productFamily?: string;
}

interface RawRuntime {
  identifier: string;
  name: string;
  version: string;
  platform?: string;
  isAvailable?: boolean;
  supportedDeviceTypes?: { identifier: string }[];
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw tvosError(TvosErrorCode.SIMCTL_FAILED, 'simctl printed output that is not JSON.', {
      hint: 'Update Xcode; toets needs `simctl list --json`.',
      cause,
    });
  }
}
