import { createHash } from 'node:crypto';
import { mkdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { abortError, sleep, spawnProcess, type SpawnedProcess } from '@toets/core';
import { tail } from './command.js';
import { DOCS, TvosErrorCode, tvosError } from './errors.js';

/** A running Appium server owned by one driver instance. */
export interface AppiumServer {
  /** Base URL, e.g. `http://127.0.0.1:4723/`. */
  readonly url: string;
  readonly logFile: string;
  stop(): Promise<void>;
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
 * `xcodebuild` and WebDriverAgent helpers stop with it). Resolves once `/status` answers.
 */
export async function startAppiumServer(opts: StartAppiumOptions): Promise<AppiumServer> {
  const host = '127.0.0.1';
  const port = opts.port ?? (await freePort());
  const home = opts.home ?? defaultAppiumHome();
  const main = require.resolve('appium/index.js');
  await mkdir(dirname(opts.logFile), { recursive: true });
  const args = [
    main,
    'server',
    '--address',
    host,
    '--port',
    String(port),
    '--base-path',
    '/',
    '--use-drivers',
    'xcuitest',
    '--log-no-colors',
    '--log-timestamp',
    ...(opts.args ?? []),
  ];
  let recent = '';
  let listening = false;
  const child = spawnProcess(process.execPath, args, {
    env: { ...process.env, APPIUM_HOME: home },
    logFile: opts.logFile,
    onLine: (line) => {
      recent = `${recent}${line}\n`.slice(-8000);
      // Only our child's own line proves it owns the port (another server may answer /status).
      if (!listening && /listener started on/i.test(line)) listening = true;
    },
  });

  const url = `http://${host}:${port}/`;
  try {
    await waitUntilReady(url, child, () => listening, opts.startTimeoutMs ?? 60_000, opts.signal);
  } catch (cause) {
    await child.stop({ signal: 'SIGKILL' });
    if (opts.signal?.aborted) throw abortError(opts.signal);
    throw tvosError(
      TvosErrorCode.APPIUM_START_FAILED,
      `Appium did not start on ${url}: ${cause instanceof Error ? cause.message : String(cause)}\n${tail(recent)}`,
      {
        hint: `Full log: ${opts.logFile}. Make sure the port is free and APPIUM_HOME (${home}) contains appium-xcuitest-driver.`,
        docs: DOCS.setup,
        cause,
      },
    );
  }

  return {
    url,
    logFile: opts.logFile,
    /** `SIGTERM` to the server's process group, `SIGKILL` after 3 s. */
    async stop() {
      await child.stop({ graceMs: 3_000 });
    },
  };
}

/**
 * A private Appium home: `<tmp>/toets-appium/<hash>/node_modules/appium-xcuitest-driver`
 * linking to the XCUITest driver resolved from this package, wherever the package manager put
 * it (npm and yarn hoist it out of this package's folder). Keyed by the driver's real path, so
 * different installs never share (or fight over) one manifest.
 */
export function defaultAppiumHome(): string {
  const driverDir = realpathSync(dirname(require.resolve('appium-xcuitest-driver/package.json')));
  const hash = createHash('sha256').update(driverDir).digest('hex').slice(0, 12);
  const home = join(tmpdir(), 'toets-appium', hash);
  const modules = join(home, 'node_modules');
  const link = join(modules, 'appium-xcuitest-driver');
  mkdirSync(modules, { recursive: true });
  const current = readLink(link);
  if (current !== driverDir) {
    if (current !== null) unlinkSync(link);
    try {
      symlinkSync(driverDir, link, 'junction');
    } catch (e) {
      // Another worker created it at the same moment.
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  return home;
}

function readLink(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** A TCP port that is free right now on localhost. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('Could not allocate a port'));
      });
    });
  });
}

async function waitUntilReady(
  url: string,
  child: SpawnedProcess,
  listening: () => boolean,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let exited: string | null = null;
  void child.exited.then(
    (code) => (exited = code === -1 ? 'failed to spawn' : `exited early (code ${code})`),
  );
  while (Date.now() < deadline) {
    if (exited) throw new Error(exited);
    if (!listening()) {
      await sleep(100, signal);
      continue;
    }
    try {
      const timeout = AbortSignal.timeout(2000);
      const res = await fetch(new URL('status', url), {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await sleep(250, signal);
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}
