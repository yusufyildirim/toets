/**
 * A fake TV app behind real driver modules, for the end-to-end smoke. Home has a side menu and
 * a rail of cards; SELECT on a card opens its details; BACK returns home; PLAY_PAUSE toggles
 * media in the fake SDK. Each launch records `GET <mockUrl>/api/home` on the fake mock server.
 */
import { writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Capability,
  DriverCreateContext,
  DriverLaunchOptions,
  Platform,
  RecordingOptions,
} from '@toets/core';
import type { FakeMockServer, FakeSdkHost } from '@toets/core/testing';
import { FakeDriver, type FakeScreen } from '@toets/core/testing';

/** Shared per worker process: the config's factories and the driver find each other here. */
export const registry: {
  driver?: FakeTvApp;
  mock?: FakeMockServer;
  host?: FakeSdkHost;
  device?: string;
} = {};

const viewport = { width: 192, height: 108 };

export function home(): FakeScreen {
  return {
    initialFocus: 'menu_home',
    viewport,
    root: {
      id: 'root',
      children: [
        {
          testId: 'side_menu',
          bounds: { x: 0, y: 0, width: 20, height: 108 },
          children: [
            {
              id: 'menu_home',
              testId: 'menu_home',
              text: 'Home',
              focusable: true,
              bounds: { x: 0, y: 10, width: 20, height: 8 },
            },
            {
              id: 'menu_settings',
              testId: 'menu_settings',
              text: 'Settings',
              focusable: true,
              bounds: { x: 0, y: 20, width: 20, height: 8 },
            },
          ],
        },
        {
          testId: 'rail',
          bounds: { x: 24, y: 10, width: 168, height: 30 },
          children: [1, 2, 3].map((i) => ({
            id: `card_${i}`,
            testId: `card_${i}`,
            text: `Movie ${i}`,
            focusable: true,
            bounds: { x: 24 + (i - 1) * 34, y: 15, width: 30, height: 20 },
          })),
        },
      ],
    },
  };
}

function details(title: string): FakeScreen {
  return {
    initialFocus: 'play',
    viewport,
    root: {
      id: 'root',
      children: [
        { testId: 'details_title', text: title, bounds: { x: 10, y: 10, width: 100, height: 10 } },
        {
          id: 'play',
          testId: 'play',
          text: 'Play',
          focusable: true,
          bounds: { x: 10, y: 30, width: 30, height: 10 },
        },
      ],
    },
  };
}

export class FakeTvApp extends FakeDriver {
  constructor(
    platform: Platform,
    capabilities: Capability[],
    readonly ctx: DriverCreateContext,
  ) {
    super(home(), capabilities, { platform });
    // What the runner handed the driver, for the smoke to check (`--headed`).
    const out = process.env.TOETS_SMOKE_DIR;
    if (out) {
      writeFileSync(
        join(out, `${platform}-driver-context.json`),
        JSON.stringify({ headless: ctx.headless ?? null }),
      );
    }
    this.keyHandlers.set('SELECT', (focused, d) => {
      if (!focused?.startsWith('card_')) return;
      d.setScreen(details(`Movie ${focused.slice(5)}`));
      if (process.env.TOETS_SMOKE_MODE === 'replay') openedDetails(focused.slice(5));
    });
    this.keyHandlers.set('BACK', (_f, d) => {
      d.setScreen(home());
      if (process.env.TOETS_SMOKE_MODE === 'replay') leftDetails();
    });
    this.keyHandlers.set('PLAY_PAUSE', () => {
      const session = registry.host?.session;
      if (!session) return;
      const playing = session.media?.state === 'playing';
      session.media = {
        id: 'main',
        state: playing ? 'paused' : 'playing',
        position: 3,
        duration: 60,
        rate: playing ? 0 : 1,
      };
    });
  }

  #recording: string | undefined;
  #recordings = 0;

  /**
   * A fake screen recording: a file in the worker's artifacts dir, written on stop. On tvOS the
   * stop fails like an empty `simctl` recording, so the smoke sees that a broken recorder never
   * fails a passing test.
   */
  async startRecording(_opts?: RecordingOptions): Promise<void> {
    if (this.#recording) throw new Error('already recording');
    this.#recording = join(this.ctx.artifactsDir, `fake-${++this.#recordings}.mp4`);
  }

  async stopRecording(): Promise<string> {
    const path = this.#recording;
    if (!path) throw new Error('not recording');
    this.#recording = undefined;
    if (this.platform === 'tvos') throw new Error(`The recording at ${path} is empty.`);
    await writeFile(path, 'fake video');
    return path;
  }

  override async launch(opts: DriverLaunchOptions): Promise<void> {
    await super.launch(opts);
    this.setScreen(opts.payload.state === 'details' ? details('Movie 1') : home());
    if (opts.payload.mockUrl) registry.mock?.record({ url: `${opts.payload.mockUrl}/api/home` });
  }
}

/** What the app logs through the SDK, as the toets SDK sends it. */
function appLog(level: 'info' | 'warn' | 'error', message: string, stack?: string): void {
  registry.host?.session?.notify('logs.entry', {
    level,
    message,
    timestamp: Date.now(),
    ...(stack ? { kind: 'uncaught' as const, stack } : { kind: 'console' as const }),
  });
}

/**
 * Opening details (`replay` mode): logs, then loads the details (answered after 150ms), posts
 * an event, fails to load recommendations and starts a poll that never ends.
 */
function openedDetails(id: string): void {
  appLog('info', `open details ${id}`);
  const mock = registry.mock;
  if (!mock) return;
  const details = mock.begin({
    url: `https://api.example.com/v1/details/${id}?lang=en`,
    headers: { accept: 'application/json', authorization: 'Bearer fake', host: 'localhost:9400' },
  });
  setTimeout(
    () =>
      details.finish({
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: JSON.stringify({ id, title: `Movie ${id}` }),
      }),
    150,
  );
  mock
    .begin({
      method: 'POST',
      url: 'https://api.example.com/v1/events',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'details', id }),
    })
    .finish({ status: 204, statusText: 'No Content' });
  mock
    .begin({ url: 'https://api.example.com/v1/recommendations' })
    .finish({ error: { code: 'MOCK_UPSTREAM_UNREACHABLE', message: 'connect ECONNREFUSED' } });
  mock.begin({ url: 'https://api.example.com/v1/poll' });
}

/**
 * Leaving details (`replay` mode): a warning, an uncaught error with a Hermes stack, and a
 * request answered at once, right before the test ends.
 */
function leftDetails(): void {
  appLog('warn', 'leaving details');
  appLog(
    'error',
    'Uncaught TypeError: boom',
    'TypeError: boom\n    at render (index.bundle:10:3)\n    at commit (index.bundle:20:5)',
  );
  appLog('info', 'left details');
  registry.mock
    ?.begin({ method: 'POST', url: 'https://api.example.com/v1/bye', body: 'bye' })
    .finish({ headers: { 'Content-Type': 'text/plain' }, body: 'see you' });
}

export const WEB_CAPABILITIES: Capability[] = [
  'key.back',
  'key.media.toggle',
  'key.media.discrete',
  'key.media.seek',
  'key.media.track',
  'key.color',
  'key.longpress',
  'platform.events',
  'video',
];

/** Like a real tvOS remote: no color, numeric or discrete media keys. */
export const TVOS_CAPABILITIES: Capability[] = [
  'key.back',
  'key.home',
  'key.media.toggle',
  'key.longpress',
  'video',
];
