import { chromium, type Browser, type Response } from '@playwright/test';
import type { LogEntry, MockExchange, MockExchangeResponse } from '@toets/core';
import { ORIGINAL_ORIGIN_HEADER } from '@toets/mock';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mirrorShell } from '../../src/mirror-html.js';
import {
  consoleEvent,
  errorEvent,
  EventChannel,
  EVENTS_BINDING,
  MAX_REQUESTS,
  MirrorReplay,
  requestEvent,
  routeOutcome,
  type MirrorEvent,
} from '../../src/mirror-replay.js';

const log = (entry: Partial<LogEntry>): LogEntry => ({
  level: 'info',
  message: 'hello',
  timestamp: 1,
  source: 'app',
  ...entry,
});

let ids = 0;
function exchange(
  fields: Partial<MockExchange> & { url?: string },
  response: Partial<MockExchangeResponse> | null = null,
): MockExchange {
  return {
    id: String(++ids),
    method: 'GET',
    url: 'https://api.example.com/v1/items',
    headers: {},
    body: null,
    bodyEncoding: 'utf8',
    timestamp: 1,
    mocked: true,
    status: response ? (response.status ?? 200) : null,
    durationMs: response ? 5 : null,
    error: null,
    response: response && {
      status: 200,
      statusText: 'OK',
      headers: {},
      body: null,
      bodyEncoding: 'utf8',
      bodyTruncated: false,
      ...response,
    },
    ...fields,
  };
}

describe('console events', () => {
  it("replays the app's entries only, at their level", () => {
    expect(consoleEvent(log({ level: 'warn', message: 'careful' }))).toEqual({
      kind: 'log',
      level: 'warn',
      text: 'careful',
    });
    expect(consoleEvent(log({ source: 'driver' }))).toBeNull();
    expect(consoleEvent(log({ source: 'device' }))).toBeNull();
    const long = consoleEvent(log({ message: 'x'.repeat(20_000) }));
    expect(long?.kind === 'log' && long.text.length).toBe(10_003);
  });

  it('turns uncaught errors into page errors with the app stack', () => {
    // Hermes / V8: frames kept, the engine header dropped (the message says it).
    expect(
      consoleEvent(
        log({
          level: 'error',
          kind: 'uncaught',
          message: 'Uncaught TypeError: boom',
          stack: 'TypeError: boom\n    at render (index.bundle:10:3)',
        }),
      ),
    ).toEqual({
      kind: 'error',
      name: 'Uncaught TypeError',
      message: 'boom',
      stack: 'Uncaught TypeError: boom\n    at render (index.bundle:10:3)',
    });
    // JavaScriptCore frames get the `at` prefix Playwright reads frames by.
    expect(
      errorEvent('Unhandled rejection: Error: nope', 'load@index.bundle:5:1\nglobal code@x:1:1'),
    ).toEqual({
      kind: 'error',
      name: 'Unhandled rejection',
      message: 'Error: nope',
      stack:
        'Unhandled rejection: Error: nope\n    at load@index.bundle:5:1\n    at global code@x:1:1',
    });
    expect(errorEvent('something broke', undefined)).toEqual({
      kind: 'error',
      name: 'Error',
      message: 'something broke',
      stack: 'Error: something broke',
    });
  });
});

describe('request events', () => {
  it('sends what the app meant to send, without transport and toets plumbing', () => {
    const event = requestEvent(
      exchange({
        method: 'post',
        url: 'https://api.example.com/v1/events?x=1',
        headers: {
          host: 'localhost:9400',
          'content-length': '7',
          connection: 'keep-alive',
          [ORIGINAL_ORIGIN_HEADER]: 'https://api.example.com',
          authorization: 'Bearer t',
          'content-type': 'application/json',
        },
        body: '{"a":1}',
      }),
    );
    expect(event).toEqual({
      kind: 'request',
      id: expect.any(String),
      method: 'POST',
      url: 'https://api.example.com/v1/events?x=1',
      headers: [
        ['authorization', 'Bearer t'],
        ['content-type', 'application/json'],
      ],
      body: Buffer.from('{"a":1}').toString('base64'),
    });
  });

  it('keeps binary bodies, drops bodies fetch refuses, and skips what it can not send', () => {
    const bytes = Buffer.from([0, 255, 1]);
    const binary = requestEvent(
      exchange({ method: 'PUT', body: bytes.toString('base64'), bodyEncoding: 'base64' }),
    );
    expect(binary?.kind === 'request' && binary.body).toBe(bytes.toString('base64'));
    const get = requestEvent(exchange({ body: 'ignored' }));
    expect(get?.kind === 'request' && get.body).toBeNull();
    expect(requestEvent(exchange({ method: 'TRACE' }))).toBeNull();
    expect(requestEvent(exchange({ url: 'ws://example.com/socket' }))).toBeNull();
  });
});

describe('route outcomes', () => {
  it('fulfills with the decoded body and no framing headers', () => {
    const { outcome, bodyBytes } = routeOutcome(
      exchange(
        {},
        {
          status: 201,
          headers: {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': '20',
            'x-toets-request-id': '7',
          },
          body: '{"ok":true}',
        },
      ),
      1000,
    );
    expect(outcome).toEqual({
      fulfill: {
        status: 201,
        headers: { 'content-type': 'application/json', 'x-toets-request-id': '7' },
        body: Buffer.from('{"ok":true}'),
      },
    });
    expect(bodyBytes).toBe(11);
  });

  it('aborts exchanges that failed without a response or broke mid-body', () => {
    const failed = exchange({ error: { code: 'MOCK_UPSTREAM_UNREACHABLE', message: 'x' } });
    expect(routeOutcome(failed, 1000).outcome).toEqual({ abort: 'failed' });
    const aborted = exchange({ error: { code: 'MOCK_CLIENT_ABORTED', message: 'x' } });
    expect(routeOutcome(aborted, 1000).outcome).toEqual({ abort: 'aborted' });
    const broken = exchange(
      { error: { code: 'MOCK_RESPONSE_FAILED', message: 'x' } },
      { body: 'part' },
    );
    expect(routeOutcome(broken, 1000).outcome).toEqual({ abort: 'failed' });
    // An error the mock server answered (502 with a toets error body) is a response.
    const answered = exchange(
      { error: { code: 'MOCK_UNHANDLED', message: 'x' } },
      { status: 502, body: '{}' },
    );
    expect(routeOutcome(answered, 1000).outcome).toMatchObject({ fulfill: { status: 502 } });
  });

  it('leaves out media bodies, compressed prefixes and bodies past the budget', () => {
    const body = (fields: Partial<MockExchangeResponse>, budget = 1000) => {
      const { outcome, bodyLeftOut } = routeOutcome(
        exchange({}, { body: 'abcd', ...fields }),
        budget,
      );
      return { body: 'fulfill' in outcome ? outcome.fulfill.body : 'aborted', bodyLeftOut };
    };
    expect(body({ headers: { 'content-type': 'video/mp2t' } })).toEqual({
      body: undefined,
      bodyLeftOut: false,
    });
    expect(
      body({ headers: { 'content-encoding': 'br' }, bodyTruncated: true }).body,
    ).toBeUndefined();
    expect(body({ bodyTruncated: true }).body).toEqual(Buffer.from('abcd'));
    expect(body({}, 3)).toEqual({ body: undefined, bodyLeftOut: true });
    expect(body({ body: 'AAEC', bodyEncoding: 'base64' }).body).toEqual(Buffer.from([0, 1, 2]));
  });
});

describe('event channel', () => {
  const event: MirrorEvent = { kind: 'log', level: 'info', text: 'x' };

  it('hands queued events to the next poll, or the next event to a waiting poll', async () => {
    const dropped: string[] = [];
    const channel = new EventChannel((ids) => dropped.push(...ids));
    channel.push(event);
    expect(await channel.next([])).toEqual([event]);
    const waiting = channel.next(['7', 8]);
    expect(dropped).toEqual(['7']);
    channel.push(event);
    expect(await waiting).toEqual([event]);
    // Drained once the page polls again with nothing queued.
    channel.push(event);
    const drained = channel.drain(5_000);
    expect(await channel.next([])).toEqual([event]);
    const poll = channel.next([]);
    await drained;
    channel.close();
    expect(await poll).toBeNull();
    expect(await channel.next([])).toBeNull();
    channel.push(event);
  });

  it('stops waiting for a page that does not poll', async () => {
    const channel = new EventChannel(() => {});
    channel.push(event);
    const started = Date.now();
    await channel.drain(50);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

/** The mirror page in a real Chromium, with the replay installed as the mirror installs it. */
describe('replay in Chromium', () => {
  let browser: Browser;
  const origin = 'http://mirror.test';

  beforeAll(async () => {
    browser = await chromium.launch({ args: ['--disable-web-security'] });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  async function open(network = true) {
    const warnings: string[] = [];
    const replay = new MirrorReplay(network, (m) => warnings.push(m));
    const page = await browser.newPage();
    await replay.install(page, origin);
    // The shell itself, before the replay route (routes added last run first).
    await page.route(`${origin}/**`, (route) =>
      route.fulfill({ contentType: 'text/html', body: mirrorShell('t', EVENTS_BINDING) }),
    );
    const responses: Response[] = [];
    const failures: string[] = [];
    const logs: string[] = [];
    page.on('response', (r) => {
      if (!r.url().startsWith(origin)) responses.push(r);
    });
    page.on('requestfailed', (r) => failures.push(`${r.url()} ${r.failure()?.errorText}`));
    page.on('console', (m) => logs.push(`${m.type()} ${m.text()} ${m.location().url}`));
    await page.goto(`${origin}/mirror/tvos`);
    return { page, replay, responses, failures, logs, warnings };
  }

  it('replays console entries and exchanges, also when one finishes before its route', async () => {
    const { page, replay, responses, failures, logs } = await open();
    try {
      replay.log(log({ message: 'hello from the app' }));
      replay.log(log({ source: 'driver', message: 'toets internals' }));
      const slow = exchange({ url: 'https://api.example.com/v1/slow' });
      replay.exchange({ type: 'start', exchange: slow });
      // Finishes before the page could send its request.
      const fast = exchange({ url: 'https://api.example.com/v1/fast' }, { body: 'fast' });
      replay.exchange({ type: 'start', exchange: { ...fast, response: null } });
      replay.exchange({ type: 'finish', exchange: fast });
      // A redirect stays one row: the page does not follow it.
      const moved = exchange(
        { url: 'https://api.example.com/v1/old' },
        { status: 302, headers: { location: '/v1/new' } },
      );
      replay.exchange({ type: 'start', exchange: moved });
      replay.exchange({ type: 'finish', exchange: moved });
      await expect.poll(() => responses.length, { timeout: 5_000 }).toBe(2);
      replay.exchange({
        type: 'finish',
        exchange: { ...slow, response: { ...fast.response!, body: 'slow' }, durationMs: 9 },
      });
      await expect.poll(() => responses.length, { timeout: 5_000 }).toBe(3);
      const byUrl = Object.fromEntries(responses.map((r) => [r.url(), r]));
      expect(await byUrl['https://api.example.com/v1/fast']?.text()).toBe('fast');
      expect(await byUrl['https://api.example.com/v1/slow']?.text()).toBe('slow');
      // A route never sees a redirected request: the redirect is replayed without its target.
      expect(byUrl['https://api.example.com/v1/old']?.status()).toBe(302);
      expect(await byUrl['https://api.example.com/v1/old']?.allHeaders()).not.toHaveProperty(
        'location',
      );
      expect(failures).toEqual([]);
      expect(logs).toEqual(['info hello from the app app']);
    } finally {
      await replay.close(100);
      await page.close();
    }
  });

  it('aborts what is in flight when it closes, and replays no network without snapshots', async () => {
    const { page, replay, failures } = await open();
    replay.exchange({ type: 'start', exchange: exchange({ url: 'https://api.example.com/poll' }) });
    await expect.poll(() => replay['pending'].size).toBe(1);
    await expect
      .poll(() => [...replay['pending'].values()].some((p) => p.routed), { timeout: 5_000 })
      .toBe(true);
    await replay.close(100);
    await expect.poll(() => failures).toEqual(['https://api.example.com/poll net::ERR_ABORTED']);
    await page.close();

    const off = await open(false);
    off.replay.exchange({ type: 'start', exchange: exchange({}) });
    off.replay.log(log({ message: 'still logged' }));
    await expect.poll(() => off.logs).toEqual(['info still logged app']);
    expect(off.responses).toEqual([]);
    await off.replay.close(100);
    await off.page.close();
  });

  it('caps the requests it replays, with one warning', async () => {
    const warnings: string[] = [];
    const replay = new MirrorReplay(true, (m) => warnings.push(m));
    for (let i = 0; i < MAX_REQUESTS + 5; i++) {
      replay.exchange({ type: 'start', exchange: exchange({}) });
    }
    expect(replay['pending'].size).toBe(MAX_REQUESTS);
    expect(warnings).toEqual([
      `trace: the network tab shows the first ${MAX_REQUESTS} requests; toets-network.har has them all`,
    ]);
    await replay.close(0);
  });
});
