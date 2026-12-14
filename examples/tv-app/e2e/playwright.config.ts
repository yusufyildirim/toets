import type { LegacyCdpDriverOptions } from '@toets/driver-legacy-cdp';
import { defineConfig, platforms, type DeviceSelection } from '@toets/test';

import { cdpEndpoints } from '../scripts/cdp-browser.js';
import { keyboards } from './keyboards.js';

/**
 * One suite, every platform. Build the app first (`pnpm build:web`, `pnpm build:android`,
 * `pnpm build:tvos`), then `pnpm e2e --project=<name>`.
 *
 * - `web`, `android-tv`, `tvos`: with the in-app SDK (idle sync, media state, launch states).
 * - `*-blackbox`: the same tests without the SDK session (decision 5). Tests that need an SDK
 *   capability are skipped with the reason; everything else must pass unchanged.
 * - `fire-tv`: the deep link tests with Fire TV's content intent (the `deepLink` translation).
 * - `web-cdp`: the web suite over the DevTools Protocol (`@toets/driver-legacy-cdp`), the way old
 *   and remote engines run it. `TOETS_CDP_ENDPOINTS=<endpoint>,...` uses running browsers (an old
 *   engine, an emulator, a remote browser); without it `scripts/cdp-browser.ts` leases a local
 *   headless Chromium per worker. The browser must reach this machine (see the README).
 *
 * Devices: `TOETS_DEVICES=<address>` (an emulator serial like `emulator-5554`, a simulator UDID)
 * uses already running devices (a lease broker, Android Studio); without it toets boots and
 * manages emulators/simulators itself. Managed devices stay warm for one CLI run or a whole UI
 * mode session (`TOETS_REUSE=always` keeps them across runs, `never` starts cold, as on CI).
 */
const devices: DeviceSelection = process.env.TOETS_DEVICES ? { mode: 'external' } : 'managed';
const android = {
  model: 'tv_1080p',
  osVersion: '33',
  devices,
  ...(process.env.CI && process.platform === 'linux'
    ? { managed: { emulatorArgs: ['-gpu', 'swiftshader_indirect'] } }
    : {}),
} as const;
// Fire TV opens content with an intent (custom action + extras, no URI), not a link: the
// project translates the app's canonical links into it. Runs only the deep link tests.
const fireTv = platforms.androidTV({
  name: 'fire-tv',
  ...android,
  remote: 'fire-tv',
  testMatch: '**/deep-links.spec.ts',
  app: {
    deepLink: (link) =>
      link.protocol === 'toetstv:' && link.host === 'details'
        ? {
            action: 'dev.toets.example.OPEN_DETAILS',
            extras: { contentId: link.pathname.slice(1) },
          }
        : link.href,
  },
});
// TV browsers autoplay; desktop Chromium blocks playback that no user gesture started.
const web = { use: { launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] } } };
// Browsers driven over the DevTools Protocol come from a device provider, one per worker.
const cdpAddresses = cdpEndpoints(process.env.TOETS_CDP_ENDPOINTS);
const cdpDevices: DeviceSelection = cdpAddresses
  ? { mode: 'external', addresses: cdpAddresses }
  : {
      mode: 'command',
      acquire: 'node scripts/cdp-browser.ts acquire',
      release: 'node scripts/cdp-browser.ts release',
    };

export default defineConfig({
  testDir: '.',
  outputDir: '../test-results',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  // Abort a CI shard early if the emulator/simulator hits a systemic crash instead of burning
  // the full job timeout retrying every remaining test.
  maxFailures: process.env.CI ? 5 : 0,
  // One device per worker: device projects run one worker unless more devices are listed.
  workers: process.env.TOETS_WORKERS ? Number(process.env.TOETS_WORKERS) : 1,
  // Emulators are slower than browsers; assertions still pass as soon as the app is ready.
  expect: { timeout: 10_000 },
  timeout: 90_000,
  // Playwright's own options, on every platform: a CI retry records the screen and a trace (on
  // devices, through the mirror page when Playwright's Chromium is installed).
  use: { video: 'on-first-retry', trace: 'on-first-retry' },
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: '../playwright-report' }],
    // CI checks the device traces in it (scripts/check-traces.ts).
    ...(process.env.CI ? [['json', { outputFile: '../test-results/results.json' }] as const] : []),
  ],
  parityReport: { outputFile: '../toets-report/parity.md' },
  // The API (8091) and the web build (8090). Mocked runs proxy unhandled API calls here. Ready
  // once the API answers (it starts last); native projects need no web build.
  webServer: {
    command: 'node server/main.ts web',
    cwd: '..',
    url: 'http://localhost:8091/api/catalog',
    reuseExistingServer: !process.env.CI,
  },
  app: {
    web: { url: 'http://localhost:8090' },
    androidTV: { apk: '../dist/android/toets-tv-debug.apk', package: 'dev.toets.example' },
    tvOS: { app: '../dist/tvos/toetsTV.app', bundleId: 'dev.toets.example' },
  },
  toets: { sdk: true, mock: true },
  keyboards,
  projects: [
    platforms.web(web),
    platforms.androidTV(android),
    platforms.tvOS({ devices }),
    platforms.web({ name: 'web-blackbox', ...web, toets: { sdk: false } }),
    platforms.androidTV({ name: 'android-tv-blackbox', ...android, toets: { sdk: false } }),
    fireTv,
    platforms.web<LegacyCdpDriverOptions>({
      name: 'web-cdp',
      driver: '@toets/driver-legacy-cdp',
      devices: cdpDevices,
    }),
  ],
});
