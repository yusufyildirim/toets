import { appiumHome, freePort, startLocalAppiumServer, type AppiumStartFailure } from '@toets/core';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { CommandRunner } from './command.js';
import { DOCS, androidError } from './errors.js';

const require = createRequire(import.meta.url);

/** A running Appium server the driver can open sessions on. */
export interface AppiumServer {
  readonly hostname: string;
  readonly port: number;
  /**
   * Stops the server (with its process group) if the driver started it: `SIGTERM`, `SIGKILL`
   * after 3 s, or at once when `signal` is aborted. Safe to call twice.
   */
  stop(signal?: AbortSignal): Promise<void>;
}

export interface StartAppiumOptions {
  readonly runner: CommandRunner;
  /** Environment for the server (must carry `ANDROID_HOME`). */
  readonly env: NodeJS.ProcessEnv;
  /** Fixed port; default: a free port. */
  readonly port?: number;
  /** Appium server log file. */
  readonly logFile?: string;
  readonly startTimeoutMs?: number;
  readonly log?: (message: string) => void;
  /** Stops the server and rejects with the abort reason when aborted during startup. */
  readonly signal?: AbortSignal;
}

/**
 * Starts the Appium server pinned in this package's dependencies with the pinned UiAutomator2
 * driver (`startLocalAppiumServer` from `@toets/core`, shared with tvOS). Nothing global is
 * used or modified: the server runs with a private `APPIUM_HOME` whose `node_modules` links to
 * the bundled driver.
 */
export async function startAppiumServer(opts: StartAppiumOptions): Promise<AppiumServer> {
  let server;
  try {
    server = await startLocalAppiumServer({
      main: join(dirname(require.resolve('appium/package.json')), 'index.js'),
      home: ensureAppiumHome(),
      env: opts.env,
      spawn: (command, args, spawnOpts) => opts.runner.spawn(command, args, spawnOpts),
      ...(opts.port ? { port: opts.port } : {}),
      ...(opts.logFile ? { logFile: opts.logFile } : {}),
      ...(opts.startTimeoutMs ? { startTimeoutMs: opts.startTimeoutMs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    const output = (e as Partial<AppiumStartFailure>).output?.split('\n').slice(-15).join('\n');
    throw androidError('ANDROID_APPIUM_START_FAILED', (e as Error).message, {
      hint: `Last server output:\n${output || '(none)'}`,
      docs: DOCS.setup,
      cause: e,
    });
  }
  opts.log?.(`appium: listening on ${server.hostname}:${server.port}`);
  return { hostname: server.hostname, port: server.port, stop: (signal) => server.stop(signal) };
}

/** An externally managed server (`appium.url` option). `stop()` leaves it running. */
export function externalAppiumServer(url: string): AppiumServer {
  const u = new URL(url);
  return {
    hostname: u.hostname,
    port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
    stop: async () => {},
  };
}

/**
 * A private Appium home: `<tmp>/toets-appium/<hash>/node_modules/appium-uiautomator2-driver`
 * linking to the driver resolved from this package (see `appiumHome` in `@toets/core`).
 */
export function ensureAppiumHome(): string {
  return appiumHome(
    'appium-uiautomator2-driver',
    dirname(require.resolve('appium-uiautomator2-driver/package.json')),
  );
}

export { freePort };
