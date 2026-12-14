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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from '@playwright/test';

const ENDPOINT = /DevTools listening on (ws:\/\/\S+)/;

async function acquire(): Promise<void> {
  const profile = mkdtempSync(join(tmpdir(), 'toets-cdp-'));
  const browser = spawn(
    chromium.executablePath(),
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
  const endpoint = await new Promise<string>((resolve, reject) => {
    let output = '';
    browser.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = ENDPOINT.exec(output);
      if (match?.[1]) resolve(match[1]);
    });
    browser.once('exit', (code) => reject(new Error(`Chromium exited (${code}):\n${output}`)));
  });
  browser.stderr.destroy();
  browser.unref();
  // The browser endpoint's HTTP side lists the page: hand the driver that, not the browser socket.
  const http = endpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  process.stdout.write(
    `${JSON.stringify({ address: http, id: String(browser.pid), meta: { profile } })}\n`,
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

if (process.argv[2] === 'acquire') await acquire();
else if (process.argv[2] === 'release') release();
else throw new Error('usage: node scripts/cdp-browser.ts acquire|release');
