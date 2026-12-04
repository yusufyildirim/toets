/**
 * The mirror page: what gives native runs Playwright's trace viewer and UI mode.
 *
 * Native runs never touch a browser, so Playwright's tracing has nothing to record. While a
 * trace is recorded, toets keeps a hidden headless Chromium page that shows the device: its
 * screenshot, with the UI tree as a transparent pseudo-DOM on top (`mirror-html.ts`). After each
 * action (and a failed assertion) toets updates the page with one `page.evaluate`, so
 * Playwright's own tracing takes the before/after snapshots, the filmstrip and the live view,
 * and Pick locator works on elements toets can select. The page also replays the app's console
 * and mock server traffic as they happen (`mirror-replay.ts`), for the Console and Network tabs.
 * Public Playwright API only: the trace format stays Playwright's business.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  LaunchOptions,
  Page,
  PlaywrightWorkerArgs,
  PlaywrightWorkerOptions,
  TestInfo,
} from '@playwright/test';
import { withTimeout, type AppRuntime, type UITree } from '@toets/core';
import { FRAME_BINDING, mirrorShell, mirrorTree } from './mirror-html.js';
import { DRAIN_MS, REPLAY_BINDINGS, type MirrorReplay } from './mirror-replay.js';

/** Playwright's `trace` option: a mode, or `{ mode, snapshots, screenshots, ... }`. */
export type TraceOption = PlaywrightWorkerOptions['trace'];
type TraceMode = Exclude<TraceOption, string | undefined>['mode'];
type PlaywrightLibrary = PlaywrightWorkerArgs['playwright'];

/** Longest an update of the mirror page may take, waiting for the one before included. */
const SYNC_TIMEOUT_MS = 15_000;
/** Longest the headless Chromium may take to start, and the mirror page to load. */
const LAUNCH_TIMEOUT_MS = 30_000;
/**
 * Longest closing a finished test's mirror page may take. Closing its context writes the
 * context's trace chunk, which Playwright merges into `trace.zip` once the test's fixtures are
 * torn down: a close cut short leaves that chunk half written and the trace lost, so this only
 * catches a Chromium that stopped answering.
 */
const CLOSE_MAX_MS = 30_000;
/** Longest closing the mirror page of a stopped or timed-out test may take. */
const STOPPED_CLOSE_MS = 5_000;
/** Longest closing the worker's Chromium may take (its contexts are closed by then). */
const BROWSER_CLOSE_MS = 3_000;
/** Until the first tree says otherwise: the common TV viewport. */
const DEFAULT_VIEWPORT = { width: 1920, height: 1080 };

/**
 * The mirror Chromium's launch options: every `LaunchOptions` key, so none of the user's
 * `launchOptions`, `headless` or `channel` (which Playwright Test hands every launch) reaches it.
 * `handleSIGINT` is off as in Playwright Test: Ctrl+C is the runner's. Only `tracesDir` and
 * `artifactsDir` come from Playwright Test, for its tracing and the directories UI mode watches.
 *
 * Replayed requests (`mirror-replay.ts`) go from the mirror page to the app's origins and never
 * leave the browser (a route answers them): web security is off so CORS does not get in their
 * way.
 */
const LAUNCH_OPTIONS = {
  args: ['--disable-web-security'],
  channel: undefined,
  chromiumSandbox: undefined,
  downloadsPath: undefined,
  env: undefined,
  executablePath: undefined,
  firefoxUserPrefs: undefined,
  handleSIGHUP: undefined,
  handleSIGINT: false,
  handleSIGTERM: undefined,
  headless: true,
  ignoreDefaultArgs: undefined,
  logger: undefined,
  proxy: undefined,
  slowMo: undefined,
  timeout: LAUNCH_TIMEOUT_MS,
} satisfies Record<Exclude<keyof LaunchOptions, 'tracesDir' | 'artifactsDir'>, unknown>;

/**
 * The mirror context's options: every `BrowserContextOptions` key, so none of the user's `use`
 * options (`storageState`, `proxy`, `offline`, `recordVideo` through `contextOptions`, ...),
 * which Playwright Test fills into every context that does not pass them, reaches it.
 */
const CONTEXT_OPTIONS = {
  acceptDownloads: false,
  baseURL: undefined,
  bypassCSP: undefined,
  clientCertificates: undefined,
  colorScheme: undefined,
  contrast: undefined,
  deviceScaleFactor: 1,
  extraHTTPHeaders: undefined,
  forcedColors: undefined,
  geolocation: undefined,
  hasTouch: undefined,
  httpCredentials: undefined,
  ignoreHTTPSErrors: undefined,
  isMobile: undefined,
  javaScriptEnabled: true,
  locale: undefined,
  logger: undefined,
  offline: false,
  permissions: undefined,
  proxy: undefined,
  recordHar: undefined,
  recordVideo: undefined,
  reducedMotion: undefined,
  screen: undefined,
  serviceWorkers: 'block',
  storageState: undefined,
  strictSelectors: undefined,
  timezoneId: undefined,
  userAgent: undefined,
  viewport: DEFAULT_VIEWPORT,
} satisfies Record<keyof BrowserContextOptions, unknown>;

/** Compile-time check that every Playwright `TraceMode` is handled. */
function unknownMode(mode: never): false {
  void mode;
  return false;
}

/** Playwright's trace `snapshots` option: on by default, or `{ dom, aria, screen }`. */
function snapshotKinds(trace: TraceOption | undefined): {
  readonly dom: boolean;
  readonly any: boolean;
} {
  const snapshots = typeof trace === 'object' ? trace.snapshots : undefined;
  if (snapshots === undefined) return { dom: true, any: true };
  if (typeof snapshots === 'boolean') return { dom: snapshots, any: snapshots };
  return { dom: !!snapshots.dom, any: !!(snapshots.dom || snapshots.aria || snapshots.screen) };
}

/**
 * Whether the trace records network traffic: Playwright records it only with DOM snapshots on
 * (`snapshots: true`, or `snapshots: { dom: true }`).
 */
export function traceRecordsNetwork(trace: TraceOption | undefined): boolean {
  return snapshotKinds(trace).dom;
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
  if (typeof trace === 'object' && !snapshotKinds(trace).any && trace.screenshots === false) {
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

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Width and height from a PNG header, or `null` when `png` is not a PNG. */
export function pngSize(png: Uint8Array): { width: number; height: number } | null {
  if (png.length < 24 || PNG_SIGNATURE.some((byte, i) => png[i] !== byte)) return null;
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

/** Playwright's Chromium is not installed: no use launching it again in this worker. */
const chromiumMissing = (e: unknown): boolean =>
  /Executable doesn't exist|playwright install/i.test(e instanceof Error ? e.message : String(e));

/**
 * How long closing a test's mirror page may take: {@link CLOSE_MAX_MS} after a test that
 * finished, else {@link STOPPED_CLOSE_MS} or a quarter of the test's timeout when that is
 * shorter, so stopping a run stays fast (its trace may then be left out).
 * @internal
 */
export function mirrorCloseBudget(testInfo: Pick<TestInfo, 'status' | 'timeout'>): number {
  if (testInfo.status !== 'interrupted' && testInfo.status !== 'timedOut') return CLOSE_MAX_MS;
  if (!(testInfo.timeout > 0)) return STOPPED_CLOSE_MS;
  return Math.max(500, Math.min(STOPPED_CLOSE_MS, Math.round(testInfo.timeout / 4)));
}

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

  /** Serves frame `n`: its screenshot over HTTP, its pseudo-DOM through {@link frameHtml}. */
  putFrame(n: number, png: Uint8Array, html: string): void {
    this.put(`/frames/${n}.png`, 'image/png', png);
    this.put(`/frames/${n}.html`, 'text/html; charset=utf-8', html);
  }

  /** The pseudo-DOM of frame `n`, or `null` once it was dropped. */
  frameHtml(n: unknown): string | null {
    const body = this.files.get(`/frames/${String(n)}.html`)?.body;
    return typeof body === 'string' ? body : null;
  }

  dropFrame(n: number): void {
    this.drop(`/frames/${n}.png`);
    this.drop(`/frames/${n}.html`);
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
      ? {
          type: 'text/html; charset=utf-8',
          body: mirrorShell(`toets mirror: ${path.slice(8)}`, REPLAY_BINDINGS),
        }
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
   * the user's launch options (`channel`, `args`, `proxy`, ...). A Chromium that crashes, or
   * fails to start for another reason than not being installed, is launched again by the next
   * test that needs it.
   */
  private launch(): Promise<Browser> {
    if (this.browser) return this.browser;
    // Keys set to `undefined` on purpose (Playwright's types exclude it): each one replaces the
    // user's value. `cdpPort` is a launch option Playwright accepts but does not type.
    const launching = this.playwright.chromium.launch({
      ...LAUNCH_OPTIONS,
      cdpPort: undefined,
    } as unknown as LaunchOptions);
    this.browser = launching;
    launching.then(
      (browser) =>
        browser.on('disconnected', () => {
          if (this.browser === launching) this.browser = null;
        }),
      (e: unknown) => {
        if (this.browser === launching && !chromiumMissing(e)) this.browser = null;
      },
    );
    return launching;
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
   * `contextOptions`, so those are cleared too. `replay` is installed before the page loads.
   */
  async open(
    platform: string,
    extraOptionKeys: readonly string[],
    replay: MirrorReplay,
  ): Promise<MirrorPage> {
    // Chromium first: without it there is nothing to serve frames to.
    const browser = await this.launch();
    const server = await this.frameServer();
    const clean: Record<string, undefined> = {};
    for (const key of extraOptionKeys) clean[key] = undefined;
    const context = await browser.newContext({
      ...clean,
      ...CONTEXT_OPTIONS,
      viewport: this.viewport,
    } as unknown as BrowserContextOptions);
    try {
      const page = await context.newPage();
      await page.exposeFunction(FRAME_BINDING, (n: unknown) => server.frameHtml(n));
      await replay.install(page, server.origin);
      // Its own timeout: Playwright Test gives every context the user's `navigationTimeout`.
      await page.goto(`${server.origin}/mirror/${encodeURIComponent(platform)}`, {
        timeout: LAUNCH_TIMEOUT_MS,
      });
      return new MirrorPage(this, server, context, page, replay);
    } catch (e) {
      await replay.close(0);
      await withTimeout(context.close(), CLOSE_MAX_MS, undefined).catch(() => {});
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
          BROWSER_CLOSE_MS,
          undefined,
        ).catch(() => {}),
      server?.then((s) => s.close()).catch(() => {}),
    ]);
  }
}

/** A test's mirror page. */
export class MirrorPage {
  /** Frames on the frame server: the newest, and any a show still in flight may load. */
  private readonly served = new Set<number>();
  private closed = false;

  constructor(
    private readonly host: MirrorHost,
    private readonly server: FrameServer,
    private readonly context: BrowserContext,
    private readonly page: Page,
    /** The page's console and network replay. */
    readonly replay: MirrorReplay,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Shows a screen: one `page.evaluate` that resolves once the screenshot and pseudo-DOM are
   * painted, so Playwright's before/after snapshots of that call are the screens before and
   * after. Resolves to why it could not, or `true`. `cancelled` is checked before each step: an
   * update that timed out does not paint over the one after it (the page also ignores frames
   * older than the newest it was asked for).
   */
  async show(
    png: Uint8Array,
    tree: UITree,
    testIdAttribute: string,
    cancelled: () => boolean = () => false,
  ): Promise<true | string> {
    if (this.closed) return 'the mirror page is closed';
    if (cancelled()) return 'cancelled';
    const viewport = mirrorViewport(tree, png);
    const current = this.page.viewportSize();
    if (current?.width !== viewport.width || current.height !== viewport.height) {
      await this.page.setViewportSize(viewport);
    }
    if (this.closed) return 'the mirror page is closed';
    if (cancelled()) return 'cancelled';
    this.host.viewport = viewport;
    const n = this.host.nextFrame();
    this.server.putFrame(n, png, mirrorTree(tree, testIdAttribute));
    this.served.add(n);
    try {
      const result: unknown = await this.page.evaluate(`toetsMirror(${n})`);
      return result === true ? true : String(result);
    } finally {
      // Playwright has the frame by now (the trace keeps it as a resource): older ones are
      // dropped, the newest stays served for a page that loads again. A closed page keeps none.
      this.dropFrames((m) => m < n || this.closed);
    }
  }

  /**
   * Closes the page, then its context, within `timeoutMs` (see {@link mirrorCloseBudget}):
   * closing the context writes its trace chunk. The replay goes first (it takes a quarter of the
   * budget at most), so the page shows the console and requests the test ended with. The page
   * goes before its context so Playwright finds no page for the page snapshot in
   * `error-context.md`: the failure dump has the screen, in toets terms.
   */
  async close(timeoutMs: number = CLOSE_MAX_MS): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const closing = (async () => {
      await this.replay.close(Math.min(DRAIN_MS, timeoutMs / 4));
      await this.page.close().catch(() => {});
      await this.context.close().catch(() => {});
    })();
    await withTimeout(closing, timeoutMs, undefined);
    this.dropFrames(() => true);
  }

  private dropFrames(which: (n: number) => boolean): void {
    for (const n of this.served) {
      if (!which(n)) continue;
      this.served.delete(n);
      this.server.dropFrame(n);
    }
  }
}

/** What an update of the mirror page came to. */
interface SyncOutcome {
  /** The screenshot shown, or `null`. */
  readonly png: Uint8Array | null;
  /** Why it could not be shown, or `null`. */
  readonly problem: string | null;
}

const TIMED_OUT = Symbol('timed out');

/**
 * A test's mirror: keeps its page in step with the device. Updates never fail a test; the first
 * one that fails adds a `warning` annotation.
 */
export class Mirror {
  private queue: Promise<unknown> = Promise.resolve();
  private warned = false;
  /** The last update was for a failed assertion: the test's final screen is already shown. */
  private failureShown = false;

  /** Stops the console and network replay. */
  private readonly unsubscribe: () => void;

  /** Starts replaying the app's console and mock server traffic on the page. */
  constructor(
    private readonly page: MirrorPage,
    private readonly runtime: AppRuntime,
    private readonly testIdAttribute: string,
    private readonly warn: (message: string) => void,
  ) {
    const replay = page.replay;
    const stopLogs = runtime.onLog((entry) => replay.log(entry));
    const stopExchanges = replay.network
      ? runtime.onExchange((event) => replay.exchange(event))
      : () => {};
    this.unsubscribe = () => {
      stopLogs();
      stopExchanges();
    };
  }

  /**
   * Shows the current screen. Resolves to the screenshot it showed (reused for step
   * attachments), or `null`. Updates run one at a time; each resolves within `timeoutMs` of the
   * call, waiting for the one before included, and one that times out is cancelled: it shows
   * nothing once it gets its screenshot.
   */
  sync(reason: 'step' | 'failure', timeoutMs = SYNC_TIMEOUT_MS): Promise<Uint8Array | null> {
    const token = { cancelled: false };
    const work = this.queue.then(() => this.update(token));
    const run = withTimeout(work, timeoutMs, TIMED_OUT)
      .catch((e: unknown): SyncOutcome => ({ png: null, problem: firstLine(e) }))
      .then((result) => {
        let outcome: SyncOutcome;
        if (result === TIMED_OUT) {
          token.cancelled = true;
          outcome = { png: null, problem: `it took longer than ${timeoutMs}ms` };
        } else {
          outcome = result;
        }
        if (outcome.problem !== null && !this.page.isClosed && !this.warned) {
          this.warned = true;
          this.warn(`trace: the mirror page could not show the screen: ${outcome.problem}`);
        }
        this.failureShown = reason === 'failure' && outcome.png !== null;
        return outcome.png;
      });
    // Never rejects; the next update waits for this one at most `timeoutMs`.
    this.queue = run;
    return run;
  }

  /** Shows the final screen of a failed test, unless a failed assertion already did. */
  async syncFailure(timeoutMs: number): Promise<void> {
    if (!this.failureShown) await this.sync('failure', timeoutMs);
  }

  /** Stops the replay and closes the page within `timeoutMs` (see {@link mirrorCloseBudget}). */
  close(timeoutMs?: number): Promise<void> {
    this.unsubscribe();
    return this.page.close(timeoutMs);
  }

  private async update(token: { readonly cancelled: boolean }): Promise<SyncOutcome> {
    const skipped = { png: null, problem: null };
    if (this.page.isClosed || token.cancelled) return skipped;
    const [png, tree] = await Promise.all([
      this.runtime.driver.screenshot(),
      this.runtime.target.tree(),
    ]);
    if (this.page.isClosed || token.cancelled) return skipped;
    const shown = await this.page.show(png, tree, this.testIdAttribute, () => token.cancelled);
    return shown === true ? { png, problem: null } : { png: null, problem: shown };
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
  if (chromiumMissing(error)) {
    return "trace: no mirror page, Playwright's Chromium is not installed (run `npx playwright install chromium`); the trace has steps and attachments only";
  }
  return `trace: no mirror page (${firstLine(message)}); the trace has steps and attachments only`;
}
