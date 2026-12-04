import { chromium, type Browser, type Page } from '@playwright/test';
import {
  evaluateChain,
  pngSize,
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
  MirrorPausedError,
  mirrorUnavailable,
  mirrorViewport,
  traceRecords,
  traceRecordsNetwork,
} from '../../src/mirror.js';

let refs = 0;
const noop = (): void => {};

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

  it('reads the size of a PNG', () => {
    expect(pngSize(pngHeader(3840, 2160))).toEqual({ width: 3840, height: 2160 });
    // Not a PNG (a JPEG, an error page): no size.
    const notPng = pngHeader(3840, 2160);
    notPng[1] = 0;
    expect(pngSize(notPng)).toBeNull();
  });

  it('sizes the page in tree units, so the screenshot fills it at any scale', () => {
    const tree = home();
    const at = (viewport: UITree['viewport'], png = pngHeader(1920, 1080)) =>
      mirrorViewport({ ...tree, viewport }, png);
    // tvOS 1080p: points are pixels. tvOS 4K: two pixels per point, one uniform scale.
    expect(at({ width: 1920, height: 1080 })).toEqual({ width: 1920, height: 1080 });
    expect(at({ width: 1920, height: 1080 }, pngHeader(3840, 2160))).toEqual({
      width: 1920,
      height: 1080,
    });
    // Android TV with the SDK: dp with the SDK's pixel ratio, even when the window it reports
    // leaves out system bars (not a uniform scale of the screenshot).
    expect(at({ width: 960, height: 540, pixelRatio: 2 })).toEqual({ width: 960, height: 540 });
    expect(at({ width: 960, height: 508, pixelRatio: 2 })).toEqual({ width: 960, height: 540 });
    // Android TV black-box: pixels (`pixelRatio: 1`) and a viewport derived from what is on
    // screen, here a centered dialog, whose extent is by chance a uniform scale of the screen.
    expect(at({ width: 1440, height: 810, pixelRatio: 1 })).toEqual({ width: 1920, height: 1080 });
    // No ratio and no uniform scale: the tree is taken to be in screenshot pixels.
    expect(at({ width: 1500, height: 700 })).toEqual({ width: 1920, height: 1080 });
    // A ratio that is no positive number is ignored, as for element screenshots.
    expect(at({ width: 960, height: 540, pixelRatio: Number.NaN })).toEqual({
      width: 960,
      height: 540,
    });
    expect(at({ width: 960, height: 540, pixelRatio: 0 })).toEqual({ width: 960, height: 540 });
    // An odd ratio still gives a whole-pixel page.
    expect(at({ width: 1280, height: 720, pixelRatio: 1.5 })).toEqual({ width: 1280, height: 720 });
    // No PNG size: the tree's viewport, else the default.
    const notPng = pngHeader(1920, 1080);
    notPng[1] = 0;
    expect(at({ width: 1280.4, height: 720 }, notPng)).toEqual({ width: 1280, height: 720 });
    expect(at({ width: 0, height: 0 }, notPng)).toEqual({ width: 1920, height: 1080 });
    expect(at({ width: Infinity, height: 720 }, notPng)).toEqual({ width: 1920, height: 1080 });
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

/**
 * A MirrorPage over fakes: the frame server's frames, the page's `toetsMirror` calls (through
 * the CDP session), its viewport changes and its snapshots (attribute reads).
 */
function fakePage(evaluate: (n: number) => Promise<unknown> = () => Promise.resolve(true)) {
  const served = new Set<number>();
  const calls: number[] = [];
  const viewports: { width: number; height: number }[] = [];
  let snapshots = 0;
  let painted = 0;
  const server = {
    putFrame: (n: number) => served.add(n),
    dropFrame: (n: number) => served.delete(n),
  };
  const cdp = {
    send: async (method: string, params: Record<string, unknown>) => {
      if (method === 'Emulation.setDeviceMetricsOverride') {
        viewports.push({ width: params.width as number, height: params.height as number });
        return {};
      }
      const n = Number(/toetsMirror\((\d+)\)/.exec(String(params.expression))?.[1]);
      calls.push(n);
      const value = await evaluate(n);
      if (value === true) painted = n;
      return { result: { value } };
    },
  };
  const page = {
    locator: () => ({
      getAttribute: () => {
        snapshots++;
        return Promise.resolve(String(painted));
      },
    }),
    close: () => Promise.resolve(),
  };
  const context = { close: () => Promise.resolve() };
  let frames = 0;
  const host = { viewport: { width: 10, height: 10 }, nextFrame: () => ++frames };
  const debug = { paused: false };
  const mirrorPage = new MirrorPage(
    host as unknown as MirrorHost,
    server as never,
    context as never,
    page as never,
    cdp as never,
    debug,
    { width: 10, height: 10 },
    new MirrorReplay(false, () => {}),
  );
  return { mirrorPage, served, calls, viewports, debug, snapshots: () => snapshots };
}

describe('mirror page updates', () => {
  it('keeps only the newest frame served, and none once closed mid-update', async () => {
    const pending = deferred<unknown>();
    const { mirrorPage, served } = fakePage((n) =>
      n === 2 ? pending.promise : Promise.resolve(true),
    );
    const viewport = { width: 10, height: 10 };
    expect(await mirrorPage.show(pngHeader(10, 10), '', viewport)).toBe(true);
    expect([...served]).toEqual([1]);
    const showing = mirrorPage.show(pngHeader(10, 10), '', viewport);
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
      target: { tree: () => Promise.resolve(smallTree), reads: 0, lastTree: () => null },
      onLog: () => () => {},
    };
    const warnings: string[] = [];
    const { mirrorPage, calls } = fakePage();
    const mirror = new Mirror(
      mirrorPage,
      runtime as never,
      'data-testid',
      (m) => warnings.push(m),
      () => 0,
    );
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

  it('lets a timed-out update neither snapshot nor record what the page shows', async () => {
    // The first paint hangs past its update's timeout, then completes.
    const paint = deferred<unknown>();
    const { mirrorPage, calls, snapshots } = fakePage((n) =>
      n === 1 ? paint.promise : Promise.resolve(true),
    );
    const { runtime, counts, show } = fakeRuntime(smallTree);
    const mirror = new Mirror(mirrorPage, runtime as never, 'data-testid', noop, () => 0);
    expect(await mirror.sync('step', 100)).toBeNull();
    // The next update paints a new screen while the first is still in flight.
    show({ root: node(rect(0, 0, 10, 10), { testId: 'next' }), viewport: smallTree.viewport });
    expect(await mirror.sync('step', 1_000)).not.toBeNull();
    expect(calls).toEqual([1, 2]);
    expect(snapshots()).toBe(1);
    paint.resolve(true);
    await new Promise((r) => setTimeout(r, 20));
    // The stale paint took no snapshot, and left the next update's state alone: an assertion
    // on the same tree reuses the frame the page shows.
    expect(snapshots()).toBe(1);
    const mark = mirror.mark();
    runtime.target.read();
    await mirror.syncAssertion({ mark, failed: false, subject: 'tree' });
    expect(calls).toEqual([1, 2]);
    expect(counts.screenshots).toBe(2);
    expect(snapshots()).toBe(2);
  });
});

/** A runtime whose target counts reads like the core's, over a screen tests can change. */
function fakeRuntime(initial: UITree) {
  let screen = initial;
  const counts = { screenshots: 0, trees: 0 };
  const target = {
    reads: 0,
    latest: null as UITree | null,
    lastTree(): UITree | null {
      return this.latest;
    },
    /** What an assertion does: reads the tree. */
    read(): void {
      this.reads++;
      this.latest = screen;
    },
    tree(): Promise<UITree> {
      counts.trees++;
      this.read();
      return Promise.resolve(screen);
    },
  };
  const driver = {
    screenshot: () => {
      counts.screenshots++;
      return Promise.resolve(pngHeader(10, 10));
    },
  };
  return {
    runtime: { driver, target, onLog: () => () => {} },
    counts,
    show: (tree: UITree) => (screen = tree),
  };
}

describe('mirror page per assertion', () => {
  const other: UITree = {
    root: node(rect(0, 0, 10, 10), { testId: 'y' }),
    viewport: { width: 10, height: 10 },
  };

  it('reuses the tree an assertion read: no device call while the page shows it', async () => {
    const { mirrorPage, calls, snapshots } = fakePage();
    const { runtime, counts, show } = fakeRuntime(smallTree);
    const mirror = new Mirror(mirrorPage, runtime as never, 'data-testid', noop, () => 0);
    await mirror.sync('step');
    expect(counts).toEqual({ screenshots: 1, trees: 1 });

    // Passed, same tree: a snapshot of the page as it is.
    let mark = mirror.mark();
    runtime.target.read();
    await mirror.syncAssertion({ mark, failed: false, subject: 'tree' });
    expect(counts).toEqual({ screenshots: 1, trees: 1 });
    expect(calls).toEqual([1]);
    expect(snapshots()).toBe(2);

    // The screen changed under the assertion: a screenshot for its tree, no second tree.
    show(other);
    mark = mirror.mark();
    runtime.target.read();
    await mirror.syncAssertion({ mark, failed: false, subject: 'tree' });
    expect(counts).toEqual({ screenshots: 2, trees: 1 });
    expect(calls).toEqual([1, 2]);

    // Read no tree (network, media) or checks pixels: a screenshot and a tree.
    await mirror.syncAssertion({ mark: mirror.mark(), failed: false, subject: 'tree' });
    expect(counts).toEqual({ screenshots: 3, trees: 2 });
    mark = mirror.mark();
    runtime.target.read();
    await mirror.syncAssertion({ mark, failed: false, subject: 'pixels' });
    expect(counts).toEqual({ screenshots: 4, trees: 3 });
    expect(calls).toEqual([1, 2, 3, 4]);
  });

  it('counts a failed assertion as the final screen, and refreshes after a failed update', async () => {
    let fail = false;
    const { mirrorPage, calls } = fakePage(() => Promise.resolve(fail ? 'boom' : true));
    const { runtime, counts } = fakeRuntime(smallTree);
    const warnings: string[] = [];
    let errors = 0;
    const mirror = new Mirror(
      mirrorPage,
      runtime as never,
      'data-testid',
      (m) => warnings.push(m),
      () => errors,
    );
    await mirror.sync('step');
    const mark = mirror.mark();
    runtime.target.read();
    await mirror.syncAssertion({ mark, failed: true, subject: 'tree' });
    errors = 1;
    // Same tree: nothing new to paint, and teardown has nothing to add.
    await mirror.syncFailure(1_000);
    expect(calls).toEqual([1]);
    expect(counts.screenshots).toBe(1);

    // An update that fails leaves the page unknown: the next assertion paints, even unchanged.
    fail = true;
    await mirror.sync('step');
    fail = false;
    const again = mirror.mark();
    runtime.target.read();
    await mirror.syncAssertion({ mark: again, failed: false, subject: 'tree' });
    expect(calls).toEqual([1, 2, 3]);
    expect(warnings).toEqual(['trace: the mirror page could not show the screen: boom']);
  });

  it('snapshots the shown screen for a passed assertion about nothing on screen', async () => {
    const { mirrorPage, calls, snapshots } = fakePage();
    const { runtime, counts } = fakeRuntime(smallTree);
    const mirror = new Mirror(mirrorPage, runtime as never, 'data-testid', noop, () => 0);
    // Nothing shown yet: a screenshot and a tree.
    await mirror.syncAssertion({ mark: mirror.mark(), failed: false, subject: 'none' });
    expect(counts).toEqual({ screenshots: 1, trees: 1 });
    // Shown: a snapshot of it, no device call.
    await mirror.syncAssertion({ mark: mirror.mark(), failed: false, subject: 'none' });
    expect(counts).toEqual({ screenshots: 1, trees: 1 });
    expect(snapshots()).toBe(2);
    // Failed: the screen the test failed on.
    await mirror.syncAssertion({ mark: mirror.mark(), failed: true, subject: 'none' });
    expect(counts).toEqual({ screenshots: 2, trees: 2 });
    expect(calls).toEqual([1, 2]);
  });

  it('shows the final screen after a soft failure, unless its error ended the test', async () => {
    const { mirrorPage } = fakePage();
    const { runtime, counts } = fakeRuntime(smallTree);
    let errors = 0;
    const mirror = new Mirror(mirrorPage, runtime as never, 'data-testid', noop, () => errors);
    // A failed assertion whose error is the test's only one: its screen is the final one.
    await mirror.syncAssertion({ mark: mirror.mark(), failed: true, subject: 'pixels' });
    errors = 1;
    await mirror.syncFailure(1_000);
    expect(counts.screenshots).toBe(1);
    // A soft one, and then a failure toets does not see (a plain `expect`, a timeout).
    await mirror.syncAssertion({ mark: mirror.mark(), failed: true, subject: 'pixels' });
    errors = 3;
    await mirror.syncFailure(1_000);
    expect(counts.screenshots).toBe(3);
  });
});

describe('mirror page viewport and debugger', () => {
  it('resizes the page through CDP only when the size changes', async () => {
    const { mirrorPage, viewports } = fakePage();
    const png = pngHeader(10, 10);
    await mirrorPage.show(png, '', { width: 10, height: 10 });
    await mirrorPage.show(png, '', { width: 20, height: 10 });
    await mirrorPage.show(png, '', { width: 20, height: 10 });
    expect(viewports).toEqual([{ width: 20, height: 10 }]);
  });

  it('stops updating a page the debugger paused', async () => {
    const { mirrorPage, calls, debug, snapshots } = fakePage();
    (debug as { paused: boolean }).paused = true;
    expect(await mirrorPage.show(pngHeader(10, 10), '', { width: 10, height: 10 })).toBe(
      "Playwright's debugger paused the mirror page",
    );
    expect(await mirrorPage.snapshot()).toBe("Playwright's debugger paused the mirror page");
    expect(calls).toEqual([]);
    expect(snapshots()).toBe(0);
    expect(mirrorUnavailable(new MirrorPausedError())).toMatch(
      /^trace: no mirror page, Playwright's debugger paused it \(`--debug=cli`\)/,
    );
  });
});

describe('mirror page coordinates in Chromium', () => {
  it('lays the pseudo-DOM over the screenshot at the tree pixel ratio', async () => {
    // The real host, with the browser it launches kept for inspection.
    let launched: Browser | undefined;
    const playwright = {
      chromium: {
        launch: async (options: object) => (launched = await chromium.launch(options)),
      },
    };
    const host = new MirrorHost(playwright as never);
    try {
      const page = await host.open('android-tv', [], new MirrorReplay(false, () => {}));
      // A real 40x20 PNG: the device screenshot at two pixels per tree unit.
      const shooter = await launched?.newPage({ viewport: { width: 40, height: 20 } });
      const png = new Uint8Array((await shooter?.screenshot()) ?? []);
      await shooter?.close();
      const tree: UITree = {
        root: node(rect(0, 0, 20, 10), {}, [node(rect(5, 2, 10, 4), { testId: 'card' })]),
        viewport: { width: 20, height: 10, pixelRatio: 2 },
      };
      const runtime = {
        driver: { screenshot: () => Promise.resolve(png) },
        target: { tree: () => Promise.resolve(tree), reads: 0, lastTree: () => null },
        onLog: () => () => {},
      };
      const mirror = new Mirror(
        page,
        runtime as never,
        'data-testid',
        (m) => {
          throw new Error(m);
        },
        () => 0,
      );
      expect(await mirror.sync('step')).toBe(png);
      const shown = launched?.contexts().at(-1)?.pages()[0];
      const box = (selector: string) => shown?.locator(selector).boundingBox();
      expect(await shown?.evaluate(() => [innerWidth, innerHeight])).toEqual([20, 10]);
      expect(await box('.toets-screen')).toEqual({ x: 0, y: 0, width: 20, height: 10 });
      expect(await box('[data-testid="card"]')).toEqual({ x: 5, y: 2, width: 10, height: 4 });
      expect(host.viewport).toEqual({ width: 20, height: 10 });
      await mirror.close();
    } finally {
      await host.close();
    }
  }, 60_000);
});

describe('mirror browser', () => {
  const replay = () => new MirrorReplay(false, () => {});

  /**
   * A MirrorHost over a fake `playwright` whose launches play out `outcomes`. With `pauseOnGoto`,
   * Playwright's debugger pauses the page's navigation, as `--debug=cli` does.
   */
  function fakeHost(outcomes: (Error | 'ok')[], pauseOnGoto = false) {
    let launches = 0;
    const closed: string[] = [];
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
            newContext: () => {
              let paused = false;
              let onPause = () => {};
              let resumed: () => void = () => {};
              const context = {
                debugger: {
                  on: (_event: string, listener: () => void) => (onPause = listener),
                  pausedDetails: () =>
                    paused ? { title: 'Navigate', location: { file: '' } } : null,
                  resume: () => {
                    paused = false;
                    resumed();
                    return Promise.resolve();
                  },
                },
                newPage: () =>
                  Promise.resolve({
                    goto: () => {
                      if (!pauseOnGoto) return Promise.resolve();
                      paused = true;
                      // Hangs until resumed, like a paused call.
                      const waiting = new Promise<void>((r) => (resumed = r));
                      onPause();
                      return waiting;
                    },
                    exposeFunction: () => Promise.resolve(),
                  }),
                newCDPSession: () => Promise.resolve({}),
                close: () => {
                  closed.push('context');
                  return Promise.resolve();
                },
              };
              return Promise.resolve(context);
            },
            close: () => Promise.resolve(),
          };
          browsers.push({ emit: () => onDisconnected() });
          return Promise.resolve(browser);
        },
      },
    };
    const host = new MirrorHost(playwright as never);
    return { host, browsers, closed, launches: () => launches };
  }

  it('resumes a page the debugger paused while it loaded, and opens none', async () => {
    const { host, closed } = fakeHost([], true);
    try {
      const paused = replay();
      await expect(host.open('tvos', [], paused)).rejects.toBeInstanceOf(MirrorPausedError);
      expect(closed).toEqual(['context']);
      // Its replay is stopped too: the page would poll a closed stream.
      expect(await paused.channel.next()).toBeNull();
    } finally {
      await host.close();
    }
  });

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
