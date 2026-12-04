/**
 * Console and network of native traces: the mirror page (`mirror.ts`) replays what the app logs
 * (SDK `logs` domain) and the traffic the mock server sees, as it happens, so Playwright's own
 * tracing records them in the trace's Console and Network tabs at the right time.
 *
 * - Events reach the page through a long-polled binding (`page.exposeFunction`): binding calls
 *   are no actions, take no snapshots and make no requests, unlike `page.evaluate`.
 * - Console entries are replayed with `console[level]` from a script named `app`, uncaught
 *   errors are thrown with the app's own stack, so they show as page errors.
 * - Each exchange is replayed as a `fetch` from the page, held in a `page.route` handler until
 *   the exchange finishes, then fulfilled with the recorded response (or aborted): the trace gets
 *   its real start, duration, status, headers and body. Route calls made inside the handler are
 *   in the trace viewer's hidden `route` group and are no test steps. A route does not see
 *   redirected requests, so redirects are replayed without their `Location` and never followed.
 *
 * Nothing here runs unless a trace records the test: the mirror page only exists then.
 */
import type { Page, Route } from '@playwright/test';
import type { LogEntry, MockExchange, MockExchangeEvent } from '@toets/core';
import { MockErrorCode, ORIGINAL_ORIGIN_HEADER } from '@toets/mock';

/** Name of the binding the mirror page polls for events (see `mirror-html.ts`). */
export const EVENTS_BINDING = '__toetsMirrorEvents';

/** Console entries replayed per test; the rest are in the `toets-logs` attachment. */
export const MAX_CONSOLE_ENTRIES = 5_000;
/** Characters of one console entry (message or stack) that are replayed. */
export const MAX_CONSOLE_TEXT = 10_000;
/** Exchanges replayed per test; the rest are in `toets-network.har`. */
export const MAX_REQUESTS = 1_000;
/** Bytes of response bodies replayed per test (the trace stores each one as a resource). */
export const MAX_BODY_BYTES = 50 * 1024 * 1024;
/** Longest closing waits for the page to take the events still queued. */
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
      /** The request body, base64 encoded; `null` without one. */
      readonly body: string | null;
    };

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

const FRAME = /^\s+at\s/;

/**
 * The page error of an uncaught app error. The SDK's message (`Uncaught TypeError: boom`) is
 * split at its first `: ` into the error's name and message, so the page error reads like the
 * app's (`boom`), and its stack starts with `name: message`, as V8 needs to keep a stack it is
 * given. Playwright takes stack lines starting with `    at` as frames: V8 and Hermes frames
 * already do, JavaScriptCore frames (`render@index.bundle:12:3`) get the prefix. The engine's own
 * header line (`TypeError: boom`) is dropped: the message says it already.
 * @internal
 */
export function errorEvent(text: string, stack: string | undefined): MirrorEvent {
  const split = text.indexOf(': ');
  const name = split > 0 ? text.slice(0, split) : 'Error';
  const message = split > 0 ? text.slice(split + 2) : text;
  const lines = (stack ?? '').split('\n').filter((line) => line.trim());
  const first = lines[0] ?? '';
  if (lines.length && !FRAME.test(first) && !/@|:\d+:\d+\)?\s*$/.test(first)) lines.shift();
  const frames = lines.map((line) => (FRAME.test(line) ? line : `    at ${line.trim()}`));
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
 * The request event of an exchange that started, or `null` when `fetch` can not replay it.
 * @internal
 */
export function requestEvent(exchange: MockExchange): MirrorEvent | null {
  const method = exchange.method.toUpperCase();
  if (FORBIDDEN_METHODS.has(method) || !/^https?:/i.test(exchange.url)) return null;
  const headers = Object.entries(exchange.headers).filter(
    ([name]) => !PLUMBING_REQUEST_HEADERS.has(name.toLowerCase()),
  );
  const hasBody = method !== 'GET' && method !== 'HEAD' && exchange.body !== null;
  const body = hasBody
    ? Buffer.from(exchange.body ?? '', exchange.bodyEncoding === 'base64' ? 'base64' : 'utf8')
    : null;
  return {
    kind: 'request',
    id: exchange.id,
    method,
    url: exchange.url,
    headers,
    body: body?.byteLength ? body.toString('base64') : null,
  };
}

/** Audio and video bodies (media segments) stay out of traces. */
const isMedia = (contentType: string | undefined): boolean =>
  !!contentType && /^\s*(audio|video)\//i.test(contentType);

/**
 * How the route of a finished exchange is answered. `bodyBudget` is the number of body bytes
 * the trace may still take: a body that does not fit (or is audio or video, or was cut while
 * still compressed) is left out, and `bodyLeftOut` says so.
 * @internal
 */
export function routeOutcome(
  exchange: MockExchange,
  bodyBudget: number,
): { readonly outcome: RouteOutcome; readonly bodyBytes: number; readonly bodyLeftOut: boolean } {
  const response = exchange.response;
  const error = exchange.error?.code;
  if (!response || (error !== undefined && CONNECTION_ERRORS.has(error))) {
    const abort = error === MockErrorCode.CLIENT_ABORTED ? 'aborted' : 'failed';
    return { outcome: { abort }, bodyBytes: 0, bodyLeftOut: false };
  }
  // A redirect keeps its status but not its target: the browser would follow it (a route does
  // not see redirected requests), and the app's own next request is a row of its own.
  const redirect = response.status >= 300 && response.status < 400;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    const lower = name.toLowerCase();
    if (FRAMING_RESPONSE_HEADERS.has(lower) || (redirect && lower === 'location')) continue;
    headers[name] = value;
  }
  // A body cut at the recording limit is still compressed: its bytes mean nothing decoded.
  const stillEncoded = response.bodyTruncated && 'content-encoding' in response.headers;
  let body: Buffer | undefined;
  let bodyLeftOut = false;
  if (response.body !== null && !stillEncoded && !isMedia(response.headers['content-type'])) {
    const bytes = Buffer.from(
      response.body,
      response.bodyEncoding === 'base64' ? 'base64' : 'utf8',
    );
    if (bytes.byteLength <= bodyBudget) body = bytes;
    else bodyLeftOut = true;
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

  /** `onDropped` gets the ids of requests the page could not send. */
  constructor(private readonly onDropped: (ids: readonly string[]) => void) {}

  /** The binding: the next batch, or `null` once closed (the page then stops polling). */
  readonly next = (dropped: unknown): Promise<MirrorEvent[] | null> => {
    if (Array.isArray(dropped) && dropped.length) {
      this.onDropped(dropped.filter((id): id is string => typeof id === 'string'));
    }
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
    let resolve!: () => void;
    const drained = new Promise<void>((r) => (resolve = r));
    this.idle.add(resolve);
    const timer = setTimeout(resolve, timeoutMs);
    await drained;
    clearTimeout(timer);
    this.idle.delete(resolve);
  }

  /** Stops the stream: queued events are dropped, the page stops polling. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.waiting?.(null);
    this.waiting = null;
    for (const resolve of this.idle) resolve();
    this.idle.clear();
  }
}

interface PendingExchange {
  readonly key: string;
  readonly outcome: Promise<RouteOutcome>;
  readonly settle: (outcome: RouteOutcome) => void;
  /** The page's fetch reached the route handler. */
  routed: boolean;
}

/**
 * Replays a test's console and mock server traffic on its mirror page. Never fails a test:
 * what it can not replay is left out, and a cap reached adds one `warning`.
 */
export class MirrorReplay {
  readonly channel = new EventChannel((ids) => this.dropped(ids));
  private readonly pending = new Map<string, PendingExchange>();
  private consoleEntries = 0;
  private requests = 0;
  private bodyBudget = MAX_BODY_BYTES;
  private readonly warned = new Set<string>();
  private closed = false;

  constructor(
    /** Whether exchanges are replayed: the trace records network only with snapshots on. */
    readonly network: boolean,
    private readonly warn: (message: string) => void,
  ) {}

  /** Installs the binding, and the route that answers replayed requests, before the page loads. */
  async install(page: Page, frameOrigin: string): Promise<void> {
    await page.exposeFunction(EVENTS_BINDING, this.channel.next);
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
        `trace: the console shows the first ${MAX_CONSOLE_ENTRIES} app log entries; the toets-logs attachment has them all`,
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
      this.bodyBudget -= bodyBytes;
      if (bodyLeftOut) {
        this.warnOnce(
          'bodies',
          `trace: response bodies past ${MAX_BODY_BYTES / 1024 / 1024} MB were left out; toets-network.har has them`,
        );
      }
      pending.settle(outcome);
      return;
    }
    const request = requestEvent(exchange);
    if (!request || request.kind !== 'request') return;
    if (++this.requests > MAX_REQUESTS) {
      this.warnOnce(
        'requests',
        `trace: the network tab shows the first ${MAX_REQUESTS} requests; toets-network.har has them all`,
      );
      return;
    }
    let settle!: (outcome: RouteOutcome) => void;
    const outcome = new Promise<RouteOutcome>((resolve) => (settle = resolve));
    this.pending.set(exchange.id, {
      key: `${request.method} ${request.url}`,
      outcome,
      settle,
      routed: false,
    });
    this.channel.push(request);
  }

  /**
   * Stops replaying: waits up to `drainMs` for the page to take what is queued, then aborts the
   * requests still in flight, so closing the page never waits for them.
   */
  async close(drainMs: number = DRAIN_MS): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.channel.drain(drainMs);
    this.channel.close();
    for (const pending of this.pending.values()) pending.settle({ abort: 'aborted' });
  }

  /**
   * Answers one request of the page: the replay of the oldest exchange not routed yet with the
   * same method and URL, else (a URL the browser spelled differently) the oldest not routed.
   * Anything else is aborted: the mirror page never reaches the real network.
   */
  private async answer(route: Route): Promise<void> {
    const request = route.request();
    const key = `${request.method()} ${request.url()}`;
    let match: [string, PendingExchange] | undefined;
    for (const entry of this.pending) {
      if (entry[1].routed) continue;
      if (entry[1].key === key) {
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
    try {
      if ('fulfill' in outcome) await route.fulfill(outcome.fulfill);
      else await route.abort(outcome.abort);
    } catch {
      // A status the browser refuses, or the page closed: the row ends failed, or not at all.
      await route.abort('failed').catch(() => {});
    }
  }

  private dropped(ids: readonly string[]): void {
    for (const id of ids) this.pending.delete(id);
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.warn(message);
  }
}
