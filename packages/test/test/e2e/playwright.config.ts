import { join } from 'node:path';
import { defineConfig, Key, platforms } from '@toets/test';
import { FakeMockServer, FakeSdkHost } from '@toets/core/testing';
import { registry } from './fake-app.js';

const out = process.env.TOETS_SMOKE_DIR ?? join(import.meta.dirname, '.out');
const mode = process.env.TOETS_SMOKE_MODE ?? 'pass';
/** Playwright's `screenshot` option, for the runs that test it. */
const screenshot = process.env.TOETS_SMOKE_SCREENSHOT as 'on' | 'only-on-failure' | undefined;

const fakeMock = { createServer: async () => (registry.mock = new FakeMockServer()) };
const fakeSdk = {
  createHost: async () => {
    if (!registry.driver) throw new Error('driver must exist before the SDK host');
    return (registry.host = new FakeSdkHost(registry.driver));
  },
};

export default defineConfig({
  testDir: './specs',
  outputDir: join(out, 'test-results'),
  snapshotPathTemplate: join(out, 'snapshots', '{testFilePath}', '{arg}-{projectName}{ext}'),
  workers: 1,
  retries: 0,
  expect: { timeout: 1000 },
  ...(mode === 'fail'
    ? { grep: /@failing/ }
    : mode === 'interrupt'
      ? { grep: /@interrupted/ }
      : mode === 'replay'
        ? { grep: /@replay/ }
        : mode === 'screenshot-use'
          ? { grep: /@screenshot-use/ }
          : { grepInvert: /@failing|@interrupted|@replay|@screenshot-use/ }),
  reporter: [
    // What failed and why, in the output the smoke test prints when a run fails.
    ['line'],
    ['json', { outputFile: join(out, 'report.json') }],
    ['./smoke-reporter.ts', { outputDir: out }],
  ],
  // Playwright's own option: kept for failed tests only.
  use: { video: 'retain-on-failure', ...(screenshot ? { screenshot } : {}) },
  parityReport: { outputFile: join(out, 'parity.md'), summary: false },
  app: { web: { url: 'http://localhost:3000' }, tvOS: { bundleId: 'com.example.tv' } },
  toets: {
    timeouts: { actionMs: 1000, navigationSettleMs: 30, sdkConnectMs: 500 },
    remote: { intervalMs: 0 },
  },
  projects: [
    platforms.web({
      driver: './fake-web-driver.ts',
      toets: { steps: { snapshot: true, screenshot: true }, mock: fakeMock, sdk: fakeSdk },
    }),
    platforms.tvOS({
      driver: './fake-tvos-driver.ts',
      devices: { mode: 'external', addresses: ['FAKE-APPLE-TV'] },
      toets: {
        keyOverrides: { FAST_FORWARD: { as: Key.RIGHT, holdMs: 800 } },
        // The console and network of native traces come from the SDK and the mock server.
        ...(mode === 'replay' ? { mock: fakeMock, sdk: fakeSdk } : {}),
      },
    }),
  ],
});
