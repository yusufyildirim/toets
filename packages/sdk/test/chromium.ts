import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import { rolldown } from 'rolldown';

const SDK_WEB_SOURCE = fileURLToPath(new URL('../src/web/index.ts', import.meta.url));
const SDK_WEB_BUILT = fileURLToPath(new URL('../dist/web/index.js', import.meta.url));
const PROTOCOL_BUILT = fileURLToPath(new URL('../../protocol/dist/index.js', import.meta.url));

/** Whether `pnpm build` produced the SDK and protocol bundles `bundleFixture(_, { built })` uses. */
export function builtAvailable(): boolean {
  return existsSync(SDK_WEB_BUILT) && existsSync(PROTOCOL_BUILT);
}

/**
 * Bundles a fixture app (TypeScript) into one browser script. By default it uses workspace
 * sources; `built` swaps in the published `dist/` of `@toets/sdk/web` and `@toets/protocol`,
 * the ES5 code apps ship.
 */
export async function bundleFixture(
  relative: string,
  { built = false }: { built?: boolean } = {},
): Promise<string> {
  const bundle = await rolldown({
    input: fileURLToPath(new URL(relative, import.meta.url)),
    platform: 'browser',
    resolve: {
      conditionNames: built ? ['import', 'default'] : ['@toets/source', 'import', 'default'],
    },
    plugins: built
      ? [
          {
            name: 'built-sdk',
            async resolveId(source, importer) {
              const resolved = await this.resolve(source, importer, { skipSelf: true });
              return resolved?.id === SDK_WEB_SOURCE ? SDK_WEB_BUILT : null;
            },
          },
        ]
      : [],
    transform: { target: 'es2015' },
    logLevel: 'silent',
  });
  const { output } = await bundle.generate({ format: 'iife' });
  await bundle.close();
  return (output[0] as { code: string }).code;
}

/** Serves `index.html` + `app.js` on 127.0.0.1. */
export async function serveApp(
  script: string,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(script);
      return;
    }
    if (path === '/api') {
      setTimeout(() => res.end('{}'), 300);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      '<!doctype html><html><head><meta charset="utf-8"></head><body><script src="/app.js"></script></body></html>',
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/**
 * Whether the Playwright Chromium build is installed (`pnpm exec playwright-core install
 * chromium`). Browser tests skip without it unless `TOETS_REQUIRE_BROWSER=1`.
 */
export function chromiumAvailable(): boolean {
  if (process.env.TOETS_REQUIRE_BROWSER === '1') return true;
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

export async function launchChromium(): Promise<Browser> {
  return chromium.launch({ headless: true });
}
