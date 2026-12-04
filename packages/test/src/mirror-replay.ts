/**
 * Console and network of native traces: the mirror page (`mirror.ts`) replays what the app logs
 * (SDK `logs` domain) and the traffic the mock server sees, as it happens, so Playwright's own
 * tracing records them in the trace's Console and Network tabs at the right time.
 *
 * - Events reach the page through a long-polled binding (`page.exposeFunction`): binding calls
 *   are no actions, take no snapshots and make no requests, unlike `page.evaluate`. The page
 *   replays each batch synchronously, in order, and reports each request it is done with through
 *   a second binding, so closing waits for the trace to have every row complete.
 * - Console entries are replayed with `console[level]` from a script named `app`, uncaught
 *   errors are reported (`reportError`) with the app's own stack, so they show as page errors.
 * - Each exchange is replayed as a `fetch` from the page, held in a `page.route` handler until
 *   the exchange finishes, then fulfilled with the recorded response (or aborted): the trace gets
 *   its real start, duration, status, headers and body. Route calls made inside the handler are
 *   in the trace viewer's hidden `route` group and are no test steps. A route does not see
 *   redirected requests, so redirects are replayed without their `Location` and never followed.
 * - The replay only needs the page's document to stay loaded: whatever paints the screen must
 *   not navigate or replace it, or the polling loop stops.
 *
 * Nothing here runs unless a trace records the test: the mirror page only exists then.
 */
import type { Page, Route } from '@playwright/test';
import type { LogEntry, MockExchange, MockExchangeEvent } from '@toets/core';
import { MockErrorCode, ORIGINAL_ORIGIN_HEADER } from '@toets/mock';

/** Names of the bindings the mirror page replays through (see `mirror-html.ts`). */
export interface ReplayBindings {
  /** Polled for events. */
  readonly events: string;
  /** Called with a request's `id` once the page is done with it. */
  readonly done: string;
}

export const REPLAY_BINDINGS: ReplayBindings = {
  events: '__toetsMirrorEvents',
  done: '__toetsMirrorDone',
};

/** Console entries replayed per test. */
export const MAX_CONSOLE_ENTRIES = 5_000;
/** Characters of one console entry (message or stack) that are replayed. */
export const MAX_CONSOLE_TEXT = 10_000;
/** Exchanges replayed per test; the rest are in `toets-network.har`. */
export const MAX_REQUESTS = 1_000;
/** Bytes of request and response bodies replayed per test (the trace stores each as a resource). */
export const MAX_BODY_BYTES = 50 * 1024 * 1024;
/** Longest closing waits for the page to replay what is queued and finish its requests. */
export const DRAIN_MS = 500;

/** An event for the mirror page. */
export type MirrorEvent =
  | {
      readonly kind: 'log';
      readonly level: 'debug' | 'info' | 'warn' | 'error';
      readonly text: string;
    }
  | {
      readonly kind: 'error';
      readonly name: string;
      readonly message: string;
      /** `name: message`, then the frames. */
      readonly stack: string;
    }
  | {
      readonly kind: 'request';
      readonly id: string;
      readonly method: string;
      readonly url: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      /** The request body as recorded (see `bodyEncoding`); `null` without one. */
      readonly body: string | null;
      readonly bodyEncoding: 'utf8' | 'base64';
    };

/** The event of a request for the page to send. */
export type RequestEvent = Extract<MirrorEvent, { kind: 'request' }>;

/** What the route of an exchange is answered with. */
export type RouteOutcome =
  | {
      readonly fulfill: {
        readonly status: number;
        readonly headers: Readonly<Record<string, string>>;
        readonly body?: Buffer;
      };
    }
  | { readonly abort: 'aborted' | 'failed' };

/** A replayed body: the bytes the trace takes, and whether one was left out for the budget. */
interface BodyCost {
  readonly bodyBytes: number;
  readonly bodyLeftOut: boolean;
}

const truncate = (text: string): string =>
  text.length > MAX_CONSOLE_TEXT ? `${text.slice(0, MAX_CONSOLE_TEXT)}...` : text;

/**
 * The console event of an app log entry, or `null` for entries that are not the app's own
 * (toets debug messages, device logs, which are in the `toets-logs` attachment).
 * @internal
 */
export function consoleEvent(entry: LogEntry): MirrorEvent | null {
  if (entry.source !== 'app') return null;
  if (entry.kind === 'uncaught') return errorEvent(truncate(entry.message), entry.stack);
  return { kind: 'log', level: entry.level, text: truncate(entry.message) };
}

const FRAME = /^\s*at\s/;

/**
 * The page error of an uncaught app error. The SDK's message (`Uncaught TypeError: boom`) is
 * split at its first `: ` into the error's name and message, so the page error reads like the
 * app's (`boom`), and its stack starts with `name: message`, as V8 needs to keep a stack it is
 * given. Playwright takes stack lines starting with exactly four spaces and `at` as frames, and
 * drops the whole stack when one is not: V8 and Hermes frames are indented to that, JavaScriptCore
 * frames (`render@index.bundle:12:3`) get the prefix. The engine's own header line
 * (`TypeError: boom`) is dropped: the message says it already.
 * @internal
 */
export function errorEvent(text: string, stack: string | undefined): MirrorEvent {
  const split = text.indexOf(': ');
  const name = split > 0 ? text.slice(0, split) : 'Error';
  const message = split > 0 ? text.slice(split + 2) : text;
  const lines = (stack ?? '').split('\n').filter((line) => line.trim());
  const first = lines[0] ?? '';
  if (lines.length && !FRAME.test(first) && !/@|:\d+:\d+\)?\s*$/.test(first)) lines.shift();
  const frames = lines.map((line) => `    at ${line.trim().replace(/^at\s+/, '')}`);
  return {
    kind: 'error',
    name,
    message,
    stack: truncate([`${name}: ${message}`, ...frames].join('\n')),
  };
}

/** Methods `fetch` refuses: their exchanges are not replayed. */
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
/** Request headers that are transport or toets plumbing, not what the app meant to send. */
const PLUMBING_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'content-length',
  'transfer-encoding',
  ORIGINAL_ORIGIN_HEADER,
]);
/** Response headers that describe bytes the replay does not send (the body is decoded). */
const FRAMING_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);
/** Errors after which the app saw a broken connection, even with a response started. */
const CONNECTION_ERRORS = new Set<string>([
  MockErrorCode.CLIENT_ABORTED,
  MockErrorCode.NETWORK_ERROR,
  MockErrorCode.RESPONSE_FAILED,
]);

/**
 * The URL a replayed request is sent to, as the browser spells it (`new URL`), without its
 * fragment (never sent), or `null` for what `fetch` can not send.
 * @internal
 */
export function replayUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  parsed.hash = '';
  return parsed.href;
}

/** Bytes of a recorded body, without decoding it. */
const byteLength = (body: string, encoding: 'utf8' | 'base64'): number =>
  Buffer.byteLength(body, encoding === 'base64' ? 'base64' : 'utf8');

/**
 * The request event of an exchange that started, or `null` when `fetch` can not replay it.
 * `bodyBudget` is the number of body bytes the trace may still take: a body that does not fit
 * is left out (the request is still replayed), and `bodyLeftOut` says so.
 * @internal
 */
export function requestEvent(
  exchange: MockExchange,
  bodyBudget: number,
): (BodyCost & { readonly event: RequestEvent }) | null {
  const method = exchange.method.toUpperCase();
  const url = replayUrl(exchange.url);
  if (FORBIDDEN_METHODS.has(method) || url === null) return null;
  const headers = Object.entries(exchange.headers).filter(
    ([name]) => !PLUMBING_REQUEST_HEADERS.has(name.toLowerCase()),
  );
  let body: string | null = null;
  let bodyBytes = 0;
  let bodyLeftOut = false;
  if (method !== 'GET' && method !== 'HEAD' && exchange.body) {
    const bytes = byteLength(exchange.body, exchange.bodyEncoding);
    if (bytes > bodyBudget) bodyLeftOut = true;
    else if (bytes > 0) {
      body = exchange.body;
      bodyBytes = bytes;
    }
  }
  const bodyEncoding = exchange.bodyEncoding === 'base64' ? 'base64' : 'utf8';
  return {
    event: { kind: 'request', id: exchange.id, method, url, headers, body, bodyEncoding },
    bodyBytes,
    bodyLeftOut,
  };
}

/** Audio and video bodies (media segments) stay out of traces. */
const isMedia = (contentType: string | undefined): boolean =>
  !!contentType && /^\s*(audio|video)\//i.test(contentType);

/** Statuses Chromium fulfills a request with as they are. */
const fulfillable = (status: number): boolean =>
  Number.isInteger(status) && status >= 200 && status <= 599;

/**
 * How the route of a finished exchange is answered. `bodyBudget` is the number of body bytes
 * the trace may still take: a body that does not fit (or is audio or video, or still compressed
 * because it could not be decoded) is left out, and `bodyLeftOut` says so when it was the budget.
 * A status a route can not answer with (below 200, past 599) fails the request.
 * @internal
 */
export function routeOutcome(
  exchange: MockExchange,
  bodyBudget: number,
): BodyCost & { readonly outcome: RouteOutcome } {
  const response = exchange.response;
  const error = exchange.error?.code;
  if (
    !response ||
    !fulfillable(response.status) ||
    (error !== undefined && CONNECTION_ERRORS.has(error))
  ) {
    const abort = error === MockErrorCode.CLIENT_ABORTED ? 'aborted' : 'failed';
    return { outcome: { abort }, bodyBytes: 0, bodyLeftOut: false };
  }
  // A redirect keeps its status but not its target: the browser would follow it (a route does
  // not see redirected requests), and the app's own next request is a row of its own.
  const redirect = response.status >= 300 && response.status < 400;
  const headers: Record<string, string> = {};
  const lower: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    const key = name.toLowerCase();
    lower[key] = value;
    if (FRAMING_RESPONSE_HEADERS.has(key) || (redirect && key === 'location')) continue;
    headers[name] = value;
  }
  // Bytes still compressed (cut at the recording limit, or not decodable) mean nothing once the
  // replay drops `content-encoding`.
  const coding = lower['content-encoding']?.trim().toLowerCase();
  const compressed =
    response.bodyCompressed || (response.bodyTruncated && !!coding && coding !== 'identity');
  let body: Buffer | undefined;
  let bodyLeftOut = false;
  if (response.body !== null && !compressed && !isMedia(lower['content-type'])) {
    if (byteLength(response.body, response.bodyEncoding) > bodyBudget) bodyLeftOut = true;
    else body = Buffer.from(response.body, response.bodyEncoding === 'base64' ? 'base64' : 'utf8');
  }
  return {
    outcome: { fulfill: { status: response.status, headers, ...(body ? { body } : {}) } },
    bodyBytes: body?.byteLength ?? 0,
    bodyLeftOut,
  };
}

/**
 * The node side of the page's event stream: the page calls the binding, which resolves with the
 * events queued since its last call, or waits for the next one. The page handles a batch
 * synchronously, so its next call means the batch was replayed.
 */
export class EventChannel {
  private queue: MirrorEvent[] = [];
  private waiting: ((batch: MirrorEvent[] | null) => void) | null = null;
  private readonly idle = new Set<() => void>();
  private closed = false;

  /** The binding: the next batch, or `null` once closed (the page then stops polling). */
  readonly next = (): Promise<MirrorEvent[] | null> => {
    this.waiting?.([]);
    this.waiting = null;
    if (this.queue.length) return Promise.resolve(this.queue.splice(0));
    if (this.closed) return Promise.resolve(null);
    for (const resolve of this.idle) resolve();
    this.idle.clear();
    return new Promise((resolve) => (this.waiting = resolve));
  };

  push(event: MirrorEvent): void {
    if (this.closed) return;
    this.queue.push(event);
    const waiting = this.waiting;
    if (!waiting) return;
    this.waiting = null;
    waiting(this.queue.splice(0));
  }

  /** Resolves once the page took every queued event, or after `timeoutMs`. */
  async drain(timeoutMs: number): Promise<void> {
    if (this.closed || (this.waiting && !this.queue.length)) return;
    if (timeoutMs <= 0) return;
    let resolve!: () => void;
    const drained = new Promise<void>((r) => (resolve = r));
    this.idle.add(resolve);
    const timer = setTimeout(resolve, timeoutMs);
    await drained;
    clearTimeout(timer);
    this.idle.delete(resolve);
  }

  /** Stops the stream, the page stops polling. Returns the events the page never took. */
  close(): MirrorEvent[] {
    if (this.closed) return [];
    this.closed = true;
    const dropped = this.queue;
    this.queue = [];
    this.waiting?.(null);
    this.waiting = null;
    for (const resolve of this.idle) resolve();
    this.idle.clear();
    return dropped;
  }
}

interface PendingExchange {
  /** Method and {@link replayUrl}. */
  readonly method: string;
  readonly url: string;
  readonly outcome: Promise<RouteOutcome>;
  readonly settle: (outcome: RouteOutcome) => void;
  /** A request of the page reached the route handler with it. */
  routed: boolean;
}

/** The URL of a page request, as {@link replayUrl} spells recorded ones. */
const routedUrl = (url: string): string => {
  const hash = url.indexOf('#');
  return hash < 0 ? url : url.slice(0, hash);
};

/**
 * Replays a test's console and mock server traffic on its mirror page. Never fails a test:
 * what it can not replay is left out, and a cap reached adds one `warning`.
 */
export class MirrorReplay {
  readonly channel = new EventChannel();
  /** Exchanges whose route was not answered yet, oldest first. */
  private readonly pending = new Map<string, PendingExchange>();
  /** Requests sent to the page that it has not reported done. */
  private readonly inFlight = new Set<string>();
  private readonly settledWaiters = new Set<() => void>();
  private consoleEntries = 0;
  private requests = 0;
  private bodyBudget = MAX_BODY_BYTES;
  private readonly warned = new Set<string>();
  private closed = false;

  constructor(
    /** Whether exchanges are replayed: the trace records network only with DOM snapshots on. */
    readonly network: boolean,
    private readonly warn: (message: string) => void,
  ) {}

  /** Installs the bindings, and the route that answers replayed requests, before the page loads. */
  async install(page: Page, frameOrigin: string): Promise<void> {
    await page.exposeFunction(REPLAY_BINDINGS.events, this.channel.next);
    await page.exposeFunction(REPLAY_BINDINGS.done, (id: unknown, sent: unknown) =>
      this.done(id, sent),
    );
    if (!this.network) return;
    // A RegExp, not a predicate: the mirror page's own requests are not intercepted at all.
    const own = `${frameOrigin}/`.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    await page.route(new RegExp(`^(?!${own})`), (route) => this.answer(route));
  }

  /** An app log entry arrived. */
  log(entry: LogEntry): void {
    if (this.closed) return;
    const event = consoleEvent(entry);
    if (!event) return;
    if (++this.consoleEntries > MAX_CONSOLE_ENTRIES) {
      this.warnOnce(
        'console',
        `trace: the console shows the first ${MAX_CONSOLE_ENTRIES} app log entries; toets-logs keeps the latest ones`,
      );
      return;
    }
    this.channel.push(event);
  }

  /** A mock server exchange started or finished. */
  exchange(event: MockExchangeEvent): void {
    if (this.closed || !this.network) return;
    const { exchange } = event;
    if (event.type === 'finish') {
      const pending = this.pending.get(exchange.id);
      if (!pending) return;
      const { outcome, bodyBytes, bodyLeftOut } = routeOutcome(exchange, this.bodyBudget);
      this.charge(bodyBytes, bodyLeftOut);
      pending.settle(outcome);
      return;
    }
    if (this.pending.has(exchange.id)) return;
    if (this.requests >= MAX_REQUESTS) {
      this.warnOnce(
        'requests',
        `trace: the network tab shows the first ${MAX_REQUESTS} requests; toets-network.har has them all`,
      );
      return;
    }
    const request = requestEvent(exchange, this.bodyBudget);
    if (!request) return;
    this.requests++;
    this.charge(request.bodyBytes, request.bodyLeftOut);
    let settle!: (outcome: RouteOutcome) => void;
    const outcome = new Promise<RouteOutcome>((resolve) => (settle = resolve));
    this.pending.set(exchange.id, {
      method: request.event.method,
      url: request.event.url,
      outcome,
      settle,
      routed: false,
    });
    this.inFlight.add(exchange.id);
    this.channel.push(request.event);
  }

  /**
   * Stops replaying within `drainMs`: the page replays what is queued, requests still in flight
   * are aborted, and the page finishes every request it sent (its row is complete in the trace),
   * so closing the page right after loses none of them. What is left by then is dropped.
   */
  async close(drainMs: number = DRAIN_MS): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const deadline = Date.now() + drainMs;
    await this.channel.drain(drainMs);
    for (const event of this.channel.close()) {
      if (event.kind === 'request') this.forget(event.id);
    }
    for (const pending of this.pending.values()) pending.settle({ abort: 'aborted' });
    await this.settled(deadline - Date.now());
    this.pending.clear();
    this.inFlight.clear();
    this.notifySettled();
  }

  /**
   * Answers one request of the page: the replay of the oldest exchange not routed yet with the
   * same method and URL, else (a URL the browser spelled differently) the oldest not routed with
   * the same method. Anything else is aborted: the mirror page never reaches the real network.
   */
  private async answer(route: Route): Promise<void> {
    const request = route.request();
    const method = request.method();
    const url = routedUrl(request.url());
    let match: [string, PendingExchange] | undefined;
    for (const entry of this.pending) {
      const pending = entry[1];
      if (pending.routed || pending.method !== method) continue;
      if (pending.url === url) {
        match = entry;
        break;
      }
      match ??= entry;
    }
    if (!match) {
      await route.abort('blockedbyclient').catch(() => {});
      return;
    }
    const [id, pending] = match;
    pending.routed = true;
    const outcome = await pending.outcome;
    this.pending.delete(id);
    // Only a closed page fails here (statuses are checked before): a route is handled once
    // `fulfill` or `abort` is called, so there is nothing left to answer it with.
    if ('fulfill' in outcome) await route.fulfill(outcome.fulfill).catch(() => {});
    else await route.abort(outcome.abort).catch(() => {});
  }

  /**
   * The page is done with request `id`: its response ended or failed (`sent`), or it could not
   * be sent at all. A sent request may have been answered with another exchange of the same
   * method and URL (routes match by those), so only an unsent one releases its exchange.
   */
  private done(id: unknown, sent: unknown): void {
    if (typeof id !== 'string') return;
    if (sent === false) this.forget(id);
    else this.inFlight.delete(id);
    if (!this.inFlight.size) this.notifySettled();
  }

  /** Request `id` never reaches the page's network: its exchange is not routed. */
  private forget(id: string): void {
    this.inFlight.delete(id);
    const pending = this.pending.get(id);
    if (pending && !pending.routed) this.pending.delete(id);
  }

  /** Resolves once the page finished every request it was sent, or after `timeoutMs`. */
  private async settled(timeoutMs: number): Promise<void> {
    if (!this.inFlight.size || timeoutMs <= 0) return;
    let resolve!: () => void;
    const settled = new Promise<void>((r) => (resolve = r));
    this.settledWaiters.add(resolve);
    const timer = setTimeout(resolve, timeoutMs);
    await settled;
    clearTimeout(timer);
    this.settledWaiters.delete(resolve);
  }

  private notifySettled(): void {
    for (const resolve of this.settledWaiters) resolve();
    this.settledWaiters.clear();
  }

  private charge(bodyBytes: number, bodyLeftOut: boolean): void {
    this.bodyBudget -= bodyBytes;
    if (!bodyLeftOut) return;
    this.warnOnce(
      'bodies',
      `trace: request and response bodies past ${MAX_BODY_BYTES / 1024 / 1024} MB were left out; toets-network.har has them`,
    );
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warn(message);
  }
}
