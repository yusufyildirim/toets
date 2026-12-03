import { createHash } from 'node:crypto';
import { mkdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortError, sleep, throwIfAborted } from './abort.js';
import { spawnProcess, type SpawnProcessOptions, type SpawnedProcess } from './spawn.js';

/**
 * Starting and stopping a local Appium server, shared by the Appium-based drivers (Android TV
 * on UiAutomator2, tvOS on XCUITest) so they start, wait for, abort and stop it the same way.
 * The drivers pin Appium and their platform driver; this code never imports them.
 */

const HOST = '127.0.0.1';
/** Only the server's own line proves it owns the port (another server may answer `/status`). */
const LISTENING = /listener started on/i;
const OUTPUT_LINES = 30;

/** Options of {@link startLocalAppiumServer}. */
export interface StartLocalAppiumServerOptions {
  /** Appium's entry (`appium/index.js`), resolved by the driver package that pins Appium. */
  readonly main: string;
  /** `APPIUM_HOME` holding the platform driver, e.g. from {@link appiumHome}. */
  readonly home: string;
  /** Extra Appium CLI arguments, e.g. `['--use-drivers', 'xcuitest']`. */
  readonly args?: readonly string[];
  /** Environment of the server (`APPIUM_HOME` is added). Default: this process's. */
  readonly env?: NodeJS.ProcessEnv;
  /** Port to listen on. Default: a free port. */
  readonly port?: number;
  /** Where the server's output goes (its directory is created). */
  readonly logFile?: string;
  /** Default 60000. */
  readonly startTimeoutMs?: number;
  /** Stops waiting and kills the server (before it is even spawned, if already aborted). */
  readonly signal?: AbortSignal;
  /** Starts the server process. Default `spawnProcess`; drivers pass their command runner. */
  readonly spawn?: (
    command: string,
    args: readonly string[],
    opts: Pick<SpawnProcessOptions, 'env' | 'onLine' | 'logFile'>,
  ) => SpawnedProcess;
}

/** A local Appium server this process started. */
export interface LocalAppiumServer {
  readonly hostname: string;
  readonly port: number;
  /** Base URL, e.g. `http://127.0.0.1:4723/`. */
  readonly url: string;
  readonly logFile: string | undefined;
  /**
   * Stops the server with its process group (its `xcodebuild` and WebDriverAgent helpers):
   * `SIGTERM`, then `SIGKILL` after 3 s, or at once when `signal` is aborted. Safe to call
   * again.
   */
  stop(signal?: AbortSignal): Promise<void>;
}

/** Why {@link startLocalAppiumServer} failed (not for an abort): the server's last output lines. */
export interface AppiumStartFailure extends Error {
  readonly output: string;
}

/**
 * Starts Appium on localhost in its own process group and resolves once it printed that it
 * listens and `/status` answers ready. Rejects with the abort reason when `signal` aborts, and
 * otherwise with an {@link AppiumStartFailure}; the server is stopped either way.
 */
export async function startLocalAppiumServer(
  opts: StartLocalAppiumServerOptions,
): Promise<LocalAppiumServer> {
  throwIfAborted(opts.signal);
  const port = opts.port ?? (await freePort());
  throwIfAborted(opts.signal);
  const recent: string[] = [];
  let listening = false;
  const spawn = opts.spawn ?? spawnProcess;
  const child = spawn(
    process.execPath,
    [
      opts.main,
      'server',
      '--address',
      HOST,
      '--port',
      String(port),
      '--base-path',
      '/',
      '--log-no-colors',
      '--log-timestamp',
      ...(opts.args ?? []),
    ],
    {
      env: { ...(opts.env ?? process.env), APPIUM_HOME: opts.home },
      ...(opts.logFile ? { logFile: opts.logFile } : {}),
      onLine: (line) => {
        recent.push(line);
        if (recent.length > OUTPUT_LINES) recent.shift();
        if (LISTENING.test(line)) listening = true;
      },
    },
  );
  const url = `http://${HOST}:${port}/`;
  try {
    await waitUntilReady(url, child, () => listening, opts.startTimeoutMs ?? 60_000, opts.signal);
  } catch (cause) {
    await child.stop({ signal: 'SIGKILL' });
    if (opts.signal?.aborted) throw abortError(opts.signal);
    throw Object.assign(
      new Error(`Appium did not start on ${url}: ${(cause as Error).message}`, { cause }),
      { output: recent.join('\n') },
    ) as AppiumStartFailure;
  }
  return {
    hostname: HOST,
    port,
    url,
    logFile: opts.logFile,
    async stop(signal) {
      await child.stop(signal?.aborted ? { signal: 'SIGKILL' } : { graceMs: 3_000 });
    },
  };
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
    (code) => (exited = code === -1 ? 'it failed to spawn' : `it exited (code ${code})`),
  );
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    if (exited) throw new Error(exited);
    if (listening()) {
      try {
        const timeout = AbortSignal.timeout(2_000);
        const res = await fetch(new URL('status', url), {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (res.ok) {
          const body = (await res.json().catch(() => ({}))) as { value?: { ready?: boolean } };
          if (body.value?.ready !== false) return;
        }
      } catch {
        // Not answering yet.
      }
    }
    await sleep(listening() ? 250 : 100, signal);
  }
  throw new Error(`timed out after ${timeoutMs}ms`);
}

/**
 * A private `APPIUM_HOME`: `<tmp>/toets-appium/<hash>/node_modules/<driverName>` linking to
 * `driverDir`, the platform driver as the driver package resolved it (wherever the package
 * manager put it). Keyed by the driver's real path, so different installs never share (or
 * fight over) one manifest. Nothing global is used or modified.
 */
export function appiumHome(driverName: string, driverDir: string): string {
  const real = realpathSync(driverDir);
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 12);
  const home = join(tmpdir(), 'toets-appium', hash);
  const modules = join(home, 'node_modules');
  const link = join(modules, driverName);
  mkdirSync(modules, { recursive: true });
  const current = readLink(link);
  if (current !== real) {
    if (current !== null) unlinkSync(link);
    try {
      symlinkSync(real, link, 'junction');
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
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('Could not allocate a port'));
      });
    });
  });
}
