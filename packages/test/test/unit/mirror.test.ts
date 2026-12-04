import { chromium, type Browser, type Page } from '@playwright/test';
import {
  evaluateChain,
  type ElementRef,
  type Rect,
  type SelectorChain,
  type UINode,
  type UITree,
} from '@toets/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FRAME_BINDING, mirrorShell, mirrorTree, ownText } from '../../src/mirror-html.js';
import { MirrorReplay, REPLAY_BINDINGS } from '../../src/mirror-replay.js';
import {
  inspectorActive,
  Mirror,
  mirrorCloseBudget,
  MirrorHost,
  MirrorPage,
  mirrorUnavailable,
  mirrorViewport,
  pngSize,
  traceRecords,
  traceRecordsNetwork,
} from '../../src/mirror.js';

let refs = 0;

/** The first 24 bytes of a PNG of the given size. */
function pngHeader(width: number, height: number): Uint8Array {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return png;
}

/** A UI tree node: visible, enabled, text as drivers report it (own text plus children's). */
function node(
  bounds: Rect,
  opts: Partial<Omit<UINode, 'bounds' | 'children' | 'ref'>> = {},
  children: UINode[] = [],
): UINode {
  return {
    ref: `n${++refs}` as ElementRef,
    testId: null,
    text: null,
    label: null,
    bounds,
    visible: true,
    inViewport: true,
    focusable: false,
    focused: false,
    focusWithin: false,
    enabled: true,
    selected: false,
    busy: false,
    editable: false,
    value: null,
    secure: false,
    ...opts,
    children,
  };
}

const rect = (x: number, y: number, width: number, height: number): Rect => ({
  x,
  y,
  width,
  height,
});

function card(id: string, x: number, title: string, meta: string, focused = false): UINode {
  return node(
    rect(x, 600, 400, 225),
    { testId: id, text: `${title} ${meta}`, focusable: true, focused },
    [
      node(rect(x + 24, 731, 352, 39), { text: title }),
      node(rect(x + 24, 774, 352, 27), { text: meta }),
    ],
  );
}

/** A home screen: a hero repeating the focused card's title, a rail of cards, a menu. */
function home(): UITree {
  const rail = node(rect(300, 560, 1620, 318), { testId: 'rail_trending' }, [
    node(rect(364, 560, 1556, 41), { testId: 'rail_title', text: 'Trending now' }),
    card('card_1', 352, 'Northern Lights', '2025 · Drama'),
    card('card_2', 796, 'Paper Planes', '2025 · Comedy', true),
  ]);
  const hero = node(
    rect(300, 0, 1620, 300),
    { testId: 'hero', text: 'Paper Planes 2025 · Comedy' },
    [
      node(rect(364, 120, 1492, 96), { testId: 'hero_title', text: 'Paper Planes' }),
      node(rect(364, 224, 1492, 36), { testId: 'hero_meta', text: '2025 · Comedy' }),
    ],
  );
  const menu = node(rect(0, 0, 300, 1080), { testId: 'menu', text: 'Home Settings' }, [
    node(rect(28, 222, 244, 72), { testId: 'menu_home', text: 'Home', selected: true }, [
      node(rect(54, 240, 198, 36), { text: 'Home' }),
    ]),
    node(rect(28, 306, 244, 72), { testId: 'menu_settings', text: 'Settings', enabled: false }, [
      node(rect(54, 324, 198, 36), { text: 'Settings' }),
    ]),
  ]);
  // Off screen: not visible, so it adds no text.
  const hidden = node(rect(0, 2000, 100, 40), {
    testId: 'toast',
    visible: false,
    inViewport: false,
  });
  const root = node(
    rect(0, 0, 1920, 1080),
    { text: 'Home Settings Paper Planes 2025 · Comedy Trending now Northern Lights' },
    [menu, hero, rail, hidden],
  );
  return { root, viewport: { width: 1920, height: 1080 } };
}

describe('mirror page HTML', () => {
  it('gives a node the text its children do not have', () => {
    const r = rect(0, 0, 10, 10);
    expect(ownText(node(r, { text: 'Home' }))).toBe('Home');
    expect(ownText(node(r, { text: 'Home' }, [node(r, { text: 'Home' })]))).toBeNull();
    expect(
      ownText(node(r, { text: 'Rail Card A Card B' }, [node(r, { text: 'Card A Card B' })])),
    ).toBe('Rail');
    // An accessible element whose label speaks for its subtree: the children keep the text.
    expect(
      ownText(node(r, { text: 'Paper Planes, 2025' }, [node(r, { text: 'Paper Planes' })])),
    ).toBeNull();
    // Invisible children add no text to their parent, so the parent keeps it all.
    expect(ownText(node(r, { text: 'Home' }, [node(r, { text: 'Hidden', visible: false })]))).toBe(
      'Home',
    );
    expect(ownText(node(r, { text: 'Gone', visible: false }))).toBeNull();
  });

  it('renders test IDs in the test ID attribute and state in data-toets-*, nested', () => {
    const html = mirrorTree(home(), 'data-qa');
    expect(html).toContain('<toets-node data-qa="card_2" data-toets-focused data-toets-focusable');
    expect(html).toContain('data-qa="menu_home" data-toets-selected');
    expect(html).toContain('data-qa="menu_settings" data-toets-disabled');
    expect(html).toContain('data-qa="toast" data-toets-hidden');
    // Children are placed relative to their parent.
    expect(html).toContain('style="left:24px;top:131px;width:352px;height:39px">Paper Planes<');
    expect(html).not.toMatch(/\brole=|aria-|\btitle=|\balt=|\bid=/);
  });

  it('escapes text and attributes', () => {
    const tree: UITree = {
      root: node(rect(0, 0, 10, 10), { testId: 'a"b', text: '<b>&</b>' }),
      viewport: { width: 10, height: 10 },
    };
    expect(mirrorTree(tree, 'data-testid')).toContain(
      'data-testid="a&quot;b" style="left:0px;top:0px;width:10px;height:10px">&lt;b&gt;&amp;&lt;/b&gt;<',
    );
    expect(mirrorShell('<x>', REPLAY_BINDINGS)).toContain('<title>&lt;x&gt;</title>');
  });
});

describe('mirror page gating', () => {
  it("records exactly when Playwright's trace option does", () => {
    const first = { retry: 0 };
    const retry = { retry: 1 };
    expect(traceRecords(undefined, first)).toBe(false);
    expect(traceRecords('off', first)).toBe(false);
    expect(traceRecords('on', first)).toBe(true);
    expect(traceRecords('retain-on-failure', first)).toBe(true);
    expect(traceRecords('on-first-retry', first)).toBe(false);
    expect(traceRecords('on-first-retry', retry)).toBe(true);
    expect(traceRecords('retry-with-trace', retry)).toBe(true);
    expect(traceRecords('on-all-retries', { retry: 2 })).toBe(true);
    expect(traceRecords('retain-on-first-failure', retry)).toBe(false);
    // UI mode's forced trace.
    expect(traceRecords({ mode: 'on', sources: false }, first)).toBe(true);
    // Nothing visual recorded: no page to show it on.
    expect(traceRecords({ mode: 'on', snapshots: false, screenshots: false }, first)).toBe(false);
    expect(traceRecords({ mode: 'on', snapshots: {}, screenshots: false }, first)).toBe(false);
    expect(traceRecords({ mode: 'on', snapshots: { aria: true }, screenshots: false }, first)).toBe(
      true,
    );
  });

  it('replays network only when Playwright records it: with DOM snapshots', () => {
    expect(traceRecordsNetwork('on')).toBe(true);
    expect(traceRecordsNetwork({ mode: 'on' })).toBe(true);
    expect(traceRecordsNetwork({ mode: 'on', snapshots: true })).toBe(true);
    expect(traceRecordsNetwork({ mode: 'on', snapshots: false })).toBe(false);
    expect(traceRecordsNetwork({ mode: 'on', snapshots: { dom: true } })).toBe(true);
    expect(traceRecordsNetwork({ mode: 'on', snapshots: { aria: true, screen: true } })).toBe(
      false,
    );
  });

  it('stays out of Playwright Inspector', () => {
    expect(inspectorActive({ PWDEBUG: '1' })).toBe(true);
    expect(inspectorActive({})).toBe(false);
    expect(inspectorActive({ PWDEBUG: '0' })).toBe(false);
    expect(inspectorActive({ PWDEBUG: 'console' })).toBe(false);
  });

  it('sizes the page in tree units, falling back to the screenshot', () => {
    const png = pngHeader(3840, 2160);
    expect(pngSize(png)).toEqual({ width: 3840, height: 2160 });
    // Not a PNG (a JPEG, an error page): no size.
    const notPng = png.slice();
    notPng[1] = 0;
    expect(pngSize(notPng)).toBeNull();
    const tree = home();
    expect(mirrorViewport(tree, png)).toEqual({ width: 1920, height: 1080 });
    expect(mirrorViewport({ ...tree, viewport: { width: 0, height: 0 } }, png)).toEqual({
      width: 3840,
      height: 2160,
    });
  });

  it('bounds closing the page only for a stopped or timed-out test', () => {
    expect(mirrorCloseBudget({ status: 'passed', timeout: 30_000 })).toBe(30_000);
    expect(mirrorCloseBudget({ status: 'failed', timeout: 1_000 })).toBe(30_000);
    expect(mirrorCloseBudget({ status: 'interrupted', timeout: 0 })).toBe(5_000);
    expect(mirrorCloseBudget({ status: 'timedOut', timeout: 8_000 })).toBe(2_000);
    expect(mirrorCloseBudget({ status: 'timedOut', timeout: 1_000 })).toBe(500);
  });

  it('explains a missing Chromium', () => {
    expect(
      mirrorUnavailable(new Error("browserType.launch: Executable doesn't exist at /x")),
    ).toMatch(/Chromium is not installed \(run `npx playwright install chromium`\)/);
    expect(mirrorUnavailable(new Error('boom\nstack'))).toBe(
      'trace: no mirror page (boom); the trace has steps and attachments only',
    );
  });
});

/**
 * The pseudo-DOM in a real Chromium: Playwright's `getByTestId` / `getByText` (what Pick locator
 * generates) must find the elements toets's selectors find, at the same place on screen.
 */
describe('mirror page in Chromium', () => {
  let browser: Browser;
  let page: Page;
  const tree = home();

  beforeAll(async () => {
    browser = await chromium.launch();
    page = await browser.newPage({ viewport: tree.viewport });
    await page.setContent(mirrorShell('test', REPLAY_BINDINGS));
    await page.evaluate(
      (html) => {
        const layer = document.querySelector('.toets-tree');
        if (layer) layer.innerHTML = html;
      },
      mirrorTree(tree, 'data-testid'),
    );
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  const cases: { chain: SelectorChain; locate: (p: Page) => ReturnType<Page['locator']> }[] = [
    { chain: [{ kind: 'testId', value: 'card_2' }], locate: (p) => p.getByTestId('card_2') },
    {
      chain: [{ kind: 'text', value: 'Paper Planes' }],
      locate: (p) => p.getByText('Paper Planes'),
    },
    { chain: [{ kind: 'text', value: 'paper' }], locate: (p) => p.getByText('paper') },
    {
      chain: [{ kind: 'text', value: '2025 · Comedy', exact: true }],
      locate: (p) => p.getByText('2025 · Comedy', { exact: true }),
    },
    // Text across children: the DOM joins them with spaces, as the tree does.
    {
      chain: [{ kind: 'text', value: 'Paper Planes 2025 · Comedy', exact: true }],
      locate: (p) => p.getByText('Paper Planes 2025 · Comedy', { exact: true }),
    },
    {
      chain: [{ kind: 'text', value: 'Planes 2025' }],
      locate: (p) => p.getByText('Planes 2025'),
    },
    {
      chain: [{ kind: 'text', value: 'Home Settings', exact: true }],
      locate: (p) => p.getByText('Home Settings', { exact: true }),
    },
    { chain: [{ kind: 'text', value: /^Home$/ }], locate: (p) => p.getByText(/^Home$/) },
    {
      chain: [
        { kind: 'testId', value: 'card_2' },
        { kind: 'text', value: 'Paper Planes' },
      ],
      locate: (p) => p.getByTestId('card_2').getByText('Paper Planes'),
    },
    {
      chain: [
        { kind: 'testId', value: 'rail_trending' },
        { kind: 'text', value: 'Drama' },
      ],
      locate: (p) => p.getByTestId('rail_trending').getByText('Drama'),
    },
    { chain: [{ kind: 'testId', value: 'toast' }], locate: (p) => p.getByTestId('toast') },
  ];

  for (const { chain, locate } of cases) {
    it(`finds what toets finds: ${JSON.stringify(chain, (_k, v: unknown) => (v instanceof RegExp ? String(v) : v))}`, async () => {
      const expected = evaluateChain(tree, chain);
      const locator = locate(page);
      expect(await locator.count()).toBe(expected.length);
      for (const [i, el] of expected.entries()) {
        expect(await locator.nth(i).isVisible()).toBe(el.visible);
        if (el.visible) expect(await locator.nth(i).boundingBox()).toEqual(el.bounds);
      }
    });
  }

  it('lets the pointer reach elements, not the screenshot', async () => {
    const hit = await page.evaluate(() => {
      const el = document.elementFromPoint(820 + 10, 731 + 10);
      return el?.closest('[data-testid]')?.getAttribute('data-testid');
    });
    expect(hit).toBe('card_2');
  });
});

describe('mirror page text in Chromium', () => {
  it("joins a node's own text and its children's with spaces, as the tree does", async () => {
    const tree: UITree = {
      root: node(rect(0, 0, 400, 100), { testId: 'row', text: 'Continue Card A Card B' }, [
        node(rect(0, 50, 200, 50), { testId: 'a', text: 'Card A' }),
        node(rect(200, 50, 200, 50), { testId: 'b', text: 'Card B' }),
      ]),
      viewport: { width: 400, height: 100 },
    };
    expect(ownText(tree.root)).toBe('Continue');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: tree.viewport });
      await page.setContent(mirrorShell('test', REPLAY_BINDINGS));
      await page.evaluate(
        (html) => {
          const layer = document.querySelector('.toets-tree');
          if (layer) layer.innerHTML = html;
        },
        mirrorTree(tree, 'data-testid'),
      );
      for (const value of ['Continue Card A', 'Card A Card B', 'Continue Card A Card B']) {
        const expected = evaluateChain(tree, [{ kind: 'text', value }]);
        expect(await page.getByText(value).count(), value).toBe(expected.length);
        expect(expected.length, value).toBeGreaterThan(0);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('never paints a frame older than the newest one asked for', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 10, height: 10 } });
      // Frame 1 loads slowly; frame 2 is asked for while it loads.
      let release: () => void = () => {};
      const slow = new Promise<void>((r) => (release = r));
      const loading = deferred<void>();
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64',
      );
      await page.exposeFunction(FRAME_BINDING, async (n: number) => {
        if (n === 1) {
          loading.resolve();
          await slow;
        }
        return `<i>frame ${n}</i>`;
      });
      await page.route('http://mirror.test/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/mirror/x')
          return route.fulfill({
            contentType: 'text/html',
            body: mirrorShell('x', REPLAY_BINDINGS),
          });
        if (!/^\/frames\/\d+\.png$/.test(path)) return route.fulfill({ status: 404 });
        return route.fulfill({ contentType: 'image/png', body: png });
      });
      await page.goto('http://mirror.test/mirror/x');
      const first = page.evaluate('toetsMirror(1)');
      await loading.promise;
      expect(await page.evaluate('toetsMirror(2)')).toBe(true);
      release();
      expect(await first).toBe('a newer frame is shown');
      expect(await page.evaluate('toetsMirror(1)')).toBe('a newer frame is shown');
      expect(await page.locator('.toets-tree').innerHTML()).toBe('<i>frame 2</i>');
    } finally {
      await browser.close();
    }
  }, 60_000);
});

/** A promise and the functions that settle it. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const smallTree: UITree = {
  root: node(rect(0, 0, 10, 10), { testId: 'x' }),
  viewport: { width: 10, height: 10 },
};

/** A MirrorPage over fakes: the frame server's frames and the page's `toetsMirror` calls. */
function fakePage(evaluate: (n: number) => Promise<unknown> = () => Promise.resolve(true)) {
  const served = new Set<number>();
  const calls: number[] = [];
  const server = {
    putFrame: (n: number) => served.add(n),
    dropFrame: (n: number) => served.delete(n),
  };
  const page = {
    viewportSize: () => ({ width: 10, height: 10 }),
    setViewportSize: () => Promise.resolve(),
    evaluate: (expression: string) => {
      const n = Number(/toetsMirror\((\d+)\)/.exec(expression)?.[1]);
      calls.push(n);
      return evaluate(n);
    },
    close: () => Promise.resolve(),
  };
  const context = { close: () => Promise.resolve() };
  let frames = 0;
  const host = { viewport: { width: 10, height: 10 }, nextFrame: () => ++frames };
  const mirrorPage = new MirrorPage(
    host as unknown as MirrorHost,
    server as never,
    context as never,
    page as never,
    new MirrorReplay(false, () => {}),
  );
  return { mirrorPage, served, calls };
}

describe('mirror page updates', () => {
  it('keeps only the newest frame served, and none once closed mid-update', async () => {
    const pending = deferred<unknown>();
    const { mirrorPage, served } = fakePage((n) =>
      n === 2 ? pending.promise : Promise.resolve(true),
    );
    expect(await mirrorPage.show(pngHeader(10, 10), smallTree, 'data-testid')).toBe(true);
    expect([...served]).toEqual([1]);
    const showing = mirrorPage.show(pngHeader(10, 10), smallTree, 'data-testid');
    await vi.waitFor(() => expect([...served]).toEqual([1, 2]));
    await mirrorPage.close();
    pending.resolve(true);
    await showing;
    expect([...served]).toEqual([]);
  });

  it('bounds an update by its timeout, waiting for the one before included', async () => {
    const screenshot = deferred<Uint8Array>();
    const shots = [screenshot.promise, Promise.resolve(pngHeader(10, 10))];
    const runtime = {
      driver: { screenshot: () => shots.shift() ?? Promise.resolve(pngHeader(10, 10)) },
      target: { tree: () => Promise.resolve(smallTree) },
      onLog: () => () => {},
    };
    const warnings: string[] = [];
    const { mirrorPage, calls } = fakePage();
    const mirror = new Mirror(mirrorPage, runtime as never, 'data-testid', (m) => warnings.push(m));
    // Timers on the test's clock: a busy machine can not stretch the budgets.
    vi.useFakeTimers();
    try {
      // A step update whose screenshot hangs past its timeout.
      const stuck = mirror.sync('step', 200);
      // The failure update queued behind it resolves within its own budget all the same.
      let failureDone = false;
      const failure = mirror.syncFailure(100).then(() => (failureDone = true));
      await vi.advanceTimersByTimeAsync(99);
      expect(failureDone).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(failureDone).toBe(true);
      await failure;
      await vi.advanceTimersByTimeAsync(100);
      expect(await stuck).toBeNull();
      expect(warnings).toEqual([
        'trace: the mirror page could not show the screen: it took longer than 100ms',
      ]);
      // The timed-out update shows nothing once its screenshot arrives; the next one does.
      screenshot.resolve(pngHeader(10, 10));
      expect(await mirror.sync('step', 1_000)).not.toBeNull();
      await vi.advanceTimersByTimeAsync(20);
      expect(calls).toEqual([1]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mirror browser', () => {
  const replay = () => new MirrorReplay(false, () => {});

  /** A MirrorHost over a fake `playwright` whose launches play out `outcomes`. */
  function fakeHost(outcomes: (Error | 'ok')[]) {
    let launches = 0;
    const browsers: { emit: () => void }[] = [];
    const playwright = {
      chromium: {
        launch: () => {
          launches++;
          const outcome = outcomes.shift() ?? 'ok';
          if (outcome instanceof Error) return Promise.reject(outcome);
          let onDisconnected = () => {};
          const browser = {
            on: (_event: string, listener: () => void) => (onDisconnected = listener),
            newContext: () =>
              Promise.resolve({
                newPage: () =>
                  Promise.resolve({
                    goto: () => Promise.resolve(),
                    exposeFunction: () => Promise.resolve(),
                  }),
                close: () => Promise.resolve(),
              }),
            close: () => Promise.resolve(),
          };
          browsers.push({ emit: () => onDisconnected() });
          return Promise.resolve(browser);
        },
      },
    };
    const host = new MirrorHost(playwright as never);
    return { host, browsers, launches: () => launches };
  }

  it('launches again after a crash or a failed start, not after a missing Chromium', async () => {
    const { host, browsers, launches } = fakeHost([new Error('Timeout 30000ms exceeded')]);
    try {
      await expect(host.open('tvos', [], replay())).rejects.toThrow(/Timeout/);
      await host.open('tvos', [], replay());
      await host.open('tvos', [], replay());
      expect(launches()).toBe(2);
      browsers[0]?.emit();
      await host.open('tvos', [], replay());
      expect(launches()).toBe(3);
    } finally {
      await host.close();
    }

    const missing = fakeHost([new Error("browserType.launch: Executable doesn't exist at /x")]);
    try {
      await expect(missing.host.open('tvos', [], replay())).rejects.toThrow(/Executable/);
      await expect(missing.host.open('tvos', [], replay())).rejects.toThrow(/Executable/);
      expect(missing.launches()).toBe(1);
    } finally {
      await missing.host.close();
    }
  });
});
