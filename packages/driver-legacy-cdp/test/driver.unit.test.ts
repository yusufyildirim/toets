import { Key, ToetsError, type ElementSnapshot } from '@toets/core';
import { WEB_KEY_PRESETS } from '@toets/core/web';
import { afterEach, describe, expect, it } from 'vitest';
import { createLegacyCdpDriver, type LegacyCdpDriver } from '../src/index.js';
import { CdpConnection, pageWebSocketUrl } from '../src/cdp.js';
import { resolveOptions } from '../src/options.js';
import { FakeCdp, M47_COMMIT_MS, type Engine } from './fake-cdp.js';

let fake: FakeCdp | undefined;
let driver: LegacyCdpDriver | undefined;
const logs: string[] = [];

afterEach(async () => {
  await driver?.stop();
  await fake?.close();
  driver = undefined;
  fake = undefined;
  logs.length = 0;
});

async function setup(
  engine: Engine,
  opts: { endpoint?: 'http' | 'ws'; headers?: Record<string, string>; initScript?: boolean } = {},
): Promise<{ fake: FakeCdp; driver: LegacyCdpDriver }> {
  fake = await FakeCdp.start(engine);
  driver = createLegacyCdpDriver(
    {
      url: 'http://192.168.1.20:3000/',
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.initScript ? { launchTransport: 'initScript' as const } : {}),
      keys: WEB_KEY_PRESETS.tizen,
    },
    {
      device: { address: opts.endpoint === 'ws' ? fake.wsUrl : fake.httpUrl, meta: {} },
      log: (m) => logs.push(m),
    },
  );
  return { fake, driver };
}

const code = async (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(
    () => undefined,
    (e: unknown) => (e instanceof ToetsError ? e.code : String(e)),
  );

describe('connecting', () => {
  it('finds the page in /json/list and enables what Chrome 47 has', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    const methods = fake.received.map((r) => r.method);
    expect(methods).toEqual([
      'Schema.getDomains',
      'Page.enable',
      'Runtime.enable',
      'Network.enable',
      'Inspector.enable',
      'Console.enable',
      // Not on Chrome 47: tried, and the error ignored.
      'Page.bringToFront',
    ]);
  });

  it('uses Log and Runtime events on engines that have them', async () => {
    const { fake, driver } = await setup('m108', { endpoint: 'ws' });
    await driver.start();
    expect(fake.received.map((r) => r.method)).toContain('Log.enable');
    expect(fake.received.map((r) => r.method)).not.toContain('Console.enable');
  });

  it('sends headers and never logs them; refused credentials fail at once', async () => {
    const { fake, driver: refused } = await setup('m47', {
      headers: { Authorization: 'Bearer wrong' },
    });
    fake.auth = 'Bearer s3cret';
    const error = await refused.start().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToetsError);
    expect((error as ToetsError).code).toBe('LEGACY_CDP_CONNECT_FAILED');
    expect((error as ToetsError).hint).toMatch(/headers/);
    expect(JSON.stringify([String(error), (error as ToetsError).hint, logs])).not.toMatch(
      /wrong|s3cret/,
    );

    const accepted = createLegacyCdpDriver(
      { url: 'http://192.168.1.20:3000/' },
      { device: { address: fake.httpUrl, meta: { headers: { Authorization: 'Bearer s3cret' } } } },
    );
    driver = accepted;
    await accepted.start();
    expect(fake.connections).toBe(1);
  });

  it('requires an endpoint', () => {
    expect(() => createLegacyCdpDriver({ url: 'http://tv.local/' })).toThrow(
      expect.objectContaining({ code: 'LEGACY_CDP_NO_ENDPOINT' }),
    );
  });
});

describe('reads', () => {
  it('installs the agent once per document and answers through it', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.page.agent.focused = { ref: 'n.1', testId: 'card' };
    expect(await driver.focused()).toEqual({ ref: 'n.1', testId: 'card' });
    expect(await driver.focused()).toEqual({ ref: 'n.1', testId: 'card' });
    const evaluations = fake.calls('Runtime.evaluate').map((r) => String(r.params.expression));
    expect(evaluations.filter((e) => e.startsWith('(function(){function'))).toHaveLength(1);
    expect(fake.calls('Runtime.evaluate').every((r) => r.params.awaitPromise === undefined)).toBe(
      true,
    );
  });

  it('reconnects after a drop and reads again once', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    fake.page.agent.focused = { ref: 'n.2' };
    let dropped = false;
    fake.handlers.set('Runtime.evaluate', () => {
      if (dropped) return undefined;
      dropped = true;
      return 'close';
    });
    expect(await driver.focused()).toEqual({ ref: 'n.2' });
    expect(fake.connections).toBe(2);
    // Domains are enabled again on the new connection.
    expect(fake.calls('Page.enable').map((r) => r.connection)).toEqual([1, 2]);
    expect(logs).toContain('legacy-cdp: reconnected to the page');
  });

  it('gives the page window focus on every connection', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    fake.drop();
    await driver.focused();
    expect(fake.calls('Page.bringToFront').map((r) => r.connection)).toEqual([1, 2]);
  });
});

describe('actions whose delivery is uncertain', () => {
  it('fails a press whose connection drops and never sends it again', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.handlers.set('Input.dispatchKeyEvent', (params) =>
      params.type === 'rawKeyDown' ? 'close' : undefined,
    );
    expect(await code(driver.press(Key.RIGHT))).toBe('LEGACY_CDP_CONNECTION_LOST');
    fake.handlers.delete('Input.dispatchKeyEvent');
    // The next call reconnects; the lost key down is not replayed.
    await driver.focused();
    expect(fake.connections).toBe(2);
    expect(fake.calls('Input.dispatchKeyEvent')).toHaveLength(1);
  });

  it('fails a navigation whose answer never came', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.handlers.set('Page.navigate', (params) =>
      params.url === 'about:blank' ? undefined : 'close',
    );
    expect(await code(driver.launch({ payload: { v: 1 } }))).toBe('LEGACY_CDP_CONNECTION_LOST');
    expect(fake.calls('Page.navigate').filter((r) => r.params.url !== 'about:blank')).toHaveLength(
      1,
    );
  });
});

describe('crashes', () => {
  it('fails the read in flight and later calls until the next launch', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    fake.handlers.set('Runtime.evaluate', () => {
      setTimeout(() => fake.emit('Inspector.targetCrashed'), 10);
      return 'hang';
    });
    expect(await code(driver.focused())).toBe('LEGACY_CDP_PAGE_CRASHED');
    fake.handlers.delete('Runtime.evaluate');
    expect(await code(driver.tree())).toBe('LEGACY_CDP_PAGE_CRASHED');
    expect(logs).toContain('legacy-cdp: the page crashed');

    await driver.launch({ payload: { v: 1 } });
    fake.page.agent.focused = { ref: 'n.3' };
    expect(await driver.focused()).toEqual({ ref: 'n.3' });
  });
});

describe('launch', () => {
  it('puts the payload into the URL and returns once the document loaded', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    await driver.launch({ payload: { v: 1, token: 't' } });
    const navigations = fake.calls('Page.navigate').map((r) => String(r.params.url));
    expect(navigations).toHaveLength(1);
    expect(navigations[0]).toMatch(/^http:\/\/192\.168\.1\.20:3000\/\?__toets=/);
    expect(fake.page.readyState).toBe('complete');
  });

  it('survives the connection moving with the page after the navigation was answered', async () => {
    const { fake, driver } = await setup('m108');
    fake.dropOnFirstNavigation = true;
    await driver.start();
    await driver.launch({ payload: { v: 1 } });
    expect(fake.connections).toBe(2);
    expect(fake.calls('Page.navigate')).toHaveLength(1);
  });

  it('registers the init script on Chrome 47 and reloads once when a new connection missed it', async () => {
    const { fake, driver } = await setup('m47', { initScript: true });
    fake.dropOnFirstNavigation = true;
    await driver.start();
    await driver.launch({ payload: { v: 1 } });
    expect(fake.calls('Page.addScriptToEvaluateOnNewDocument')).toHaveLength(2);
    expect(fake.calls('Page.addScriptToEvaluateOnLoad').map((r) => r.connection)).toEqual([1, 2]);
    expect(fake.calls('Page.reload')).toHaveLength(1);
    expect(fake.page.payload).toBe(true);
  });

  it('fails on an HTTP error', async () => {
    const { fake, driver } = await setup('m47');
    fake.page.status = 404;
    await driver.start();
    const error = await driver.launch({ payload: { v: 1 } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'WEB_LAUNCH_FAILED' });
    expect(String(error)).toMatch(/HTTP 404/);
  });
});

describe('keys and text', () => {
  it('sends rawKeyDown, char and keyUp with the legacy key fields, never modifiers', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    await driver.press(Key.SELECT);
    await driver.press(Key.BACK);
    const events = fake.calls('Input.dispatchKeyEvent').map((r) => r.params);
    expect(events.map((e) => [e.type, e.windowsVirtualKeyCode, e.keyIdentifier])).toEqual([
      ['rawKeyDown', 13, 'Enter'],
      ['char', 13, 'Enter'],
      ['keyUp', 13, 'Enter'],
      ['rawKeyDown', 10009, 'U+2719'],
      ['keyUp', 10009, 'U+2719'],
    ]);
    expect(events[1]).toMatchObject({ text: '\r' });
    expect(events.some((e) => 'modifiers' in e || 'commands' in e)).toBe(false);
  });

  it('repeats a held key with autoRepeat', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    await driver.press(Key.RIGHT, { holdMs: 650 });
    const types = fake
      .calls('Input.dispatchKeyEvent')
      .map((r) => [r.params.type, r.params.autoRepeat]);
    expect(types[0]).toEqual(['rawKeyDown', false]);
    expect(types.slice(1, -1).every(([type, repeat]) => type === 'rawKeyDown' && repeat)).toBe(
      true,
    );
    expect(types.length).toBeGreaterThan(3);
    expect(types.at(-1)?.[0]).toBe('keyUp');
  });

  it('types text as char events into the focused field', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    expect(await code(driver.text.insert('hi', null))).toBe('WEB_NO_TEXT_FIELD');
    fake.page.field = 'input';
    await driver.text.insert('hé', null);
    expect(fake.calls('Input.dispatchKeyEvent').map((r) => [r.params.type, r.params.text])).toEqual(
      [
        ['char', 'h'],
        ['char', 'é'],
      ],
    );
  });
});

describe('logs', () => {
  it('reads Console.messageAdded on Chrome 47', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.emit('Console.messageAdded', {
      message: {
        source: 'console-api',
        level: 'warning',
        text: 'careful',
        timestamp: 1_700_000_000.5,
      },
    });
    fake.emit('Console.messageAdded', {
      message: {
        source: 'javascript',
        level: 'error',
        text: 'Uncaught TypeError: x',
        timestamp: 1_700_000_001,
      },
    });
    await driver.focused();
    expect((await driver.drainLogs()).map((l) => [l.level, l.message, l.timestamp])).toEqual([
      ['warn', 'careful', 1_700_000_000_500],
      ['error', 'Uncaught TypeError: x', 1_700_000_001_000],
    ]);
  });

  it('reads Runtime and Log events on newer engines, without the replay of a new connection', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    const consoleCall = {
      type: 'log',
      args: [
        { type: 'string', value: 'count' },
        { type: 'number', value: 2 },
        { type: 'object', description: 'Object' },
      ],
      timestamp: 1_700_000_000_000,
    };
    fake.emit('Runtime.consoleAPICalled', consoleCall);
    fake.emit('Runtime.exceptionThrown', {
      timestamp: 1_700_000_000_100,
      exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom\n    at x' } },
    });
    fake.emit('Log.entryAdded', {
      entry: {
        source: 'network',
        level: 'error',
        text: 'Failed to load resource',
        timestamp: 1_700_000_000_200,
      },
    });
    await driver.focused();
    expect((await driver.drainLogs()).map((l) => [l.level, l.message])).toEqual([
      ['info', 'count 2 Object'],
      ['error', 'Uncaught Error: boom\n    at x'],
      ['error', 'Failed to load resource'],
    ]);

    // A new connection replays the page's earlier messages: only new ones count.
    fake.handlers.set('Runtime.enable', () => {
      setTimeout(() => {
        fake.emit('Runtime.consoleAPICalled', consoleCall);
        fake.emit('Runtime.consoleAPICalled', { ...consoleCall, timestamp: 1_700_000_001_000 });
      }, 0);
      return {};
    });
    fake.drop();
    await driver.focused();
    await new Promise((r) => setTimeout(r, 20));
    expect((await driver.drainLogs()).map((l) => l.timestamp)).toEqual([1_700_000_001_000]);
  });
});

describe('reset and platform events', () => {
  it('clears origins with Storage where the engine has it', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    await driver.launch({ payload: { v: 1 } });
    await driver.reset();
    expect(fake.calls('Network.clearBrowserCookies')).toHaveLength(1);
    expect(fake.calls('Storage.clearDataForOrigin').map((r) => r.params.origin)).toEqual([
      'http://192.168.1.20:3000',
    ]);
  });

  it('clears web storage and the cache on Chrome 47', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    await driver.launch({ payload: { v: 1 } });
    await driver.reset();
    const expressions = fake.calls('Runtime.evaluate').map((r) => String(r.params.expression));
    expect(expressions.some((e) => e.includes('localStorage.clear()'))).toBe(true);
    expect(fake.calls('Network.clearBrowserCache')).toHaveLength(1);
    expect(fake.calls('Storage.clearDataForOrigin')).toHaveLength(0);
  });

  it('keeps the page offline across reconnects', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    await driver.emit('network-lost');
    fake.drop();
    await driver.focused();
    expect(
      fake.calls('Network.emulateNetworkConditions').map((r) => [r.connection, r.params.offline]),
    ).toEqual([
      [1, true],
      [2, true],
    ]);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const evaluations = (fake: FakeCdp, part: string) =>
  fake.calls('Runtime.evaluate').filter((r) => String(r.params.expression).includes(part));

describe('actions are never sent twice', () => {
  it('fails deleteBackward whose connection drops instead of deleting again', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.page.field = 'input';
    let dropped = false;
    fake.handlers.set('Runtime.evaluate', (params) => {
      if (dropped || !String(params.expression).includes("execCommand('delete')")) return undefined;
      dropped = true;
      return 'close';
    });
    expect(await code(driver.text.deleteBackward(2, null))).toBe('LEGACY_CDP_CONNECTION_LOST');
    expect(evaluations(fake, "execCommand('delete')")).toHaveLength(1);
    expect(fake.connections).toBe(1);
  });

  it('fails replace and suspend whose connection drops, once each', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    fake.page.field = 'input';
    fake.handlers.set('Runtime.evaluate', (params) =>
      /execCommand|visibilityState/.test(String(params.expression)) ? 'close' : undefined,
    );
    expect(await code(driver.text.replace({ ref: 'n.1' } as ElementSnapshot, ''))).toBe(
      'LEGACY_CDP_CONNECTION_LOST',
    );
    expect(evaluations(fake, "execCommand('selectAll')")).toHaveLength(1);
    expect(await code(driver.emit('suspend'))).toBe('LEGACY_CDP_CONNECTION_LOST');
    expect(evaluations(fake, 'visibilityState')).toHaveLength(1);
  });

  it('does not run an action again in a new document', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    let lost = false;
    fake.handlers.set('Runtime.evaluate', (params) => {
      if (lost || !String(params.expression).includes('visibilityState')) return undefined;
      lost = true;
      return { error: { code: -32000, message: 'Execution context was destroyed.' } };
    });
    expect(await code(driver.emit('resume'))).toBe('LEGACY_CDP_EVALUATE_FAILED');
    expect(evaluations(fake, 'visibilityState')).toHaveLength(1);
  });

  it('sends an action that never left on the new connection', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    fake.drop();
    await sleep(20);
    await driver.press(Key.RIGHT);
    expect(fake.calls('Input.dispatchKeyEvent').map((r) => [r.params.type, r.connection])).toEqual([
      ['rawKeyDown', 2],
      ['keyUp', 2],
    ]);
  });
});

describe('a press that fails', () => {
  it('sends no keyUp on another connection when char drops', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.handlers.set('Input.dispatchKeyEvent', (params) =>
      params.type === 'char' ? 'close' : undefined,
    );
    expect(await code(driver.press(Key.SELECT))).toBe('LEGACY_CDP_CONNECTION_LOST');
    await sleep(50);
    expect(fake.connections).toBe(1);
    expect(fake.calls('Input.dispatchKeyEvent').map((r) => r.params.type)).toEqual([
      'rawKeyDown',
      'char',
    ]);
  });

  it('releases the key on the same connection and keeps the original error', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.handlers.set('Input.dispatchKeyEvent', (params) =>
      params.type === 'char'
        ? { error: { code: -32602, message: 'Invalid parameters' } }
        : undefined,
    );
    const error = await driver.press(Key.SELECT).catch((e: unknown) => e);
    expect(String(error)).toMatch(/Invalid parameters/);
    expect(fake.calls('Input.dispatchKeyEvent').map((r) => [r.params.type, r.connection])).toEqual([
      ['rawKeyDown', 1],
      ['char', 1],
      ['keyUp', 1],
    ]);
  });
});

describe('stopping', () => {
  it('cancels a reconnect in flight and leaves no socket open', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    fake.handlers.set('Page.enable', async (_params, { connection }) => {
      if (connection > 1) await sleep(100);
      return undefined;
    });
    fake.drop();
    const read = driver.focused().catch((e: unknown) => e);
    await sleep(40);
    await driver.stop();
    expect(await read).toMatchObject({ code: 'LEGACY_CDP_NOT_STARTED' });
    await sleep(200);
    expect(fake.connections).toBe(2);
    expect(fake.openSockets).toBe(0);
    expect(fake.calls('Runtime.enable').map((r) => r.connection)).toEqual([1]);
  });

  it('stops a start in progress at once', async () => {
    const { fake, driver } = await setup('m108');
    fake.handlers.set('Page.enable', () => 'hang');
    const started = driver.start().catch((e: unknown) => e);
    await sleep(40);
    const at = Date.now();
    await driver.stop();
    expect(Date.now() - at).toBeLessThan(1000);
    expect(await started).toMatchObject({ code: 'LEGACY_CDP_NOT_STARTED' });
    await sleep(50);
    expect(fake.openSockets).toBe(0);
  });

  it('does not open a socket for an aborted signal', async () => {
    const { fake } = await setup('m108');
    const error = await CdpConnection.open(fake.wsUrl, {
      timeoutMs: 1000,
      signal: AbortSignal.abort(),
    }).catch((e: unknown) => e);
    expect(String(error)).toMatch(/aborted/);
    await sleep(50);
    expect(fake.connections).toBe(0);
  });
});

describe('network emulation after a crash', () => {
  it('goes back online at the next launch when restoring failed', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    await driver.emit('network-lost');
    fake.emit('Inspector.targetCrashed');
    await sleep(20);
    expect(await code(driver.emit('network-restored'))).toBe('LEGACY_CDP_PAGE_CRASHED');
    await driver.launch({ payload: { v: 1 } });
    expect(fake.calls('Network.emulateNetworkConditions').map((r) => r.params.offline)).toEqual([
      true,
      false,
    ]);
    // Online already: the next launch sends nothing.
    await driver.launch({ payload: { v: 1 } });
    expect(fake.calls('Network.emulateNetworkConditions')).toHaveLength(2);
  });

  it('never takes the next launch offline when going offline failed', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    fake.emit('Inspector.targetCrashed');
    await sleep(20);
    // Failed, so never recorded: nothing restores it between tests.
    expect(await code(driver.emit('network-lost'))).toBe('LEGACY_CDP_PAGE_CRASHED');
    await driver.launch({ payload: { v: 1 } });
    const sent = fake.calls('Network.emulateNetworkConditions').map((r) => r.params.offline);
    expect(sent.at(-1)).toBe(false);
  });
});

describe('aborting a start', () => {
  it('fails with RUN_STOPPED when the run is stopped', async () => {
    const { fake, driver } = await setup('m108');
    fake.handlers.set('Page.enable', () => 'hang');
    const abort = new AbortController();
    const started = driver.start({ signal: abort.signal }).catch((e: unknown) => e);
    await sleep(40);
    abort.abort();
    expect(await started).toMatchObject({ code: 'RUN_STOPPED' });
    await driver.stop();
  });
});

describe('Chrome 47 navigation', () => {
  it.each(['m47', 'm108'] as const)('fails at once on the error page of %s', async (engine) => {
    const { fake, driver } = await setup(engine);
    await driver.start();
    fake.page.fails = true;
    const at = Date.now();
    const error = await driver.launch({ payload: { v: 1 } }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'WEB_LAUNCH_FAILED' });
    expect(String(error)).toMatch(/error page/);
    expect(Date.now() - at).toBeLessThan(2000);
  });

  it('waits for the reloaded document, not the one still answering', async () => {
    const { fake, driver } = await setup('m47', { initScript: true });
    fake.dropOnFirstNavigation = true;
    await driver.start();
    await driver.launch({ payload: { v: 1 } });
    expect(fake.calls('Page.reload')).toHaveLength(1);
    expect(fake.page).toMatchObject({ payload: true, stale: false });
    // The old document answers longer than one poll.
    expect(M47_COMMIT_MS).toBeGreaterThan(50);
  });

  it('keeps polling while redirects replace the document', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    let lost = 0;
    fake.handlers.set('Runtime.evaluate', (params) => {
      if (!String(params.expression).includes('readyState') || lost >= 4) return undefined;
      lost++;
      return { error: { code: -32000, message: 'Cannot find context with specified id' } };
    });
    await driver.launch({ payload: { v: 1 } });
    expect(lost).toBe(4);
  });

  it('fails unloading a crashed page at once', async () => {
    const { fake, driver } = await setup('m108');
    await driver.start();
    await driver.launch({ payload: { v: 1 } });
    fake.handlers.set('Runtime.evaluate', () =>
      fake.page.href === 'about:blank'
        ? (setTimeout(() => fake.emit('Inspector.targetCrashed'), 5), 'hang')
        : undefined,
    );
    const at = Date.now();
    expect(await code(driver.terminate())).toBe('LEGACY_CDP_PAGE_CRASHED');
    expect(Date.now() - at).toBeLessThan(2000);
  });
});

describe('Chrome 47 console', () => {
  it('formats every argument of a console call', async () => {
    const { fake, driver } = await setup('m47');
    await driver.start();
    fake.emit('Console.messageAdded', {
      message: {
        source: 'console-api',
        level: 'log',
        text: 'count',
        parameters: [
          { type: 'string', value: 'count' },
          { type: 'number', value: 2 },
          { type: 'object', description: 'Object' },
        ],
        timestamp: 1_700_000_000,
      },
    });
    await driver.focused();
    expect((await driver.drainLogs()).map((l) => l.message)).toEqual(['count 2 Object']);
  });
});

describe('endpoints', () => {
  it('keeps the query and path of an HTTP endpoint', async () => {
    const { fake } = await setup('m108');
    const url = await pageWebSocketUrl(`${fake.httpUrl}/browsers/7?token=abc`, { timeoutMs: 1000 });
    expect(url).toBe(fake.wsUrl);
    expect(fake.listRequests).toEqual(['/browsers/7/json/list?token=abc']);
  });
});

describe('options', () => {
  const device = (headers: unknown) => ({ address: 'ws://tv:9222', meta: { headers } });

  it('rejects headers that are no object of strings', () => {
    for (const headers of [['Authorization', 'x'], 'x', { a: 1 }]) {
      expect(() =>
        resolveOptions({ url: 'http://tv.local/', headers } as never, {}, device(undefined)),
      ).toThrow(expect.objectContaining({ code: 'WEB_INVALID_CONFIG' }));
    }
    expect(() => resolveOptions({ url: 'http://tv.local/' }, {}, device([]))).toThrow(
      expect.objectContaining({ code: 'WEB_INVALID_CONFIG' }),
    );
  });

  it("lets the leased device's headers win, whatever their case", () => {
    const resolved = resolveOptions(
      { url: 'http://tv.local/', headers: { authorization: 'Bearer config', 'X-Trace': '1' } },
      {},
      device({ Authorization: 'Bearer lease' }),
    );
    expect(resolved.headers).toEqual({ Authorization: 'Bearer lease', 'X-Trace': '1' });
  });
});
