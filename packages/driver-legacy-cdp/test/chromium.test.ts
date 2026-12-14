/**
 * The driver against a real Chromium over its DevTools port, through `/json/list` and through a
 * page WebSocket URL: launch, reads, keys, text, screenshots, logs, reset, platform events.
 */
import { Key, ToetsError, pngSize, type ElementSnapshot } from '@toets/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLegacyCdpDriver, type LegacyCdpDriver } from '../src/index.js';
import {
  chromiumAvailable,
  serveFixtures,
  startChromium,
  type DebuggableChromium,
} from './chromium.js';

const available = chromiumAvailable();
if (!available) console.warn('[toets] Chromium not installed: skipping legacy CDP browser tests');

describe.skipIf(!available)('legacy CDP driver in Chromium', () => {
  let browser: DebuggableChromium;
  let app: { url: string; close: () => Promise<void> };
  let driver: LegacyCdpDriver;

  const one = async (testId: string): Promise<ElementSnapshot> => {
    const [el] = await driver.query([{ kind: 'testId', value: testId }]);
    if (!el) throw new Error(`no ${testId}`);
    return el;
  };
  const textOf = async (testId: string) => (await one(testId)).text;
  const eventually = async (read: () => Promise<unknown>, expected: unknown) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const value = await read();
      if (JSON.stringify(value) === JSON.stringify(expected) || Date.now() > deadline) {
        expect(value).toEqual(expected);
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  beforeAll(async () => {
    [browser, app] = await Promise.all([startChromium(), serveFixtures()]);
    driver = createLegacyCdpDriver(
      { url: app.url },
      { device: { address: browser.endpoint, meta: {} } },
    );
    await driver.start();
  });

  afterAll(async () => {
    await driver?.stop();
    await browser?.close();
    await app?.close();
  });

  it('launches the app with the payload in its URL', async () => {
    await driver.launch({ payload: { v: 1, token: 't' } });
    expect(await textOf('payload')).toBe('query');
    expect((await driver.focused())?.testId).toBe('card-0');
  });

  it('reads the tree with layout', async () => {
    const tree = await driver.tree();
    expect(tree.viewport.width).toBeGreaterThan(0);
    const card = await one('card-1');
    expect(card).toMatchObject({ text: 'One', visible: true, focusable: true });
    expect(card.bounds).toMatchObject({ width: 200, height: 100 });
  });

  it('moves focus with trusted key presses', async () => {
    await driver.press(Key.RIGHT);
    await eventually(async () => (await driver.focused())?.testId, 'card-1');
    await driver.press(Key.LEFT);
    await eventually(async () => (await driver.focused())?.testId, 'card-0');
    expect(await textOf('keys')).toBe('39,37');
  });

  it('enters text into the focused field', async () => {
    await driver.press(Key.DOWN);
    await eventually(async () => (await driver.focused())?.testId, 'search');
    expect(await driver.text.isOpen()).toBe(true);
    await driver.text.insert('tizen', null);
    await driver.text.deleteBackward(2, null);
    expect((await one('search')).value).toBe('tiz');
    const field = await one('search');
    await driver.text.replace(field, 'webos');
    expect((await one('search')).value).toBe('webos');
  });

  it('takes viewport and element screenshots', async () => {
    const full = await driver.screenshot();
    expect(pngSize(full)).toMatchObject({ width: expect.any(Number) as number });
    const card = await one('card-2');
    const shot = await driver.screenshot({ element: card.ref });
    const scale = (pngSize(full)?.width ?? 0) / (await driver.tree()).viewport.width;
    expect(pngSize(shot)).toEqual({ width: 200 * scale, height: 100 * scale });
  });

  it('collects console logs', async () => {
    await driver.drainLogs();
    await driver.launch({ payload: { v: 1 } });
    await eventually(
      async () => (await driver.drainLogs()).some((l) => l.message.startsWith('fixture ready')),
      true,
    );
  });

  it('goes offline and back', async () => {
    await driver.emit('network-lost');
    await eventually(() => textOf('online'), 'offline');
    await driver.emit('network-restored');
    await eventually(() => textOf('online'), 'online');
  });

  it('clears data on reset', async () => {
    await driver.launch({ payload: { v: 1 } });
    expect(await textOf('visits')).not.toBe('visits 1');
    await driver.launch({ payload: { v: 1 }, clearData: true });
    expect(await textOf('visits')).toBe('visits 1');
  });

  it('delivers the payload through an init script, and to deep link pages', async () => {
    const viaScript = createLegacyCdpDriver(
      { url: app.url, launchTransport: 'initScript' },
      { device: { address: browser.endpoint, meta: {} } },
    );
    await driver.stop();
    try {
      await viaScript.start();
      await viaScript.launch({ payload: { v: 1 } });
      const [payload] = await viaScript.query([{ kind: 'testId', value: 'payload' }]);
      expect(payload?.text).toBe('global');
      await viaScript.launch({
        payload: { v: 1 },
        deepLink: viaScript.deepLinks.translate(new URL('myapp://index.html?x=1')),
      });
      const [linked] = await viaScript.query([{ kind: 'testId', value: 'payload' }]);
      expect(linked?.text).toBe('global');
    } finally {
      await viaScript.stop();
      await driver.start();
    }
  });

  it('fails a launch on an HTTP error', async () => {
    const missing = createLegacyCdpDriver(
      { url: `${app.url}missing` },
      { device: { address: browser.endpoint, meta: {} } },
    );
    await driver.stop();
    try {
      await missing.start();
      const error = await missing.launch({ payload: { v: 1 } }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ToetsError);
      expect(error).toMatchObject({ code: 'WEB_LAUNCH_FAILED' });
      expect(String(error)).toMatch(/HTTP 404/);
    } finally {
      await missing.stop();
      await driver.start();
    }
  });

  it('connects to a page WebSocket URL directly', async () => {
    const list = (await (await fetch(`${browser.endpoint}/json/list`)).json()) as Array<{
      type: string;
      webSocketDebuggerUrl: string;
    }>;
    const page = list.find((t) => t.type === 'page');
    if (!page) throw new Error('no page listed');
    const direct = createLegacyCdpDriver({ url: app.url, endpoint: page.webSocketDebuggerUrl });
    await driver.stop();
    try {
      await direct.start();
      await direct.launch({ payload: { v: 1 } });
      const [payload] = await direct.query([{ kind: 'testId', value: 'payload' }]);
      expect(payload?.text).toBe('query');
    } finally {
      await direct.stop();
      await driver.start();
    }
  });

  it('reports a crash and recovers on the next launch', async () => {
    await driver.launch({ payload: { v: 1 } });
    // Chrome 47 has no `Page.crash`; a modern engine is enough to exercise the path.
    await driver
      .escapeHatch()
      .send('Page.crash')
      .catch(() => {});
    const error = await driver.focused().catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'LEGACY_CDP_PAGE_CRASHED' });
    await driver.launch({ payload: { v: 1 } });
    expect((await driver.focused())?.testId).toBe('card-0');
  });
});
