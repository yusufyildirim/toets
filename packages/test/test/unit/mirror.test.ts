import { chromium, type Browser, type Page } from '@playwright/test';
import {
  evaluateChain,
  type ElementRef,
  type Rect,
  type SelectorChain,
  type UINode,
  type UITree,
} from '@toets/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mirrorShell, mirrorTree, ownText } from '../../src/mirror-html.js';
import {
  inspectorActive,
  mirrorUnavailable,
  mirrorViewport,
  pngSize,
  traceRecords,
} from '../../src/mirror.js';

let refs = 0;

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
    expect(mirrorShell('<x>')).toContain('<title>&lt;x&gt;</title>');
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
  });

  it('stays out of Playwright Inspector', () => {
    expect(inspectorActive({ PWDEBUG: '1' })).toBe(true);
    expect(inspectorActive({})).toBe(false);
    expect(inspectorActive({ PWDEBUG: '0' })).toBe(false);
    expect(inspectorActive({ PWDEBUG: 'console' })).toBe(false);
  });

  it('sizes the page in tree units, falling back to the screenshot', () => {
    const png = new Uint8Array(24);
    const view = new DataView(png.buffer);
    view.setUint32(16, 3840);
    view.setUint32(20, 2160);
    expect(pngSize(png)).toEqual({ width: 3840, height: 2160 });
    const tree = home();
    expect(mirrorViewport(tree, png)).toEqual({ width: 1920, height: 1080 });
    expect(mirrorViewport({ ...tree, viewport: { width: 0, height: 0 } }, png)).toEqual({
      width: 3840,
      height: 2160,
    });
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
    await page.setContent(mirrorShell('test'));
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
