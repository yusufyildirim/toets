/**
 * The mirror page: what gives native runs Playwright's trace viewer and UI mode.
 *
 * Native runs never touch a browser, so Playwright's tracing has nothing to record. While a
 * trace is recorded, toets keeps a hidden headless Chromium page that shows the device: its
 * screenshot, with the UI tree as a transparent pseudo-DOM on top (`mirror-html.ts`). After each
 * action (and a failed assertion) toets updates the page with one `page.evaluate`, so
 * Playwright's own tracing takes the before/after snapshots, the filmstrip and the live view,
 * and Pick locator works on elements toets can select. Public Playwright API only: the trace
 * format stays Playwright's business.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Page,
  PlaywrightWorkerArgs,
  PlaywrightWorkerOptions,
  TestInfo,
} from '@playwright/test';
import { withTimeout, type AppRuntime, type UITree } from '@toets/core';
import { mirrorShell, mirrorTree } from './mirror-html.js';

/** Playwright's `trace` option: a mode, or `{ mode, snapshots, screenshots, ... }`. */
export type TraceOption = PlaywrightWorkerOptions['trace'];
type TraceMode = Exclude<TraceOption, string | undefined>['mode'];
type PlaywrightLibrary = PlaywrightWorkerArgs['playwright'];

/** Longest an update of the mirror page may take; past it the step goes on without one. */
const SYNC_TIMEOUT_MS = 15_000;
/** Longest the headless Chromium may take to start. */
const LAUNCH_TIMEOUT_MS = 30_000;
/** Longest closing a test's mirror page, or the worker's Chromium, may take. */
const CLOSE_TIMEOUT_MS = 3_000;
/** Until the first tree says otherwise: the common TV viewport. */
const DEFAULT_VIEWPORT = { width: 1920, height: 1080 };

/**
 * Every browser context option Playwright Test may fill in from `use` when it is not passed
 * (`storageState`, `proxy`, `offline`, `recordVideo` through `contextOptions`, ...). The mirror
 * context passes each one, so the user's web options never reach it.
 */
const CONTEXT_OPTIONS = [
  'acceptDownloads',
  'baseURL',
  'bypassCSP',
  'clientCertificates',
  'colorScheme',
  'contrast',
  'deviceScaleFactor',
  'extraHTTPHeaders',
  'forcedColors',
  'geolocation',
  'hasTouch',
  'httpCredentials',
  'ignoreHTTPSErrors',
  'isMobile',
  'javaScriptEnabled',
  'locale',
  'logger',
  'offline',
  'permissions',
  'proxy',
  'recordHar',
  'recordVideo',
  'reducedMotion',
  'screen',
  'serviceWorkers',
  'storageState',
  'strictSelectors',
  'timezoneId',
  'userAgent',
  'viewport',
] as const;

/** Compile-time check that every Playwright `TraceMode` is handled. */
function unknownMode(mode: never): false {
  void mode;
  return false;
}

/**
 * Whether Playwright records a trace of this attempt, exactly as it decides (UI mode forces
 * `on`), and the trace would show the mirror page (snapshots or screenshots are on).
 */
export function traceRecords(
  trace: TraceOption | undefined,
  testInfo: Pick<TestInfo, 'retry'>,
): boolean {
  if (!trace) return false;
  if (typeof trace === 'object' && trace.snapshots === false && trace.screenshots === false) {
    return false;
  }
  const raw = typeof trace === 'string' ? trace : trace.mode;
  const mode: TraceMode = raw === 'retry-with-trace' ? 'on-first-retry' : raw;
  switch (mode) {
    case 'off':
      return false;
    case 'on':
    case 'retain-on-failure':
    case 'retain-on-failure-and-retries':
      return true;
    case 'on-first-retry':
      return testInfo.retry === 1;
    case 'on-all-retries':
      return testInfo.retry > 0;
    case 'retain-on-first-failure':
      return testInfo.retry === 0;
    default:
      // A mode a newer Playwright adds fails to compile here; until then it gets no mirror.
      return unknownMode(mode);
  }
}

/**
 * Playwright Inspector (`--debug`, `PWDEBUG=1`) pauses before every browser call, the mirror
 * page's too: native runs have nothing to step through there yet.
 */
export function inspectorActive(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.PWDEBUG;
  return !!value && value !== '0' && value !== 'false' && value !== 'console';
}

/** Width and height from a PNG header, or `null`. */
export function pngSize(png: Uint8Array): { width: number; height: number } | null {
  if (png.length < 24) return null;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** The mirror page's size: the tree's viewport (logical units), else the screenshot's. */
export function mirrorViewport(
  tree: UITree,
  png: Uint8Array,
): { readonly width: number; readonly height: number } {
  const { width, height } = tree.viewport;
  if (width >= 1 && height >= 1) return { width: Math.round(width), height: Math.round(height) };
  return pngSize(png) ?? DEFAULT_VIEWPORT;
}

const firstLine = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '';

/**
 * Serves the mirror page and its frames (screenshot, pseudo-DOM) on 127.0.0.1. The page loads
 * frames over HTTP rather than inline, so a trace stores each screenshot once as a resource
 * instead of inside every snapshot.
 */
class FrameServer {
  private readonly files = new Map<string, { type: string; body: string | Uint8Array }>();

  private constructor(
    private readonly server: Server,
    readonly origin: string,
  ) {}

  static async start(): Promise<FrameServer> {
    const ref: { current?: FrameServer } = {};
    const server = createServer((req, res) => ref.current?.serve(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    server.unref();
    const { port } = server.address() as AddressInfo;
    ref.current = new FrameServer(server, `http://127.0.0.1:${port}`);
    return ref.current;
  }

  put(path: string, type: string, body: string | Uint8Array): void {
    this.files.set(path, { type, body });
  }

  drop(path: string): void {
    this.files.delete(path);
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  private serve(req: IncomingMessage, res: ServerResponse): void {
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url ?? '/', this.origin).pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const file = path.startsWith('/mirror/')
      ? { type: 'text/html; charset=utf-8', body: mirrorShell(`toets mirror: ${path.slice(8)}`) }
      : this.files.get(path);
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-store' });
    res.end(file.body);
  }
}

/**
 * One per worker: a headless Chromium and the frame server, both started when the first test
 * that records a trace needs them, and stopped with the worker.
 */
export class MirrorHost {
  private browser: Promise<Browser> | null = null;
  private server: Promise<FrameServer> | null = null;
  private frames = 0;
  /** The last viewport seen, for the next test's page. */
  viewport: { readonly width: number; readonly height: number } = DEFAULT_VIEWPORT;

  constructor(private readonly playwright: PlaywrightLibrary) {}

  /**
   * Launches Chromium through Playwright Test's own `playwright` (so its tracing and the
   * directories UI mode watches apply), headless whatever `--headed` says, and with none of
   * the user's launch options (`channel`, `args`, `proxy`, ...).
   */
  private launch(): Promise<Browser> {
    this.browser ??= this.playwright.chromium.launch({
      headless: true,
      timeout: LAUNCH_TIMEOUT_MS,
      args: [],
      channel: undefined,
      chromiumSandbox: undefined,
      downloadsPath: undefined,
      env: undefined,
      executablePath: undefined,
      ignoreDefaultArgs: undefined,
      proxy: undefined,
      slowMo: undefined,
    } as unknown as Parameters<PlaywrightLibrary['chromium']['launch']>[0]);
    return this.browser;
  }

  frameServer(): Promise<FrameServer> {
    this.server ??= FrameServer.start();
    return this.server;
  }

  nextFrame(): number {
    return ++this.frames;
  }

  /**
   * A fresh context and page for one test: each test's trace starts clean (a context kept
   * across tests carries its network resources and last screen into the next trace). Every
   * context option is passed explicitly; `extraOptionKeys` are the keys of the user's
   * `contextOptions`, so those are cleared too.
   */
  async open(platform: string, extraOptionKeys: readonly string[]): Promise<MirrorPage> {
    const [browser, server] = await Promise.all([this.launch(), this.frameServer()]);
    const clean: Record<string, undefined> = {};
    for (const key of [...CONTEXT_OPTIONS, ...extraOptionKeys]) clean[key] = undefined;
    const context = await browser.newContext({
      ...clean,
      viewport: this.viewport,
      deviceScaleFactor: 1,
      javaScriptEnabled: true,
      offline: false,
      acceptDownloads: false,
      serviceWorkers: 'block',
    } as BrowserContextOptions);
    try {
      const page = await context.newPage();
      await page.goto(`${server.origin}/mirror/${encodeURIComponent(platform)}`);
      return new MirrorPage(this, server, context, page);
    } catch (e) {
      await withTimeout(context.close(), CLOSE_TIMEOUT_MS, undefined).catch(() => {});
      throw e;
    }
  }

  /** Stops Chromium and the frame server, within a few seconds. */
  async close(): Promise<void> {
    const browser = this.browser;
    const server = this.server;
    this.browser = null;
    this.server = null;
    await Promise.all([
      browser &&
        withTimeout(
          browser.then((b) => b.close()),
          CLOSE_TIMEOUT_MS,
          undefined,
        ).catch(() => {}),
      server?.then((s) => s.close()).catch(() => {}),
    ]);
  }
}

/** A test's mirror page. */
export class MirrorPage {
  private last: number | null = null;
  private closed = false;

  constructor(
    private readonly host: MirrorHost,
    private readonly server: FrameServer,
    private readonly context: BrowserContext,
    private readonly page: Page,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Shows a screen: one `page.evaluate` that resolves once the screenshot and pseudo-DOM are
   * painted, so Playwright's before/after snapshots of that call are the screens before and
   * after. Resolves to why it could not, or `true`.
   */
  async show(png: Uint8Array, tree: UITree, testIdAttribute: string): Promise<true | string> {
    if (this.closed) return 'the mirror page is closed';
    const viewport = mirrorViewport(tree, png);
    const current = this.page.viewportSize();
    if (current?.width !== viewport.width || current.height !== viewport.height) {
      await this.page.setViewportSize(viewport);
    }
    this.host.viewport = viewport;
    const n = this.host.nextFrame();
    this.server.put(`/frames/${n}.png`, 'image/png', png);
    this.server.put(
      `/frames/${n}.html`,
      'text/html; charset=utf-8',
      mirrorTree(tree, testIdAttribute),
    );
    try {
      const result: unknown = await this.page.evaluate(`toetsMirror(${n})`);
      return result === true ? true : String(result);
    } finally {
      // Playwright has the frame by now (the trace keeps it as a resource): only the newest
      // stays served, for a page that loads again.
      if (this.last !== null) {
        this.server.drop(`/frames/${this.last}.png`);
        this.server.drop(`/frames/${this.last}.html`);
      }
      this.last = n;
    }
  }

  /**
   * Closes the page, then its context. The page goes first so Playwright's teardown finds no
   * page to screenshot (`screenshot: 'only-on-failure'`) or to put in `error-context.md`: the
   * failure dump already has the screen, in toets terms.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const closing = (async () => {
      await this.page.close().catch(() => {});
      await this.context.close().catch(() => {});
    })();
    await withTimeout(closing, CLOSE_TIMEOUT_MS, undefined);
    if (this.last !== null) {
      this.server.drop(`/frames/${this.last}.png`);
      this.server.drop(`/frames/${this.last}.html`);
    }
  }
}

/**
 * A test's mirror: keeps its page in step with the device. Updates never fail a test; the first
 * one that fails adds a `warning` annotation.
 */
export class Mirror {
  private queue: Promise<unknown> = Promise.resolve();
  private warned = false;
  /** The last update was for a failed assertion: the test's final screen is already shown. */
  private failureShown = false;

  constructor(
    private readonly page: MirrorPage,
    private readonly runtime: AppRuntime,
    private readonly testIdAttribute: string,
    private readonly warn: (message: string) => void,
  ) {}

  /**
   * Shows the current screen. Resolves to the screenshot it showed (reused for step
   * attachments), or `null`. Updates run one at a time.
   */
  sync(reason: 'step' | 'failure', timeoutMs = SYNC_TIMEOUT_MS): Promise<Uint8Array | null> {
    const run = this.queue.then(() => this.update(reason, timeoutMs));
    this.queue = run.catch(() => {});
    return run;
  }

  /** Shows the final screen of a failed test, unless a failed assertion already did. */
  async syncFailure(timeoutMs: number): Promise<void> {
    if (!this.failureShown) await this.sync('failure', timeoutMs);
  }

  close(): Promise<void> {
    return this.page.close();
  }

  private async update(reason: 'step' | 'failure', timeoutMs: number): Promise<Uint8Array | null> {
    if (this.page.isClosed) return null;
    const work = (async () => {
      const [png, tree] = await Promise.all([
        this.runtime.driver.screenshot(),
        this.runtime.target.tree(),
      ]);
      if (this.page.isClosed) return { png: null, problem: null };
      const shown = await this.page.show(png, tree, this.testIdAttribute);
      return shown === true ? { png, problem: null } : { png: null, problem: shown };
    })();
    let outcome: { png: Uint8Array | null; problem: string | null };
    try {
      outcome = await withTimeout(work, timeoutMs, {
        png: null,
        problem: `it took longer than ${timeoutMs}ms`,
      });
    } catch (e) {
      outcome = { png: null, problem: firstLine(e) };
    }
    if (outcome.problem !== null && !this.page.isClosed && !this.warned) {
      this.warned = true;
      this.warn(`trace: the mirror page could not show the screen: ${outcome.problem}`);
    }
    this.failureShown = reason === 'failure' && outcome.png !== null;
    return outcome.png;
  }
}

const mirrors = new WeakMap<TestInfo, Mirror>();

/** @internal */
export function setMirror(testInfo: TestInfo, mirror: Mirror | undefined): void {
  if (mirror) mirrors.set(testInfo, mirror);
  else mirrors.delete(testInfo);
}

/**
 * Shows the screen of a failed toets assertion on the mirror page, so the trace shows what the
 * assertion saw instead of the screen after the last action. A no-op without a mirror.
 */
export async function syncMirrorOnFailure(testInfo: TestInfo | null): Promise<void> {
  const mirror = testInfo ? mirrors.get(testInfo) : undefined;
  await mirror?.sync('failure');
}

/** Why the mirror page could not open, for the `warning` annotation. */
export function mirrorUnavailable(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/Executable doesn't exist|playwright install/i.test(message)) {
    return "trace: no mirror page, Playwright's Chromium is not installed (run `npx playwright install chromium`); the trace has steps and attachments only";
  }
  return `trace: no mirror page (${firstLine(message)}); the trace has steps and attachments only`;
}
