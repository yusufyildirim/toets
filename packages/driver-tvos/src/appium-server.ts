import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { appiumHome, freePort, startLocalAppiumServer, type AppiumStartFailure } from '@toets/core';
import { tail } from './command.js';
import { DOCS, TvosErrorCode, tvosError } from './errors.js';

/** A running Appium server owned by one driver instance. */
export interface AppiumServer {
  /** Base URL, e.g. `http://127.0.0.1:4723/`. */
  readonly url: string;
  readonly logFile: string;
  /**
   * `SIGTERM` to the server's process group, `SIGKILL` after 3 s, or at once when `signal` is
   * aborted. Safe to call twice.
   */
  stop(signal?: AbortSignal): Promise<void>;
}

export interface StartAppiumOptions {
  /** Port to listen on. Default: a free port. */
  readonly port?: number;
  /**
   * `APPIUM_HOME` holding the XCUITest driver. Default: a private home in the OS temp folder
   * that links the pinned dependency.
   */
  readonly home?: string;
  /** Extra Appium CLI arguments. */
  readonly args?: readonly string[];
  /** Default 60000. */
  readonly startTimeoutMs?: number;
  /** Appium server output goes here. */
  readonly logFile: string;
  /** Stops waiting for the server and kills it when aborted. */
  readonly signal?: AbortSignal;
}

const require = createRequire(import.meta.url);

/**
 * Starts the Appium server pinned in this package's dependencies (with the pinned XCUITest
 * driver), as a child process listening on localhost only, in its own process group (its
 * `xcodebuild` and WebDriverAgent helpers stop with it): `startLocalAppiumServer` from
 * `@toets/core`, shared with Android TV. Resolves once `/status` answers.
 */
export async function startAppiumServer(opts: StartAppiumOptions): Promise<AppiumServer> {
  const home = opts.home ?? defaultAppiumHome();
  let server;
  try {
    server = await startLocalAppiumServer({
      main: require.resolve('appium/index.js'),
      home,
      args: ['--use-drivers', 'xcuitest', ...(opts.args ?? [])],
      logFile: opts.logFile,
      ...(opts.port === undefined ? {} : { port: opts.port }),
      ...(opts.startTimeoutMs === undefined ? {} : { startTimeoutMs: opts.startTimeoutMs }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (cause) {
    if (opts.signal?.aborted) throw cause;
    const output = (cause as Partial<AppiumStartFailure>).output ?? '';
    throw tvosError(
      TvosErrorCode.APPIUM_START_FAILED,
      `${(cause as Error).message}\n${tail(output)}`,
      {
        hint: `Full log: ${opts.logFile}. Make sure the port is free and APPIUM_HOME (${home}) contains appium-xcuitest-driver.`,
        docs: DOCS.setup,
        cause,
      },
    );
  }
  return { url: server.url, logFile: opts.logFile, stop: (signal) => server.stop(signal) };
}

/**
 * A private Appium home: `<tmp>/toets-appium/<hash>/node_modules/appium-xcuitest-driver`
 * linking to the XCUITest driver resolved from this package, wherever the package manager put
 * it (npm and yarn hoist it out of this package's folder). See `appiumHome` in `@toets/core`.
 */
export function defaultAppiumHome(): string {
  return appiumHome(
    'appium-xcuitest-driver',
    dirname(require.resolve('appium-xcuitest-driver/package.json')),
  );
}

export { freePort };
