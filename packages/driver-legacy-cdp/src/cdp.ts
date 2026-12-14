/**
 * A minimal Chrome DevTools Protocol client for one page target: one WebSocket, no `Target`
 * domain, no `sessionId`. Commands are JSON-RPC-like `{ id, method, params }`; responses carry
 * the `id`, events a `method`.
 */
import WebSocket from 'ws';

/** A command the page answered with a protocol error (unknown method, bad params, ...). */
export class CdpCommandError extends Error {
  constructor(
    readonly method: string,
    readonly protocolCode: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
    this.name = 'CdpCommandError';
  }
}

/**
 * The connection closed before a command was answered. With `sent`, whether the page got it is
 * unknown; without, it never left this process and is safe to send on another connection.
 */
export class CdpClosedError extends Error {
  constructor(
    readonly method: string,
    readonly closeCode: number,
    readonly reason: string,
    readonly sent = true,
  ) {
    super(`${method}: the DevTools connection closed (${closeCode}${reason ? ` ${reason}` : ''})`);
    this.name = 'CdpClosedError';
  }
}

/** A command got no answer in time. */
export class CdpTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly timeoutMs: number,
  ) {
    super(`${method}: no answer in ${timeoutMs} ms`);
    this.name = 'CdpTimeoutError';
  }
}

/** Why a connection could not be opened. Never includes the request headers. */
export class CdpConnectError extends Error {
  constructor(
    message: string,
    /** HTTP status of a refused upgrade, when there was one. */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'CdpConnectError';
  }
}

type EventHandler = (params: Record<string, unknown>) => void;

interface Pending {
  readonly method: string;
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/** Options of {@link CdpConnection.open}. */
export interface CdpOpenOptions {
  /** Sent with the WebSocket upgrade. Never logged. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/** One open DevTools WebSocket to a page. */
export class CdpConnection {
  readonly #ws: WebSocket;
  readonly #pending = new Map<number, Pending>();
  readonly #handlers = new Map<string, Set<EventHandler>>();
  readonly #closeHandlers = new Set<(code: number, reason: string) => void>();
  #nextId = 1;
  #closed: { code: number; reason: string } | null = null;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.on('message', (data) => this.#onMessage(String(data)));
    ws.on('close', (code, reason) => this.#onClose(code, reason.toString()));
    // `close` follows every error.
    ws.on('error', () => {});
  }

  /** Opens a WebSocket to a page's `webSocketDebuggerUrl`. An aborted `signal` opens nothing. */
  static open(url: string, opts: CdpOpenOptions): Promise<CdpConnection> {
    if (opts.signal?.aborted) return Promise.reject(new CdpConnectError('aborted'));
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { ...opts.headers },
        handshakeTimeout: opts.timeoutMs,
        // Pages send screenshots of several MB.
        maxPayload: 256 * 1024 * 1024,
        perMessageDeflate: false,
      });
      let settled = false;
      const fail = (error: CdpConnectError): void => {
        if (settled) return;
        settled = true;
        opts.signal?.removeEventListener('abort', onAbort);
        ws.terminate();
        reject(error);
      };
      const onAbort = (): void => fail(new CdpConnectError('aborted'));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      ws.once('unexpected-response', (_req, res) =>
        fail(
          new CdpConnectError(
            `the endpoint refused the WebSocket (HTTP ${res.statusCode})`,
            res.statusCode,
          ),
        ),
      );
      ws.once('error', (error) => fail(new CdpConnectError(error.message)));
      ws.once('close', (code, reason) =>
        fail(new CdpConnectError(`closed while opening (${code} ${reason.toString()})`.trim())),
      );
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        opts.signal?.removeEventListener('abort', onAbort);
        resolve(new CdpConnection(ws));
      });
    });
  }

  /** Whether commands can be sent: the socket is open, not closing or closed. */
  get open(): boolean {
    return this.#closed === null && this.#ws.readyState === WebSocket.OPEN;
  }

  /** Whether the connection closed, with its close code and reason. */
  get closed(): { readonly code: number; readonly reason: string } | null {
    return this.#closed;
  }

  /**
   * Sends a command and resolves with its result. A socket that is not open rejects at once
   * with a {@link CdpClosedError} that was not `sent`.
   */
  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.open) {
      const { code, reason } = this.#closed ?? { code: 1006, reason: 'closing' };
      return Promise.reject(new CdpClosedError(method, code, reason, false));
    }
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.#pending.set(id, {
        method,
        resolve: resolve as (result: Record<string, unknown>) => void,
        reject,
        timer,
      });
      this.#ws.send(JSON.stringify({ id, method, params }), (error) => {
        // The write failed (the socket broke while sending): the page may have got part of it.
        if (!error || !this.#pending.delete(id)) return;
        clearTimeout(timer);
        reject(new CdpClosedError(method, 1006, error.message));
      });
    });
  }

  /** Subscribes to an event; returns the unsubscribe function. */
  on(method: string, handler: EventHandler): () => void {
    let set = this.#handlers.get(method);
    if (!set) this.#handlers.set(method, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  /** Called once when the connection closes, from either side. */
  onClose(handler: (code: number, reason: string) => void): void {
    if (this.#closed) handler(this.#closed.code, this.#closed.reason);
    else this.#closeHandlers.add(handler);
  }

  /** Rejects every command in flight with `error` (the page crashed: none will be answered). */
  failPending(error: (method: string) => Error): void {
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      this.#pending.delete(id);
      p.reject(error(p.method));
    }
  }

  /** Closes the connection; commands in flight reject with {@link CdpClosedError}. */
  close(): void {
    if (this.#closed) return;
    this.#ws.close(1000);
    // A peer that never answers the close frame must not keep the socket open.
    setTimeout(() => this.#ws.terminate(), 1000).unref();
  }

  #onMessage(text: string): void {
    let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error && typeof msg.error === 'object') {
        const e = msg.error as { code?: unknown; message?: unknown };
        p.reject(
          new CdpCommandError(
            p.method,
            typeof e.code === 'number' ? e.code : 0,
            typeof e.message === 'string' ? e.message : 'protocol error',
          ),
        );
      } else {
        p.resolve((msg.result ?? {}) as Record<string, unknown>);
      }
      return;
    }
    if (typeof msg.method === 'string') {
      const params = (msg.params ?? {}) as Record<string, unknown>;
      for (const handler of this.#handlers.get(msg.method) ?? []) handler(params);
    }
  }

  #onClose(code: number, reason: string): void {
    if (this.#closed) return;
    this.#closed = { code, reason };
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      this.#pending.delete(id);
      p.reject(new CdpClosedError(p.method, code, reason));
    }
    for (const handler of this.#closeHandlers) handler(code, reason);
    this.#closeHandlers.clear();
  }
}

/** A page target as `/json/list` describes it. */
interface ListedTarget {
  readonly type?: unknown;
  readonly url?: unknown;
  readonly webSocketDebuggerUrl?: unknown;
}

/**
 * The page WebSocket URL of an endpoint: a `ws(s)://` URL as is, or for an `http(s)://`
 * endpoint the first page its `/json/list` lists. The list is fetched below the endpoint's path,
 * with its query (`https://host/b/7?token=t` lists `https://host/b/7/json/list?token=t`). A page
 * URL on the same host as an `https:` endpoint is upgraded to `wss:`: a TLS proxy in front of
 * the browser passes on the browser's own `ws:` URLs.
 */
export async function pageWebSocketUrl(endpoint: string, opts: CdpOpenOptions): Promise<string> {
  if (/^wss?:/i.test(endpoint)) return endpoint;
  const list = new URL(endpoint);
  list.pathname = `${list.pathname.replace(/\/$/, '')}/json/list`;
  list.hash = '';
  const signals = [AbortSignal.timeout(opts.timeoutMs), ...(opts.signal ? [opts.signal] : [])];
  let res: Response;
  try {
    res = await fetch(list, { headers: { ...opts.headers }, signal: AbortSignal.any(signals) });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    throw new CdpConnectError(
      `could not list its pages: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (!res.ok) {
    throw new CdpConnectError(`listing its pages answered HTTP ${res.status}`, res.status);
  }
  let targets: unknown;
  try {
    targets = await res.json();
  } catch {
    throw new CdpConnectError('its page list is no JSON');
  }
  const page = Array.isArray(targets)
    ? (targets as ListedTarget[]).find(
        (t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string',
      )
    : undefined;
  if (!page) {
    throw new CdpConnectError(
      'it lists no page to attach to (a page another DevTools client holds is not listed)',
    );
  }
  const url = page.webSocketDebuggerUrl as string;
  if (list.protocol !== 'https:' || !/^ws:/i.test(url)) return url;
  try {
    const ws = new URL(url);
    if (ws.hostname !== list.hostname) return url;
    ws.protocol = 'wss:';
    return ws.href;
  } catch {
    return url;
  }
}
