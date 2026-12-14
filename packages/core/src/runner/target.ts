import { mkdir } from 'node:fs/promises';
import type { SdkHost } from '@toets/protocol';
import { createSdkHost } from '@toets/protocol/host';
import type { DeviceLease } from '../devices.js';
import type { AppTargetConfig, Driver, DriverModule } from '../driver.js';
import { ToetsError, packageDocsLink } from '../errors.js';
import type { MockServerConfig, MockServerLike } from '../mock.js';
import type { Platform } from '../platform.js';
import { throwIfAborted } from '../process/abort.js';
import { Teardown } from '../process/teardown.js';
import { AppRuntime, serviceHostname } from '../runtime/app.js';
import type { IdleOptions, KeyOverrides, RemoteOptions, Timeouts } from '../runtime/options.js';
import { selectDeviceProvider, type DeviceSelection } from './devices.js';
import { loadDriverModule } from './load.js';

/**
 * Creates the host-side mock server from the `mock` settings; `createMockServer` from
 * `@toets/mock` fits (runners pass it the MSW handlers the user configured).
 */
export type MockServerFactory = (opts: MockServerConfig) => Promise<MockServerLike>;

/**
 * A port to listen on: a number (`0`: a free port), or a function of the worker's slot for
 * setups that forward known ports to the test host, e.g. `({ parallelIndex }) => 9400 + parallelIndex`.
 */
export type PortOption = number | ((worker: { readonly parallelIndex: number }) => number);

/**
 * Where apps reach the test host's services, the SDK host and the mock server. Both listen on
 * loopback by default and are handed to the app as `localhost`, which the host's own browser,
 * the tvOS simulator and Android emulators (through `adb reverse`) reach. A browser or device on
 * another machine can not: listen on an interface it can reach and hand it that address.
 */
export interface ServicesConfig {
  /**
   * Interface the SDK host and the mock server listen on, e.g. `192.168.1.20`, or `0.0.0.0`
   * for every interface. Default: loopback only. The mock server forwards what it does not mock:
   * expose it only on a network you trust.
   */
  readonly listen?: string;
  /**
   * Host name or IP address the app reaches them at, put into `sdkUrl` and `mockUrl` of the
   * launch payload, e.g. `192.168.1.20` or a tunnel's host name. Only the host: a scheme or a
   * port fails the target at start (`INVALID_SERVICE_ADDRESS`). Default: the address they listen
   * on (`localhost` for loopback and `0.0.0.0`).
   */
  readonly address?: string;
}

/**
 * Runtime options every runner understands: the `toets` options of the test config, which the
 * MCP server reads too.
 */
export interface RuntimeConfig {
  /**
   * In-app SDK. When on, each launch issues a token and waits for the app to connect, adding
   * the SDK capabilities (idle sync, media, launch states, logs) and the app's view of focus.
   * Default off.
   */
  readonly sdk?:
    | boolean
    | {
        /** Port of the SDK host. Default: a free port. */
        readonly port?: PortOption;
        /** Custom host factory; default `createSdkHost` from `@toets/protocol/host`. */
        readonly createHost?: (opts: { port?: number; host?: string }) => Promise<SdkHost>;
      };
  /**
   * Host-side network mocking with `@toets/mock` (`network.mock`): `true`, or the server
   * settings (baseline handlers, unhandled request policy, ...). Default off.
   */
  readonly mock?:
    | boolean
    | (Omit<MockServerConfig, 'port' | 'host'> & {
        /** Port of the mock server. Default: a free port. */
        readonly port?: PortOption;
        /** Custom server factory; default `createMockServer` from `@toets/mock`. */
        readonly createServer?: MockServerFactory;
      });
  /**
   * Where apps reach the SDK host and the mock server. Only remote targets (a browser or device
   * on another machine) need it. Default: loopback, handed to the app as `localhost`.
   */
  readonly services?: ServicesConfig;
  /**
   * App-level key overrides: how a semantic key is performed when the app maps it to another
   * gesture, e.g. `{ FAST_FORWARD: { as: Key.RIGHT, holdMs: 800 } }`. Flagged in reports.
   */
  readonly keyOverrides?: KeyOverrides;
  readonly timeouts?: Partial<Timeouts>;
  readonly idle?: Partial<IdleOptions>;
  readonly remote?: Partial<RemoteOptions>;
}

/**
 * Merges an on/off-or-settings option: `false` turns it off, `true` keeps the base settings,
 * settings merge key by key over the base ones.
 */
function mergeToggle<S extends object>(
  base: boolean | S | undefined,
  over: boolean | S | undefined,
): boolean | S | undefined {
  if (over === undefined || over === false) return over ?? base;
  const settings = typeof base === 'object' ? base : undefined;
  if (over === true) return settings ?? true;
  return { ...settings, ...over };
}

/**
 * Merges runtime options: `over` wins, nested option groups merge key by key. `sdk` and `mock`
 * settings merge too, so a project's `mock: { port }` keeps the shared baseline handlers.
 */
export function mergeRuntimeConfig<T extends RuntimeConfig>(base: T, over: T): T {
  const sdk = mergeToggle(base.sdk, over.sdk);
  const mock = mergeToggle(base.mock, over.mock);
  return {
    ...base,
    ...over,
    ...(sdk === undefined ? {} : { sdk }),
    ...(mock === undefined ? {} : { mock }),
    services: { ...base.services, ...over.services },
    keyOverrides: { ...base.keyOverrides, ...over.keyOverrides },
    timeouts: { ...base.timeouts, ...over.timeouts },
    idle: { ...base.idle, ...over.idle },
    remote: { ...base.remote, ...over.remote },
  };
}

/** One app target to run: driver, app, device and runtime options. */
export interface TargetConfig {
  /** Expected platform; the driver module must drive it. Default: whatever the driver drives. */
  readonly platform?: Platform;
  /** Driver package name, path relative to `configDir`, or the `DriverModule` itself. */
  readonly driver: string | DriverModule<never>;
  /** The driver's own options, passed to `createDriver` and `createDeviceProvider`. */
  readonly driverOptions?: Readonly<Record<string, unknown>>;
  readonly app?: AppTargetConfig;
  /** What the device provider is asked for. */
  readonly device?: { readonly model?: string; readonly osVersion?: string };
  /** Default: `managed` when the driver provides devices. */
  readonly devices?: DeviceSelection;
  readonly options?: RuntimeConfig;
  /**
   * Run without a visible window (browser, emulator): Playwright's `headless` in the test
   * runner. Default: each driver's own (headless for web and Android TV; tvOS always shows the
   * Simulator window).
   */
  readonly headless?: boolean;
}

export interface TargetContext {
  /** Playwright's worker index (`0` outside the test runner). */
  readonly workerIndex: number;
  /** Worker slot: picks the external device and command lease. `0` outside the test runner. */
  readonly parallelIndex: number;
  /** Directory driver paths and relative app paths resolve against. */
  readonly configDir: string;
  readonly artifactsDir: string;
  readonly log: (message: string) => void;
  /**
   * Mock server factory used when `options.mock` is on without its own `createServer`. The core
   * does not depend on `@toets/mock`; runners pass its `createMockServer`.
   */
  readonly createMockServer?: MockServerFactory;
  /**
   * Aborts the start: the device lease and the driver start stop waiting, what already started
   * is stopped, and `start` rejects with the abort reason. Runners abort it when the run is
   * stopped before the target is up.
   */
  readonly signal?: AbortSignal;
  /**
   * Time limit of the cleanup of a failed or aborted start, as {@link TargetStopOptions.timeoutMs}.
   * Default {@link TARGET_STOP_TIMEOUT_MS}.
   */
  readonly stopTimeoutMs?: number;
}

/** Default time limit of {@link RunningTarget.stop} (and of the cleanup of a failed start). */
export const TARGET_STOP_TIMEOUT_MS = 20_000;
/** Most of the teardown budget kept for releasing the device, which comes last. */
const DEVICE_RESERVE_MS = 10_000;

/** Options of {@link RunningTarget.stop}. */
export interface TargetStopOptions {
  /**
   * How long the whole teardown may take, default {@link TARGET_STOP_TIMEOUT_MS}. Up to half
   * of it (10 s at most) is kept for releasing the device lease, so a hung driver never eats
   * the device's share. Steps still running when their share is spent are left to finish on
   * their own, and to the process reaper should the process exit: it stops their processes
   * and releases their devices.
   */
  readonly timeoutMs?: number;
}

/**
 * A device address fit for logs: a URL (a DevTools or WebDriver endpoint) loses its user info,
 * query and fragment, which can carry credentials or tokens. Anything else (a serial, a UDID, a
 * `host:port`) is logged as is.
 * @internal
 */
export function redactAddress(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return address;
  }
  // `localhost:5555` parses as a scheme with an opaque path: no secrets there.
  if (url.host === '') return address;
  const userinfo = url.username !== '' || url.password !== '';
  if (!userinfo && url.search === '' && url.hash === '') return address;
  const query = url.search === '' ? '' : '?***';
  return `${url.protocol}//${userinfo ? '***@' : ''}${url.host}${url.pathname}${query}`;
}

/** The port a {@link PortOption} names for this worker; `undefined` when unset. */
function resolvePort(
  port: PortOption | undefined,
  service: string,
  parallelIndex: number,
): number | undefined {
  const value = typeof port === 'function' ? port({ parallelIndex }) : port;
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new ToetsError(
      'INVALID_PORT',
      `The ${service} port is ${String(value)}, which is no port number.`,
      {
        hint: 'Use an integer from 0 (a free port) to 65535, or a function of `parallelIndex` returning one.',
        docs: packageDocsLink('test', 'config'),
      },
    );
  }
  return value;
}

/** Where a service listens: its port and the `services.listen` interface. */
interface ListenAt {
  readonly host: string | undefined;
  readonly parallelIndex: number;
}

async function startSdkHost(
  sdk: RuntimeConfig['sdk'],
  at: ListenAt,
  log: (m: string) => void,
): Promise<SdkHost | undefined> {
  if (!sdk) return undefined;
  const port = resolvePort(
    typeof sdk === 'object' ? sdk.port : undefined,
    'SDK host',
    at.parallelIndex,
  );
  const opts = {
    ...(port === undefined ? {} : { port }),
    ...(at.host === undefined ? {} : { host: at.host }),
  };
  if (typeof sdk === 'object' && sdk.createHost) return sdk.createHost(opts);
  return createSdkHost({
    ...opts,
    onEvent: (e) => {
      if (e.type === 'rejected') log(`SDK host rejected a connection (${e.reason}): ${e.message}`);
      else if (e.type === 'session') log(`SDK connected: ${e.hello.sdk} (${e.hello.framework})`);
      else if (e.type === 'session-closed') log(`SDK session closed: ${e.code} ${e.reason}`);
    },
  });
}

async function startMockServer(
  mock: RuntimeConfig['mock'],
  at: ListenAt,
  fallback: MockServerFactory | undefined,
): Promise<MockServerLike | undefined> {
  if (!mock) return undefined;
  const { createServer, port, ...settings } = typeof mock === 'object' ? mock : {};
  const resolved = resolvePort(port, 'mock server', at.parallelIndex);
  const opts: MockServerConfig = Object.fromEntries(
    Object.entries({ ...settings, port: resolved, host: at.host }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  const create = createServer ?? fallback;
  if (!create) {
    throw new ToetsError('MOCK_UNAVAILABLE', 'Network mocking is on, but no mock server is set.', {
      hint: 'Pass `createMockServer` from @toets/mock to startTarget, or set `mock.createServer`.',
      docs: packageDocsLink('core', 'network'),
    });
  }
  return create(opts);
}

/**
 * A running target: device lease, started driver, mock server, SDK host and the app runtime.
 * What one Playwright worker or one MCP session owns.
 */
export class RunningTarget {
  private constructor(
    readonly runtime: AppRuntime,
    readonly module: DriverModule,
    readonly lease: DeviceLease | undefined,
    private readonly teardown: TargetTeardown,
  ) {}

  get driver(): Driver {
    return this.runtime.driver;
  }

  /**
   * Starts everything a target needs, in order: device lease, driver session, mock server, SDK
   * host, runtime. When a step fails or `ctx.signal` aborts, what already started is stopped
   * (within `ctx.stopTimeoutMs`) before the error is rethrown.
   */
  static async start(config: TargetConfig, ctx: TargetContext): Promise<RunningTarget> {
    const teardown: TargetTeardown = {
      session: new Teardown({ log: ctx.log }),
      device: new Teardown({ stepMs: Infinity, log: ctx.log }),
    };
    const options = config.options ?? {};
    const driverOptions = config.driverOptions ?? {};
    const signal = ctx.signal;
    try {
      throwIfAborted(signal);
      // Checked before anything starts: a typo must not cost a device lease first.
      if (options.services?.address !== undefined) serviceHostname(options.services.address);
      await mkdir(ctx.artifactsDir, { recursive: true });
      const module = await loadDriverModule(config.driver, ctx.configDir, config.platform);

      const headless = config.headless === undefined ? {} : { headless: config.headless };
      const provider = selectDeviceProvider(config.devices, module, driverOptions, headless);
      let lease: DeviceLease | undefined;
      if (provider) {
        teardown.device.add('disposing the device provider', () => provider.dispose());
        lease = await provider.acquire(
          { ...config.device, platform: module.platform },
          {
            workerIndex: ctx.workerIndex,
            parallelIndex: ctx.parallelIndex,
            ...(signal ? { signal } : {}),
          },
        );
        const held = lease;
        teardown.device.add('releasing the device', () => held.release());
        ctx.log(`leased ${module.platform} device ${redactAddress(lease.address)}`);
        throwIfAborted(signal);
      }

      const driver = await module.createDriver(driverOptions, {
        app: config.app ?? {},
        configDir: ctx.configDir,
        ...(lease ? { device: lease } : {}),
        workerIndex: ctx.workerIndex,
        artifactsDir: ctx.artifactsDir,
        ...headless,
        log: ctx.log,
      });
      // Bounded by the driver's own steps and the teardown budget it gets.
      teardown.session.add('stopping the driver', (s) => driver.stop({ signal: s }), {
        timeoutMs: Infinity,
      });
      await driver.start(signal ? { signal } : undefined);
      throwIfAborted(signal);

      const listenAt: ListenAt = {
        host: options.services?.listen,
        parallelIndex: ctx.parallelIndex,
      };
      const mock = await startMockServer(options.mock, listenAt, ctx.createMockServer);
      if (mock) teardown.session.add('closing the mock server', () => mock.close());
      throwIfAborted(signal);
      const sdkHost = await startSdkHost(options.sdk, listenAt, ctx.log);
      if (sdkHost) teardown.session.add('closing the SDK host', () => sdkHost.close());
      throwIfAborted(signal);

      const runtime = new AppRuntime({
        driver,
        sdkHost,
        mock,
        serviceAddress: options.services?.address,
        keyOverrides: options.keyOverrides,
        timeouts: options.timeouts,
        idle: options.idle,
        remote: options.remote,
        log: ctx.log,
      });
      // Its own steps are bounded (5 s each).
      teardown.session.add('disposing the runtime', () => runtime.dispose(), {
        timeoutMs: 10_000,
      });
      return new RunningTarget(runtime, module, lease, teardown);
    } catch (error) {
      await RunningTarget.dispose(teardown, ctx.log, ctx.stopTimeoutMs ?? TARGET_STOP_TIMEOUT_MS);
      throw error;
    }
  }

  /**
   * Runs the teardown within `timeoutMs`: the session (runtime, SDK host, mock server, driver)
   * first, then the device, which keeps up to half of the budget (10 s at most) for itself.
   */
  private static async dispose(
    teardown: TargetTeardown,
    log: (message: string) => void,
    timeoutMs: number,
  ): Promise<void> {
    // AbortSignal.timeout only takes whole milliseconds.
    const total = Math.max(0, Math.floor(timeoutMs));
    const deadline = Date.now() + total;
    const reserve = Math.min(DEVICE_RESERVE_MS, Math.floor(total / 2));
    const sessionBudget = AbortSignal.timeout(total - reserve);
    const errors = await teardown.session.run({ signal: sessionBudget });
    const deviceBudget = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
    errors.push(...(await teardown.device.run({ signal: deviceBudget })));
    for (const e of errors) log(`teardown: ${e}`);
    if (sessionBudget.aborted || deviceBudget.aborted) {
      log(
        `teardown did not finish within ${timeoutMs}ms; the rest runs on, and the process reaper finishes it should this process exit`,
      );
    }
  }

  /**
   * Stops everything in reverse start order, within `opts.timeoutMs`. Teardown errors are
   * logged, never thrown.
   */
  async stop(log: (message: string) => void, opts: TargetStopOptions = {}): Promise<void> {
    await RunningTarget.dispose(this.teardown, log, opts.timeoutMs ?? TARGET_STOP_TIMEOUT_MS);
  }
}

/** What stops a target: its session first, then its device (see `RunningTarget.dispose`). */
interface TargetTeardown {
  readonly session: Teardown;
  readonly device: Teardown;
}
