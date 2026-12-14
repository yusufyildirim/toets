/**
 * The ES5 agent script (`@toets/core/web` `AGENT_SCRIPT`), which CDP-driven web drivers install
 * on engines as old as Chrome 47, must answer like `pageAgent` here. The page it runs in has
 * the APIs Chrome 47 lacks removed, so its fallbacks are what answers.
 */
import { AGENT_SCRIPT, agentExpression, pageAgent, type AgentRequest } from '@toets/core/web';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveFixtures, type FixtureServer } from './server.js';

/** Removes what Chrome 47 does not have, before the app's scripts run. */
function removeModernApis(): void {
  const remove = (proto: object | undefined, name: string): void => {
    if (proto) delete (proto as Record<string, unknown>)[name];
  };
  delete (window as unknown as Record<string, unknown>).WeakRef;
  remove(Element.prototype, 'checkVisibility');
  remove(Node.prototype, 'isConnected');
  remove(Node.prototype, 'getRootNode');
  remove(HTMLSlotElement.prototype, 'assignedElements');
  remove(DOMRectReadOnly.prototype, 'x');
  remove(DOMRectReadOnly.prototype, 'y');
}

const config = { testIdAttribute: 'data-testid' };
const REQUESTS: readonly AgentRequest[] = [
  { op: 'tree', config },
  { op: 'focused', config },
  { op: 'query', config, chain: [{ kind: 'testId', value: 'badge-slotted' }] },
  { op: 'query', config, chain: [{ kind: 'text', value: 'inside contents', exact: false }] },
  { op: 'query', config, chain: [{ kind: 'testId', value: 'icon-button' }] },
];

/** Refs carry a random per-document nonce; compare what follows it. */
const withoutNonce = (json: string | null): unknown =>
  JSON.parse((json ?? 'null').replace(/"ref":"[a-z0-9]+\./g, '"ref":"'));

describe('ES5 agent script', () => {
  let server: FixtureServer;
  let browser: Browser;
  let modern: Page;
  let legacy: Page;

  beforeAll(async () => {
    server = await serveFixtures();
    browser = await chromium.launch();
    modern = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    legacy = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await legacy.addInitScript(removeModernApis);
    await Promise.all([modern.goto(server.url), legacy.goto(server.url)]);
    for (const page of [modern, legacy]) await page.focus('[data-testid="play-button"]');
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  it('runs where modern APIs are missing', async () => {
    expect(await legacy.evaluate(() => typeof WeakRef)).toBe('undefined');
    expect(await legacy.evaluate(() => 'isConnected' in document.body)).toBe(false);
  });

  it('answers null until installed, then once per document', async () => {
    const expression = agentExpression({ op: 'focused', config });
    expect(await legacy.evaluate(expression)).toBeNull();
    await legacy.evaluate(AGENT_SCRIPT);
    expect(await legacy.evaluate(expression)).not.toBeNull();
    // The fixture counts loads: reload both pages so they stay alike.
    await Promise.all([legacy.reload(), modern.reload()]);
    for (const page of [modern, legacy]) await page.focus('[data-testid="play-button"]');
    expect(await legacy.evaluate(expression)).toBeNull();
    await legacy.evaluate(AGENT_SCRIPT);
  });

  for (const req of REQUESTS) {
    const name = req.op === 'query' ? JSON.stringify(req.chain) : req.op;
    it(`answers ${name} like pageAgent`, async () => {
      const native = await modern.evaluate(pageAgent, req);
      const fallback = await legacy.evaluate<string | null>(agentExpression(req));
      expect(fallback).not.toBeNull();
      expect(withoutNonce(fallback)).toEqual(withoutNonce(native));
    });
  }
});
