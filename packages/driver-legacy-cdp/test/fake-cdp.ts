/**
 * A fake DevTools endpoint for one page: `/json/list` over HTTP and the page's WebSocket. It
 * answers like Chrome 47 (`m47`) or a modern engine (`m108`) and simulates just enough of a
 * page (location, ready state, the launch payload, the in-page agent) for the driver's
 * protocol paths. Tests script drops, crashes and events on top.
 *
 * Like Chrome 47 (before PlzNavigate), `m47` keeps the old document answering for a moment after
 * `Page.navigate` and `Page.reload` are answered, and shows its error page at
 * `data:text/html,chromewebdata` (newer engines: `chrome-error://chromewebdata/`).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export type Engine = 'm47' | 'm108';

/** One command the fake received. */
export interface Received {
  readonly method: string;
  readonly params: Record<string, unknown>;
  /** 1-based number of the connection it arrived on. */
  readonly connection: number;
}

type Reply = Record<string, unknown> | { readonly error: { code: number; message: string } };
/** Overrides one method: return a reply, `'hang'` (never answer) or `'close'` (drop the socket). */
export type Handler = (
  params: Record<string, unknown>,
  ctx: { readonly connection: number; readonly fake: FakeCdp },
) => Reply | 'hang' | 'close' | undefined | Promise<Reply | 'hang' | 'close' | undefined>;

const DOMAINS: Record<Engine, readonly string[]> = {
  m47: ['Console', 'DOM', 'Input', 'Inspector', 'Network', 'Page', 'Runtime', 'Schema'],
  m108: ['DOM', 'Input', 'Inspector', 'Log', 'Network', 'Page', 'Runtime', 'Schema', 'Storage'],
};

/** The simulated page. */
export interface FakePage {
  href: string;
  readyState: string;
  /** `window.__TOETS__` is set in the current document. */
  payload: boolean;
  agentInstalled: boolean;
  /** HTTP status the next document answers with. */
  status: number;
  /** The focused field kind for text entry, as the driver's in-page check reports it. */
  field: 'input' | 'editable' | null;
  /** Agent answers by op. */
  agent: Record<string, unknown>;
  /** The next document load fails: the engine shows its error page. */
  fails: boolean;
  /** The driver's stale-document mark (`window.__toetsStale`) is set in the current document. */
  stale: boolean;
}

/** How long `m47` keeps the old document after a navigation or reload is answered. */
export const M47_COMMIT_MS = 60;

export class FakeCdp {
  readonly received: Received[] = [];
  readonly handlers = new Map<string, Handler>();
  readonly page: FakePage = {
    href: 'about:blank',
    readyState: 'complete',
    payload: false,
    agentInstalled: false,
    status: 200,
    field: null,
    fails: false,
    stale: false,
    agent: {
      focused: null,
      query: [],
      tree: { root: null, viewport: { width: 1920, height: 1080 } },
    },
  };
  /** Required `Authorization` header value, when set. */
  auth: string | undefined;
  /** Like a gateway opening a fresh tab: the first navigation away from a blank page drops the socket (4100). */
  dropOnFirstNavigation = false;
  connections = 0;
  /** Request URLs (path and query) `/json/list` was fetched at. */
  readonly listRequests: string[] = [];
  readonly #http: Server;
  readonly #wss: WebSocketServer;
  #socket: WebSocket | null = null;
  /** Init scripts registered on the current connection. */
  #scripts = 0;

  private constructor(
    readonly engine: Engine,
    http: Server,
    wss: WebSocketServer,
  ) {
    this.#http = http;
    this.#wss = wss;
  }

  static async start(engine: Engine): Promise<FakeCdp> {
    const http = createServer();
    const wss = new WebSocketServer({ noServer: true });
    const fake = new FakeCdp(engine, http, wss);
    http.on('request', (req, res) => {
      if (fake.auth !== undefined && req.headers.authorization !== fake.auth) {
        res.writeHead(401).end();
        return;
      }
      const path = (req.url ?? '').split('?')[0] ?? '';
      if (path.endsWith('/json/list')) {
        fake.listRequests.push(req.url ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            { type: 'service_worker', url: 'x', webSocketDebuggerUrl: `${fake.wsUrl}/sw` },
            { type: 'page', url: fake.page.href, webSocketDebuggerUrl: fake.wsUrl },
          ]),
        );
        return;
      }
      res.writeHead(404).end();
    });
    http.on('upgrade', (req, socket, head) => {
      if (fake.auth !== undefined && req.headers.authorization !== fake.auth) {
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => fake.#accept(ws));
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    return fake;
  }

  get httpUrl(): string {
    return `http://127.0.0.1:${(this.#http.address() as AddressInfo).port}`;
  }

  get wsUrl(): string {
    return `ws://127.0.0.1:${(this.#http.address() as AddressInfo).port}/devtools/page/PAGE`;
  }

  /** Client sockets still open, to see what the driver leaves behind. */
  get openSockets(): number {
    return [...this.#wss.clients].filter((ws) => ws.readyState === ws.OPEN).length;
  }

  /** Commands received, by method. */
  calls(method: string): Received[] {
    return this.received.filter((r) => r.method === method);
  }

  /** Sends an event to the connected client. */
  emit(method: string, params: Record<string, unknown> = {}): void {
    this.#socket?.send(JSON.stringify({ method, params }));
  }

  /** Closes the client's socket with a close code. */
  drop(code = 4100, reason = 'target moved'): void {
    this.#socket?.close(code, reason);
    this.#socket = null;
  }

  async close(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#wss.close();
    this.#http.closeAllConnections();
    await new Promise<void>((resolve) => this.#http.close(() => resolve()));
  }

  #accept(ws: WebSocket): void {
    this.#socket?.terminate();
    this.#socket = ws;
    this.#scripts = 0;
    const connection = ++this.connections;
    ws.on('message', (data) => {
      const msg = JSON.parse(String(data)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      const params = msg.params ?? {};
      this.received.push({ method: msg.method, params, connection });
      void this.#answer(ws, connection, msg.method, params).then((reply) => {
        if (reply === 'hang') return;
        if (reply === 'close') {
          if (this.#socket === ws) this.drop(4100, 'gone');
          return;
        }
        if (ws.readyState !== ws.OPEN) return;
        ws.send(
          JSON.stringify(
            'error' in reply ? { id: msg.id, error: reply.error } : { id: msg.id, result: reply },
          ),
        );
        if (msg.method === 'Page.navigate') this.#afterNavigate(ws, String(params.url));
      });
    });
  }

  async #answer(
    ws: WebSocket,
    connection: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Reply | 'hang' | 'close'> {
    const custom = await this.handlers.get(method)?.(params, { connection, fake: this });
    if (custom !== undefined) return custom;
    const unknown = { error: { code: -32601, message: `'${method}' wasn't found` } };
    const domain = method.split('.')[0] ?? '';
    if (!DOMAINS[this.engine].includes(domain)) return unknown;
    switch (method) {
      case 'Schema.getDomains':
        return { domains: DOMAINS[this.engine].map((name) => ({ name, version: '1.1' })) };
      case 'Page.addScriptToEvaluateOnNewDocument':
        if (this.engine === 'm47') return unknown;
        this.#scripts++;
        return { identifier: String(this.#scripts) };
      case 'Page.bringToFront':
        return this.engine === 'm47' ? unknown : {};
      case 'Page.addScriptToEvaluateOnLoad':
        this.#scripts++;
        return { identifier: String(this.#scripts) };
      case 'Page.removeScriptToEvaluateOnNewDocument':
      case 'Page.removeScriptToEvaluateOnLoad':
        this.#scripts = Math.max(0, this.#scripts - 1);
        return {};
      case 'Page.navigate':
        return this.engine === 'm47' ? {} : { frameId: 'MAIN' };
      case 'Page.reload':
        this.#load(this.page.href, ws);
        return {};
      case 'Network.emulateNetworkConditions':
        return {};
      case 'Page.captureScreenshot':
        return { data: Buffer.from('png').toString('base64') };
      case 'Runtime.evaluate':
        return this.#evaluate(String(params.expression));
      default:
        return {};
    }
  }

  #evaluate(expression: string): Reply {
    const page = this.page;
    let value: unknown;
    if (expression.includes('window.__toetsAgent;')) {
      const op = /"op":"(\w+)"/.exec(expression)?.[1] ?? '';
      value = page.agentInstalled ? JSON.stringify(page.agent[op] ?? null) : null;
    } else if (expression.startsWith('(function(){function')) {
      page.agentInstalled = true;
    } else if (expression === 'location.href') value = page.href;
    else if (expression === '[location.href, document.readyState, window.__toetsStale === true]')
      value = [page.href, page.readyState, page.stale];
    else if (expression === 'window.__toetsStale = true') page.stale = true;
    else if (expression === '!!window.__TOETS__') value = page.payload;
    else if (expression.includes("t=['text'")) value = page.field;
    const result = value === undefined ? { type: 'undefined' } : { type: typeof value, value };
    return this.engine === 'm47' ? { result, wasThrown: false } : { result };
  }

  #afterNavigate(ws: WebSocket, url: string): void {
    const fromBlank = this.page.href === 'about:blank';
    if (this.dropOnFirstNavigation && fromBlank && url !== 'about:blank') {
      // The document loads in a fresh tab: this connection's init scripts never see it.
      this.#scripts = 0;
      this.#load(url, ws);
      this.drop(4100, 'target moved');
      return;
    }
    this.#load(url, ws);
  }

  #load(url: string, ws: WebSocket): void {
    // Chrome 47 commits the new document once its response arrived; until then the old one
    // answers. The init scripts registered when the load starts are the ones it runs.
    const payload = this.#scripts > 0 || url.includes('__toets=');
    if (this.engine === 'm47') setTimeout(() => this.#commit(url, payload, ws), M47_COMMIT_MS);
    else this.#commit(url, payload, ws);
  }

  #commit(target: string, scripted: boolean, ws: WebSocket): void {
    const page = this.page;
    const failed = page.fails && target !== 'about:blank';
    page.fails = false;
    const url = failed
      ? this.engine === 'm47'
        ? 'data:text/html,chromewebdata'
        : 'chrome-error://chromewebdata/'
      : target;
    page.href = url;
    page.agentInstalled = false;
    page.stale = false;
    page.payload = !failed && scripted;
    page.readyState = 'loading';
    const send = (method: string, params: Record<string, unknown>) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ method, params }));
    };
    if (failed) {
      send('Network.requestWillBeSent', {
        requestId: 'R1',
        request: { url: target },
        type: 'Document',
      });
    } else if (url !== 'about:blank') {
      send('Network.requestWillBeSent', { requestId: 'R1', request: { url }, type: 'Document' });
      send('Network.responseReceived', {
        requestId: 'R1',
        type: 'Document',
        response: { url, status: page.status },
      });
    }
    send('Page.frameNavigated', { frame: { id: 'MAIN', url } });
    setTimeout(() => (page.readyState = 'complete'), 30);
  }
}
