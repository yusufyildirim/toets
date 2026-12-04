/**
 * The mirror page: what gives native runs Playwright's trace viewer and UI mode.
 *
 * Native runs never touch a browser, so Playwright's tracing has nothing to record. While a
 * trace is recorded, toets keeps a hidden headless Chromium page that shows the device: its
 * screenshot, with the UI tree as a transparent pseudo-DOM on top (`mirror-html.ts`). After each
 * action and assertion toets updates the page, so Playwright's own tracing takes the
 * before/after snapshots, the filmstrip and the live view, and Pick locator works on elements
 * toets can select. The page also replays the app's console and mock server traffic as they
 * happen (`mirror-replay.ts`), for the Console and Network tabs. Public Playwright API only: the
 * trace format stays Playwright's business.
 *
 * An update paints through a CDP session and then reads one attribute: Playwright files both
 * calls under API call groups (`configuration`, `getter`) that its trace viewer and UI mode hide
 * by default and reporters never see, while the read still takes the before/after snapshots
 * that the action or assertion around it shows. The replay goes through bindings and a route,
 * which add no steps either.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  CDPSession,
  LaunchOptions,
  Page,
  PlaywrightWorkerArgs,
  PlaywrightWorkerOptions,
  TestInfo,
} from '@playwright/test';
import { pngSize, screenshotScale, withTimeout, type AppRuntime, type UITree } from '@toets/core';
import { FRAME_ATTRIBUTE, FRAME_BINDING, mirrorShell, mirrorTree } from './mirror-html.js';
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

/** Page size in tree units. */
type Viewport = { readonly width: number; readonly height: number };

/**
 * The mirror page's size. One CSS pixel is one tree unit, so the pseudo-DOM takes the tree's
 * bounds as they are and the screenshot fills the page: the page is the screenshot's size over
 * the screenshot pixels per tree unit (`screenshotScale` from `@toets/core`, the scale element
 * screenshots and masks use too). Without a PNG, the tree's viewport.
 */
export function mirrorViewport(tree: UITree, png: Uint8Array): Viewport {
  const { width, height } = tree.viewport;
  const scale = screenshotScale(png, tree.viewport);
  const size = scale === null ? null : pngSize(png);
  if (scale === null || !size) {
    if (Number.isFinite(width) && Number.isFinite(height) && width >= 1 && height >= 1) {
      return { width: Math.round(width), height: Math.round(height) };
    }
    return DEFAULT_VIEWPORT;
  }
  return {
    width: Math.max(1, Math.round(size.width / scale)),
    height: Math.max(1, Math.round(size.height / scale)),
  };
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
 * screenshots over HTTP rather than inline, so a trace stores each one once as a resource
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
   * Rejects with {@link MirrorPausedError} when Playwright's debugger paused the page while it
   * loaded (`--debug=cli`).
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
    const viewport = this.viewport;
    const context = await browser.newContext({
      ...clean,
      ...CONTEXT_OPTIONS,
      viewport,
    } as unknown as BrowserContextOptions);
    try {
      const paused = resumeWhenPaused(context);
      const page = await context.newPage();
      await page.exposeFunction(FRAME_BINDING, (n: unknown) => server.frameHtml(n));
      await replay.install(page, server.origin);
      const cdp = await context.newCDPSession(page);
      // Its own timeout: Playwright Test gives every context the user's `navigationTimeout`.
      await page.goto(`${server.origin}/mirror/${encodeURIComponent(platform)}`, {
        timeout: LAUNCH_TIMEOUT_MS,
      });
      if (paused.paused) throw new MirrorPausedError();
      return new MirrorPage(this, server, context, page, cdp, paused, viewport, replay);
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

/** Playwright's debugger paused the mirror page. */
export class MirrorPausedError extends Error {
  constructor() {
    super("Playwright's debugger paused the mirror page");
    this.name = 'MirrorPausedError';
  }
}

/**
 * Resumes the mirror context whenever Playwright's debugger pauses it, and remembers that it
 * did. `--debug=cli` pauses the first context a test creates, and an attached `playwright-cli`
 * can pause any; nothing would resume the mirror page (the test drives a device, not this
 * page), so its next call would hang until it timed out. A paused page is not updated again.
 */
function resumeWhenPaused(context: BrowserContext): { readonly paused: boolean } {
  const state = { paused: false };
  const resume = (): void => {
    if (!context.debugger.pausedDetails()) return;
    state.paused = true;
    context.debugger.resume().catch(() => {});
  };
  context.debugger.on('pausedstatechanged', resume);
  return state;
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
    private readonly cdp: CDPSession,
    private readonly debug: { readonly paused: boolean },
    /** The page's size now. */
    private viewport: Viewport,
    /** The page's console and network replay. */
    readonly replay: MirrorReplay,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  /** Why the page can not be updated, or `null`. */
  private blocked(): string | null {
    if (this.closed) return 'the mirror page is closed';
    if (this.debug.paused) return "Playwright's debugger paused the mirror page";
    return null;
  }

  /**
   * Shows a screen, then takes a {@link snapshot} of it. Painting goes through the CDP session
   * and resolves once the screenshot and pseudo-DOM are painted, so the snapshot's before and
   * after are the new screen and the action or assertion around it shows the screens before and
   * after. Resolves to why it could not, or `true`. `cancelled` is checked before each step: an
   * update that timed out does not paint over the one after it (the page also ignores frames
   * older than the newest it was asked for).
   */
  async show(
    png: Uint8Array,
    html: string,
    viewport: Viewport,
    cancelled: () => boolean = () => false,
  ): Promise<true | string> {
    const why = (): string | null => this.blocked() ?? (cancelled() ? 'cancelled' : null);
    let stop = why();
    if (stop) return stop;
    if (this.viewport.width !== viewport.width || this.viewport.height !== viewport.height) {
      // Not `page.setViewportSize`: that is a step in the trace and the report.
      await this.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      this.viewport = viewport;
      this.host.viewport = viewport;
      stop = why();
      if (stop) return stop;
    }
    const n = this.host.nextFrame();
    this.server.putFrame(n, png, html);
    this.served.add(n);
    try {
      const { result, exceptionDetails } = await this.cdp.send('Runtime.evaluate', {
        expression: `toetsMirror(${n})`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (exceptionDetails)
        return firstLine(exceptionDetails.exception?.description ?? exceptionDetails.text);
      if (result.value !== true) return String(result.value);
      // A cancelled update leaves the snapshot to the update after it.
      stop = why();
      if (stop) return stop;
      return await this.snapshot(n);
    } finally {
      // Playwright has the frame by now (the trace keeps it as a resource): older ones are
      // dropped, the newest stays served for a page that loads again. A closed page keeps none.
      this.dropFrames((m) => m < n || this.closed);
    }
  }

  /**
   * Takes a snapshot of what the page shows: one read of {@link FRAME_ATTRIBUTE}, a call that
   * Playwright traces with before and after snapshots (and hides, as a getter). The action or
   * assertion it runs in shows it. With `frame`, checks that the page shows that frame.
   */
  async snapshot(frame?: number): Promise<true | string> {
    const stop = this.blocked();
    if (stop) return stop;
    const shown = await this.page
      .locator('html')
      .getAttribute(FRAME_ATTRIBUTE, { timeout: SYNC_TIMEOUT_MS });
    if (frame !== undefined && shown !== String(frame)) {
      return `the page shows frame ${shown ?? 'none'} instead of ${frame}`;
    }
    return true;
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

/** What an update is for: an action, an assertion, or a failure (a failed one of either). */
export type SyncReason = 'step' | 'assertion' | 'failure';

/**
 * What an assertion's result rests on, for {@link Mirror.syncAssertion}: the UI tree it read,
 * pixels or media state (`pixels`), or nothing on screen (`none`: recorded network requests).
 */
export type AssertionSubject = 'tree' | 'pixels' | 'none';

const TIMED_OUT = Symbol('timed out');

/**
 * A test's mirror: keeps its page in step with the device. Updates never fail a test; the first
 * one that fails adds a `warning` annotation.
 */
export class Mirror {
  private queue: Promise<unknown> = Promise.resolve();
  private warned = false;
  /**
   * The last update showed a failure: the test's errors then, before that failure's own is
   * recorded. `null` otherwise.
   */
  private failureShown: number | null = null;
  /**
   * What the page shows: the frame's tree (as its pseudo-DOM and viewport) and screenshot, or
   * `null` when unknown (none yet, or an update that failed or timed out).
   */
  private shown: { readonly key: string; readonly png: Uint8Array } | null = null;

  /** Stops the console and network replay. */
  private readonly unsubscribe: () => void;

  /** Starts replaying the app's console and mock server traffic on the page. */
  constructor(
    private readonly page: MirrorPage,
    private readonly runtime: AppRuntime,
    private readonly testIdAttribute: string,
    private readonly warn: (message: string) => void,
    /** How many errors the test has recorded (`testInfo.errors.length`). */
    private readonly errors: () => number,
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
   * Shows the current screen: a screenshot and a tree. Resolves to the screenshot it showed
   * (reused for step attachments), or `null`. Updates run one at a time; each resolves within
   * `timeoutMs` of the call, waiting for the one before included, and one that times out is
   * cancelled: it shows nothing once it gets its screenshot.
   */
  sync(reason: SyncReason, timeoutMs = SYNC_TIMEOUT_MS): Promise<Uint8Array | null> {
    return this.enqueue(reason, null, timeoutMs);
  }

  /** The target's read count, before an assertion: what {@link syncAssertion} compares to. */
  mark(): number {
    return this.runtime.target.reads;
  }

  /**
   * Shows the screen an assertion saw, so its `Expect` step has its own snapshot. When the
   * assertion read a tree since `mark` and its `subject` is that tree, the tree is reused: no
   * device round trip when the page already shows it (only pixels that changed without the
   * tree, such as video, can be older), a screenshot only when not. A passed assertion about
   * nothing on screen (`none`) snapshots what the page shows, when that is known. Otherwise a
   * screenshot and a tree.
   */
  async syncAssertion(
    opts: { readonly mark: number; readonly failed: boolean; readonly subject: AssertionSubject },
    timeoutMs = SYNC_TIMEOUT_MS,
  ): Promise<void> {
    const target = this.runtime.target;
    const reuse: Reuse =
      opts.subject === 'none' && !opts.failed
        ? 'shown'
        : opts.subject === 'tree' && target.reads !== opts.mark
          ? target.lastTree()
          : null;
    await this.enqueue(opts.failed ? 'failure' : 'assertion', reuse, timeoutMs);
  }

  /**
   * Shows the final screen of a failed test, unless the failed assertion or action that ended
   * it already did: one whose error is the only one recorded since. After a soft assertion
   * failed, or an error was caught, a later failure still gets its screen.
   */
  async syncFailure(timeoutMs: number): Promise<void> {
    if (this.failureShown !== null && this.errors() === this.failureShown + 1) return;
    await this.sync('failure', timeoutMs);
  }

  /** Stops the replay and closes the page within `timeoutMs` (see {@link mirrorCloseBudget}). */
  close(timeoutMs?: number): Promise<void> {
    this.unsubscribe();
    return this.page.close(timeoutMs);
  }

  private enqueue(reason: SyncReason, reuse: Reuse, timeoutMs: number): Promise<Uint8Array | null> {
    const token = { cancelled: false };
    const errors = this.errors();
    const work = this.queue.then(() => this.update(token, reuse));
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
        // What a failed or abandoned update left on the page is unknown.
        if (outcome.png === null) this.shown = null;
        if (outcome.problem !== null && !this.page.isClosed && !this.warned) {
          this.warned = true;
          this.warn(`trace: the mirror page could not show the screen: ${outcome.problem}`);
        }
        this.failureShown = reason === 'failure' && outcome.png !== null ? errors : null;
        return outcome.png;
      });
    // Never rejects; the next update waits for this one at most `timeoutMs`.
    this.queue = run;
    return run;
  }

  private async update(token: { readonly cancelled: boolean }, reuse: Reuse): Promise<SyncOutcome> {
    const skipped = { png: null, problem: null };
    if (this.page.isClosed || token.cancelled) return skipped;
    const known =
      reuse && reuse !== 'shown'
        ? { tree: reuse, html: mirrorTree(reuse, this.testIdAttribute) }
        : null;
    const shown = this.shown;
    if (shown && (reuse === 'shown' || (known && shown.key === key(known.tree, known.html)))) {
      const done = await this.page.snapshot();
      return done === true ? { png: shown.png, problem: null } : { png: null, problem: done };
    }
    let png: Uint8Array;
    let tree: UITree;
    let html: string;
    if (known) {
      png = await this.runtime.driver.screenshot();
      ({ tree, html } = known);
    } else {
      [png, tree] = await Promise.all([
        this.runtime.driver.screenshot(),
        this.runtime.target.tree(),
      ]);
      html = mirrorTree(tree, this.testIdAttribute);
    }
    if (this.page.isClosed || token.cancelled) return skipped;
    const done = await this.page.show(png, html, mirrorViewport(tree, png), () => token.cancelled);
    if (done !== true) return { png: null, problem: done };
    // A cancelled update leaves what the page shows to the update after it.
    if (token.cancelled) return skipped;
    this.shown = { key: key(tree, html), png };
    return { png, problem: null };
  }
}

/** What an update can reuse: a tree an assertion read, what the page shows, or nothing. */
type Reuse = UITree | 'shown' | null;

/** What a page that shows `tree` as `html` shows: its pseudo-DOM and viewport. */
const key = (tree: UITree, html: string): string => `${JSON.stringify(tree.viewport)}\n${html}`;

const mirrors = new WeakMap<TestInfo, Mirror>();

/** @internal */
export function setMirror(testInfo: TestInfo, mirror: Mirror | undefined): void {
  if (mirror) mirrors.set(testInfo, mirror);
  else mirrors.delete(testInfo);
}

/** The running test's mirror, or `undefined` (no native trace, or outside a test). */
export function mirrorOf(testInfo: TestInfo | null): Mirror | undefined {
  return testInfo ? mirrors.get(testInfo) : undefined;
}

/** Why the mirror page could not open, for the `warning` annotation. */
export function mirrorUnavailable(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (chromiumMissing(error)) {
    return "trace: no mirror page, Playwright's Chromium is not installed (run `npx playwright install chromium`); the trace has steps and attachments only";
  }
  if (error instanceof MirrorPausedError) {
    return "trace: no mirror page, Playwright's debugger paused it (`--debug=cli`), and a device test has no page to debug; the trace has steps and attachments only";
  }
  return `trace: no mirror page (${firstLine(message)}); the trace has steps and attachments only`;
}
