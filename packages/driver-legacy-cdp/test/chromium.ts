/**
 * A local Chromium with its DevTools port open (`--remote-debugging-port`), driven only over
 * that port: Playwright merely provides the browser build. Stands in for a TV engine or a
 * remote browser service in the integration tests.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

export interface DebuggableChromium {
  /** `http://127.0.0.1:<port>`: lists its pages at `/json/list`. */
  readonly endpoint: string;
  close(): Promise<void>;
}

/** Whether the Playwright Chromium build is installed; the tests skip without it. */
export function chromiumAvailable(): boolean {
  if (process.env.TOETS_REQUIRE_BROWSER === '1') return true;
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

/** Starts Chromium headless on a free DevTools port with one blank page. */
export async function startChromium(): Promise<DebuggableChromium> {
  const profile = mkdtempSync(join(tmpdir(), 'toets-legacy-cdp-'));
  const child: ChildProcess = spawn(
    chromium.executablePath(),
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,720',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const endpoint = await new Promise<string>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`Chromium did not start: ${output}`)), 30_000);
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = /DevTools listening on ws:\/\/([^/\s]+)\//.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(`http://${match[1]}`);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited (${code}): ${output}`));
    });
  });
  return {
    endpoint,
    close: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGKILL');
        await exited;
      }
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

const ROOT = fileURLToPath(new URL('./fixtures/', import.meta.url));

/** Serves `test/fixtures` on a random port; `/missing` answers 404. */
export async function serveFixtures(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const file = normalize(join(ROOT, path === '/' ? 'index.html' : path));
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end();
      return;
    }
    readFile(file).then(
      (body) =>
        res
          .writeHead(200, {
            'content-type': extname(file) === '.html' ? 'text/html; charset=utf-8' : 'text/plain',
          })
          .end(body),
      () => res.writeHead(404).end('not found'),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
