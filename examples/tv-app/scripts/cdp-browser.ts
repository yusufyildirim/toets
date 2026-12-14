/**
 * A `command` device provider for the `web-cdp` project: leases a browser with remote debugging,
 * the way a script leases one from a device farm or a remote browser service.
 *
 *   node scripts/cdp-browser.ts acquire   # prints {"address": "<DevTools endpoint>", "id": "<pid>"}
 *   node scripts/cdp-browser.ts release   # stops the browser of TOETS_DEVICE_ID (idempotent)
 *
 * Here the browser is a local headless Chromium (Playwright's), started detached so it outlives
 * the acquire command. A real provider would ask its service for a browser instead and print the
 * endpoint it got, with the headers it needs in `meta.headers`.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

const ENDPOINT = /DevTools listening on (ws:\/\/\S+)/;

/** The DevTools endpoints listed in `TOETS_CDP_ENDPOINTS` (comma-separated), if any. */
export function cdpEndpoints(value: string | undefined): string[] | undefined {
  const endpoints = (value ?? '')
    .split(',')
    .map((endpoint) => endpoint.trim())
    .filter((endpoint) => endpoint !== '');
  return endpoints.length > 0 ? endpoints : undefined;
}

/** A browser {@link launchBrowser} started. */
export interface LaunchedBrowser {
  /** HTTP DevTools endpoint, whose `/json/list` lists the page. */
  readonly endpoint: string;
  readonly pid: number;
}

/**
 * Starts `executable` (a Chromium) detached with remote debugging on, its profile in `profile`.
 * When it can not start or exits before it listens, `profile` is removed and the error thrown.
 */
export async function launchBrowser(executable: string, profile: string): Promise<LaunchedBrowser> {
  const browser = spawn(
    executable,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      // TV browsers autoplay; desktop Chromium blocks playback no user gesture started.
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1280,720',
      // As Playwright launches it: Linux CI runners often forbid Chromium's sandbox.
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { detached: true, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let endpoint: string;
  try {
    endpoint = await new Promise<string>((resolve, reject) => {
      let output = '';
      browser.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        const match = ENDPOINT.exec(output);
        if (match?.[1]) resolve(match[1]);
      });
      // Not startable at all (a wrong path): `error`, and no `exit`.
      browser.once('error', (error) =>
        reject(new Error(`Chromium did not start: ${error.message}`)),
      );
      browser.once('exit', (code) => reject(new Error(`Chromium exited (${code}):\n${output}`)));
    });
  } catch (error) {
    browser.stderr.destroy();
    rmSync(profile, { recursive: true, force: true });
    throw error;
  }
  browser.stderr.destroy();
  browser.unref();
  // The browser endpoint's HTTP side lists the page: hand the driver that, not the browser socket.
  const http = endpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  return { endpoint: http, pid: browser.pid ?? 0 };
}

/**
 * Playwright's Chromium, or its headless shell when only that is installed (as in CI, with
 * `playwright install --only-shell`): both speak the DevTools Protocol the driver needs.
 */
export function chromiumExecutable(full = chromium.executablePath()): string {
  if (existsSync(full)) return full;
  // `<cache>/chromium-<rev>/...` (deeper on macOS, inside the app) sits next to
  // `<cache>/chromium_headless_shell-<rev>/<platform dir>/chrome-headless-shell`.
  const build = /^(.*[\\/])chromium-(\d+)(?=[\\/])/.exec(full);
  const shell = build ? `${build[1]}chromium_headless_shell-${build[2]}` : undefined;
  if (shell !== undefined && existsSync(shell)) {
    for (const dir of readdirSync(shell)) {
      for (const name of ['chrome-headless-shell', 'chrome-headless-shell.exe']) {
        const binary = join(shell, dir, name);
        if (existsSync(binary)) return binary;
      }
    }
  }
  return full;
}

async function acquire(): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'toets-cdp-'));
  const { endpoint, pid } = await launchBrowser(chromiumExecutable(), profile);
  process.stdout.write(
    `${JSON.stringify({ address: endpoint, id: String(pid), meta: { profile } })}\n`,
  );
}

function release(): void {
  const pid = Number(process.env.TOETS_DEVICE_ID);
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  const meta = JSON.parse(process.env.TOETS_DEVICE_META ?? '{}') as { profile?: string };
  if (meta.profile?.includes('toets-cdp-')) rmSync(meta.profile, { recursive: true, force: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'acquire') await acquire();
  else if (process.argv[2] === 'release') release();
  else throw new Error('usage: node scripts/cdp-browser.ts acquire|release');
}
