import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { formatFailureDump, Key, screenshotPng, type ActionInfo } from '../src/index.js';
import type { ProtocolNode } from '@toets/protocol';
import { FakeMockServer } from '../src/testing/index.js';
import { screenshotWidth } from '../src/runtime/screenshot.js';
import { setup } from './fixtures.js';

const smallScreen = {
  initialFocus: 'a',
  viewport: { width: 40, height: 20 },
  root: {
    children: [
      {
        id: 'a',
        testId: 'a',
        text: 'A',
        focusable: true,
        bounds: { x: 0, y: 0, width: 10, height: 10 },
      },
      {
        id: 'b',
        testId: 'b',
        text: 'B',
        focusable: true,
        bounds: { x: 20, y: 0, width: 10, height: 10 },
      },
    ],
  },
};

describe('launch', () => {
  it('sends a black-box payload without SDK or mock', async () => {
    const { app, driver } = setup();
    await app.launch({ clearData: true });
    expect(driver.launches).toEqual([{ payload: { v: 1 }, clearData: true }]);
  });

  it('issues a token, points the app at the mock server and connects the SDK', async () => {
    const mock = new FakeMockServer();
    const { app, driver, host, runtime } = setup({ sdk: true, runtime: { mock } });
    expect(runtime.declaredCapabilities.has('media.state')).toBe(true);
    expect(app.platform.has('media.state')).toBe(false);
    await app.launch({ state: 'home', flags: { promo: false } });
    expect(driver.launches[0]?.payload).toEqual({
      v: 1,
      sdkUrl: 'ws://localhost:9323',
      token: 'token-1',
      mockUrl: 'http://localhost:9400',
      state: 'home',
      flags: { promo: false },
    });
    expect(host?.session?.hello.token).toBe('token-1');
    expect(app.platform.has('media.state')).toBe(true);
    expect(app.platform.has('network.mock')).toBe(true);
    // The tree domain: the SDK tree nests like the app's views.
    expect(app.platform.has('tree.hierarchy')).toBe(true);
  });

  it('refuses launch states without the SDK', async () => {
    const { app, driver } = setup();
    await expect(app.launch({ state: 'home' })).rejects.toMatchObject({
      code: 'CAPABILITY_MISSING',
    });
    expect(driver.launches).toEqual([]);
  });

  it('explains an SDK that never connects', async () => {
    const { app } = setup({ sdk: { connect: false } });
    const err = await app.launch().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'SDK_NOT_CONNECTED' });
    expect((err as Error).message).toBe(
      'The app did not connect to the toets SDK host at ws://localhost:9323 within 200ms.',
    );
  });

  it('closes the previous SDK session on relaunch and terminate', async () => {
    const { app, host } = setup({ sdk: true });
    await app.launch();
    await app.launch();
    expect(host?.sessions.map((s) => s.isClosed)).toEqual([true, false]);
    await app.terminate();
    expect(host?.sessions[1]?.isClosed).toBe(true);
  });

  it('reports launch, terminate and reset as steps', async () => {
    const titles: string[] = [];
    const { app } = setup({
      runtime: { hooks: { step: (i: ActionInfo, run) => (titles.push(i.title), run()) } },
    });
    await app.launch({ clearData: true });
    await app.reset();
    await app.terminate();
    expect(titles).toEqual(['launch clearData', 'reset', 'terminate']);
  });
});

describe('SDK composition', () => {
  it('answers queries from the SDK tree and falls back to the driver when it fails', async () => {
    const logs: string[] = [];
    const { app, host, runtime } = setup({ sdk: true, runtime: { log: (m) => logs.push(m) } });
    await app.launch();
    expect(await app.getByTestId('menu_home').text()).toBe('Home');
    expect(host!.session!.requests.some((r) => r.method === 'tree.get')).toBe(true);

    host!.session!.failing.add('tree.get');
    expect(await app.getByTestId('menu_settings').text()).toBe('Settings');
    expect(logs.some((l) => l.includes('SDK tree.get failed'))).toBe(true);
    expect((await runtime.takeLogs()).some((l) => l.source === 'driver')).toBe(true);
  });

  it('reattaches the SDK when the app reloads and reconnects with its launch token', async () => {
    const logs: string[] = [];
    const { app, host } = setup({ sdk: true, runtime: { log: (m) => logs.push(m) } });
    await app.launch();
    const first = host!.session!;
    let reconnect!: () => void;
    const reloaded = new Promise<void>((resolve) => (reconnect = resolve));
    const wait = host!.waitForSession.bind(host);
    host!.waitForSession = async (token, opts) => {
      await reloaded;
      return wait(token, opts);
    };
    // The app reloads (location.reload(), a JS restart): its session closes from the app side.
    await first.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Reads wait for the reconnect instead of answering from the driver meanwhile.
    const text = app.getByTestId('menu_home').text();
    reconnect();
    expect(await text).toBe('Home');
    const second = host!.session!;
    expect(second).not.toBe(first);
    expect(second.hello.token).toBe(first.hello.token);
    expect(second.requests.some((r) => r.method === 'tree.get')).toBe(true);
    expect(logs.some((l) => l.includes('SDK reconnected'))).toBe(true);

    // Ending the launch revokes its token.
    await app.terminate();
    expect(host!.revoked).toEqual([first.hello.token]);
    expect(second.isClosed).toBe(true);
  });

  it('falls back to the driver when a reloaded app does not reconnect', async () => {
    const logs: string[] = [];
    const { app, host } = setup({ sdk: true, runtime: { log: (m) => logs.push(m) } });
    await app.launch();
    host!.connect = false;
    await host!.session!.close();
    expect(await app.getByTestId('menu_home').text()).toBe('Home');
    expect(logs.some((l) => l.includes('did not reconnect'))).toBe(true);
    expect(host!.sessions).toHaveLength(1);
  });

  it("takes the driver's focus when the SDK sees none (native views without focus events)", async () => {
    const { app, driver } = setup({ sdk: true });
    await app.launch();
    const focused = await app.focus.current().testId();
    const tree = driver.protocolTree.bind(driver);
    const unfocus = (n: ProtocolNode): ProtocolNode => ({
      ...n,
      focused: false,
      children: n.children.map(unfocus),
    });
    driver.protocolTree = () => unfocus(tree());
    expect(await app.focus.current().testId()).toBe(focused);
    expect(await app.getByTestId(focused!).snapshot()).toContain('[focused');
  });

  it('waits for idle before each assertion check', async () => {
    const { app, host } = setup({ sdk: true });
    await app.launch();
    await app.getByTestId('menu_home').text();
    const methods = host!.session!.requests.map((r) => r.method);
    expect(methods.indexOf('sync.waitForIdle')).toBeLessThan(methods.indexOf('tree.get', 1));
  });

  it('surfaces SDK protocol errors as ToetsError', async () => {
    const { app, host } = setup({ sdk: true });
    await app.launch();
    host!.session!.failing.add('media.get');
    await expect(app.media.get()).rejects.toMatchObject({
      name: 'ToetsError',
      code: 'sdk.remote-error',
      message: 'fake media.get failure',
    });
  });

  it('collects app logs from the SDK', async () => {
    const { app, host, runtime } = setup({ sdk: true });
    await app.launch();
    host!.session!.notify('logs.entry', { level: 'error', message: 'boom', timestamp: 1 });
    expect(await runtime.takeLogs()).toEqual([
      { level: 'error', message: 'boom', timestamp: 1, source: 'app' },
    ]);
  });

  it('hands log entries to listeners as they arrive', async () => {
    const { app, host, runtime } = setup({ sdk: true });
    const seen: unknown[] = [];
    runtime.onLog(() => {
      throw new Error('a broken listener changes nothing');
    });
    const stop = runtime.onLog((entry) => seen.push(entry));
    await app.launch();
    host!.session!.notify('logs.entry', {
      level: 'error',
      message: 'Uncaught TypeError: boom',
      timestamp: 1,
      kind: 'uncaught',
      stack: 'TypeError: boom\n    at f (app.js:1:2)',
    });
    expect(seen).toContainEqual({
      level: 'error',
      message: 'Uncaught TypeError: boom',
      timestamp: 1,
      source: 'app',
      kind: 'uncaught',
      stack: 'TypeError: boom\n    at f (app.js:1:2)',
    });
    stop();
    const count = seen.length;
    host!.session!.notify('logs.entry', { level: 'info', message: 'later', timestamp: 2 });
    expect(seen).toHaveLength(count);
    expect((await runtime.takeLogs()).map((l) => l.message)).toContain('later');
  });
});

describe('network events', () => {
  it("hands the mock server's exchanges to listeners, and nothing without one", () => {
    const mock = new FakeMockServer();
    const { runtime } = setup({ runtime: { mock } });
    const seen: string[] = [];
    const stop = runtime.onExchange((e) => seen.push(`${e.type} ${e.exchange.url}`));
    const request = mock.begin({ url: 'https://api.example.com/a' });
    request.finish({ status: 201 });
    stop();
    mock.record({ url: 'https://api.example.com/b' });
    expect(seen).toEqual(['start https://api.example.com/a', 'finish https://api.example.com/a']);
    expect(mock.requests()[0]?.status).toBe(201);

    const { runtime: bare } = setup();
    expect(() => bare.onExchange(() => {})()).not.toThrow();
  });
});

describe('the tree behind a read', () => {
  it('is what the latest read saw, from the driver or the SDK, and counts reads', async () => {
    const { app, runtime, driver } = setup();
    await app.launch();
    const target = runtime.target;
    const before = target.reads;
    await expect(app.getByTestId('rail_trending').count()).resolves.toBe(1);
    expect(target.reads).toBeGreaterThan(before);
    expect(target.lastTree()).toBe(driver.lastTree());
    expect(target.lastTree()?.root.children.length).toBeGreaterThan(0);
    // The fake answers `focused` without a whole tree: nothing to reuse.
    await target.focused();
    expect(target.lastTree()).toBeNull();

    const sdk = setup({ sdk: true });
    await sdk.app.launch();
    await sdk.runtime.target.query([{ kind: 'testId', value: 'rail_trending' }]);
    const seen = sdk.runtime.target.lastTree();
    expect(seen).not.toBeNull();
    expect(seen).not.toBe(sdk.driver.lastTree());
  });
});

describe('screenshots', () => {
  it('crops elements and paints masks', async () => {
    const { app } = setup({ screen: smallScreen });
    const full = PNG.sync.read(Buffer.from(screenshotPng(await app.screenshot())));
    expect([full.width, full.height]).toEqual([40, 20]);

    const el = PNG.sync.read(Buffer.from(screenshotPng(await app.getByTestId('b').screenshot())));
    expect([el.width, el.height]).toEqual([10, 10]);

    const masked = PNG.sync.read(
      Buffer.from(screenshotPng(await app.screenshot({ mask: [app.getByTestId('a')] }))),
    );
    expect([...masked.data.subarray(0, 4)]).toEqual([255, 0, 255, 255]);
    expect([...full.data.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
  });

  it('scales by the pixel ratio when the tree reports one', () => {
    const png = PNG.sync.write(new PNG({ width: 1920, height: 1080 }));
    // A viewport derived from a dialog (smaller than the screen) does not skew the scale.
    expect(screenshotWidth(png, { width: 1440, height: 810, pixelRatio: 1 })).toBe(1920);
    expect(screenshotWidth(png, { width: 960, height: 540, pixelRatio: 2 })).toBe(960);
    expect(screenshotWidth(png, { width: 1440, height: 810 })).toBe(1440);
    // No ratio and no uniform scale: bounds are taken to be screenshot pixels.
    expect(screenshotWidth(png, { width: 1500, height: 700 })).toBe(1920);
    // A ratio that is no positive number is ignored.
    expect(screenshotWidth(png, { width: 960, height: 540, pixelRatio: Number.NaN })).toBe(960);
    expect(screenshotWidth(png, { width: 960, height: 540, pixelRatio: -2 })).toBe(960);
    expect(screenshotWidth(png, { width: 960, height: 540, pixelRatio: Infinity })).toBe(960);
    // Not a PNG: the viewport width.
    expect(screenshotWidth(new Uint8Array(8), { width: 960, height: 540 })).toBe(960);
  });

  it('rejects foreign screenshot values', () => {
    expect(() => screenshotPng({} as never)).toThrow('Not a toets screenshot.');
  });
});

describe('platform', () => {
  it('emits events only with platform.events', async () => {
    const { app } = setup();
    await expect(app.platform.emit('suspend')).rejects.toMatchObject({
      code: 'CAPABILITY_MISSING',
    });
    const ok = setup({ capabilities: ['platform.events'] });
    await ok.app.platform.emit('suspend');
    expect(ok.driver.events).toEqual(['suspend']);
  });

  it('restores a lost network between tests', async () => {
    const { app, driver, runtime } = setup({ capabilities: ['platform.events'] });
    await app.platform.emit('network-lost');
    await runtime.isolate();
    expect(driver.events).toEqual(['network-lost', 'network-restored']);
    await runtime.isolate();
    expect(driver.events).toHaveLength(2);
  });

  it('runs platformOnly only on the matching platform', async () => {
    const { app, driver } = setup();
    const seen: unknown[] = [];
    await app.platformOnly('tvos', async (h) => void seen.push(h));
    await app.platformOnly('web', async (h) => void seen.push(h));
    expect(seen).toEqual([driver]);
  });
});

describe('isolation and failure dumps', () => {
  it('isolate terminates, resets mocks and clears state', async () => {
    const mock = new FakeMockServer();
    const { app, driver, runtime } = setup({ runtime: { mock } });
    await app.launch();
    app.network.use('handler');
    mock.record({ url: '/x' });
    await app.remote.press(Key.DOWN);
    await runtime.isolate();
    expect(driver.launched).toBe(false);
    expect(mock.handlers).toEqual([]);
    expect(mock.recorded).toEqual([]);
    expect(runtime.keyLog).toEqual([]);
  });

  it('collects a readable failure dump', async () => {
    const mock = new FakeMockServer();
    const { app, driver, runtime } = setup({
      screen: smallScreen,
      capabilities: ['key.longpress'],
      runtime: { mock, keyOverrides: { FAST_FORWARD: { as: Key.RIGHT, holdMs: 800 } } },
    });
    await app.remote.press(Key.RIGHT);
    await app.remote.press(Key.FAST_FORWARD);
    driver.log('warn', 'slow frame');
    mock.record({ url: 'http://localhost:9400/api/home', timestamp: 0 });
    const dump = await runtime.failureDump();
    expect(dump.screenshot?.length).toBeGreaterThan(0);
    const text = formatFailureDump({
      ...dump,
      logs: dump.logs.map((l) => ({ ...l, timestamp: 0 })),
    });
    expect(text).toBe(
      [
        '# toets failure dump',
        '',
        '- platform: web',
        '- capabilities: key.longpress, network.mock',
        '- sdk: off (black-box)',
        '- focused: b "B"',
        '- keyboard: none',
        '- last keys: RIGHT, FAST_FORWARD (override: hold RIGHT 800ms)',
        '',
        '## Screen',
        '',
        '```yaml',
        '- a "A"',
        '- b "B" [focused]',
        '```',
        '',
        '## Logs (last 1)',
        '',
        '- 00:00:00.000 warn [app] slow frame',
        '',
        '## Requests (last 1)',
        '',
        '- 00:00:00.000 GET http://localhost:9400/api/home -> 200 (mocked)',
        '',
      ].join('\n'),
    );
  });

  it('keeps failed requests in the dump even when older than the last 20', async () => {
    const mock = new FakeMockServer();
    const { runtime } = setup({ runtime: { mock } });
    mock.record({
      url: 'https://api.example.com/v1/me',
      status: null,
      mocked: false,
      error: { code: 'MOCK_UPSTREAM_UNREACHABLE', message: 'connect ECONNREFUSED' },
      timestamp: 0,
    });
    for (let i = 0; i < 25; i++) mock.record({ url: `/ok/${i}`, timestamp: 0 });
    const dump = await runtime.failureDump();
    expect(dump.requests).toHaveLength(21);
    expect(dump.requests[0]?.url).toBe('https://api.example.com/v1/me');
    expect(dump.requests[1]?.url).toBe('/ok/5');
    expect(formatFailureDump(dump)).toContain(
      '- 00:00:00.000 GET https://api.example.com/v1/me -> failed: MOCK_UPSTREAM_UNREACHABLE connect ECONNREFUSED',
    );
  });

  it('never throws when the driver is broken', async () => {
    const { driver, runtime } = setup();
    driver.tree = async () => {
      throw new Error('session lost');
    };
    driver.focused = driver.tree as never;
    const dump = await runtime.failureDump();
    expect(dump.screen).toBe('unavailable: session lost');
    expect(dump.focused).toBe('unavailable: session lost');
  });
});
