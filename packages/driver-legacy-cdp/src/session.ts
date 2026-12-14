/**
 * The driver's connection to its page, kept open across drops: one {@link CdpConnection} at a
 * time, reopened on demand. Each (re)connect enables the domains the driver listens to and runs
 * the driver's `onConnect` (init scripts), so a new connection looks like the old one.
 *
 * Delivery rules: a command that never left (the socket was already closing) is sent on the next
 * connection. A read (idempotent) whose connection drops after it was sent is sent once more;
 * anything else (a key press, a navigation) fails with `LEGACY_CDP_CONNECTION_LOST`, because
 * whether the page got it is unknown. Once the page reports a crash (`Inspector.targetCrashed`),
 * calls fail with `LEGACY_CDP_PAGE_CRASHED` until `launch` clears it. `close()` cancels a
 * (re)connect in flight and closes any connection it opens.
 */
import { ToetsError, abortError, packageDocsLink, sleep, throwIfAborted } from '@toets/core';
import {
  CdpClosedError,
  CdpCommandError,
  CdpConnectError,
  CdpConnection,
  CdpTimeoutError,
  pageWebSocketUrl,
} from './cdp.js';

/** What the engine supports, detected once per connection. */
export interface EngineFeatures {
  /** Domains `Schema.getDomains` lists; empty when the engine has no `Schema` domain. */
  readonly domains: ReadonlySet<string>;
  /** Modern logging: `Runtime.consoleAPICalled`, `Runtime.exceptionThrown`, `Log.entryAdded` (Chrome 56+). */
  readonly runtimeLogs: boolean;
}

/** Options of {@link PageSession}. */
export interface PageSessionOptions {
  readonly endpoint: string;
  /** Never logged. */
  readonly headers: Readonly<Record<string, string>>;
  readonly log: (message: string) => void;
  /** Subscribes the driver's event handlers on a new connection. */
  readonly listen: (connection: CdpConnection, features: EngineFeatures) => void;
  /** Runs after the domains are enabled on a new connection, before any command. */
  readonly onConnect: (connection: CdpConnection, features: EngineFeatures) => Promise<void>;
  /** How long one connect may keep retrying. Default 15 000 ms. */
  readonly reconnectMs?: number;
  /** Timeout of one command. Default 30 000 ms. */
  readonly commandTimeoutMs?: number;
}

/** Options of {@link PageSession.send}. */
export interface SendOptions {
  /** Safe to send twice: a read. Sent again once when the connection drops. Default false. */
  readonly idempotent?: boolean;
  /**
   * Send on this connection only, never reconnecting: the rest of an action that started there
   * (the `keyUp` of a key press). Fails with `LEGACY_CDP_CONNECTION_LOST` once it closed.
   */
  readonly on?: CdpConnection;
  readonly timeoutMs?: number;
}

/** How often a command that never left is tried on a new connection. */
const UNSENT_ATTEMPTS = 3;

const CONNECTION_DOCS = packageDocsLink('driver-legacy-cdp', 'connection');

/** A reconnecting connection to one page. */
export class PageSession {
  readonly #opts: PageSessionOptions;
  #connection: CdpConnection | null = null;
  #connecting: Promise<CdpConnection> | null = null;
  #features: EngineFeatures = { domains: new Set(), runtimeLogs: false };
  #crashed = false;
  #stopped = false;
  /** Aborted by {@link close}: cancels a (re)connect in flight. */
  readonly #stop = new AbortController();
  #connects = 0;

  constructor(opts: PageSessionOptions) {
    this.#opts = opts;
  }

  /** What the engine supports (after the first connect). */
  get features(): EngineFeatures {
    return this.#features;
  }

  /** Whether the page crashed since the last {@link clearCrash}. */
  get crashed(): boolean {
    return this.#crashed;
  }

  /** Connects (once); later calls reconnect only when the connection dropped. */
  async connect(signal?: AbortSignal): Promise<void> {
    await this.#ready(signal);
  }

  /** The open connection, reconnecting first when it dropped. */
  connection(): Promise<CdpConnection> {
    if (this.#crashed) return Promise.reject(this.#crashError('connect'));
    return this.#ready();
  }

  /** Whether `connection` is the session's open connection, and the page has not crashed. */
  usable(connection: CdpConnection): boolean {
    return !this.#stopped && !this.#crashed && this.#connection === connection && connection.open;
  }

  /**
   * Forgets a crash (`launch`), keeping the connection: navigating the crashed page starts a
   * new renderer. Returns whether the page had crashed.
   */
  clearCrash(): boolean {
    const crashed = this.#crashed;
    this.#crashed = false;
    return crashed;
  }

  /** Sends a command on the current connection, reconnecting first when needed. */
  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    opts: SendOptions = {},
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.#opts.commandTimeoutMs ?? 30_000;
    let resent = false;
    for (let attempt = 1; ; attempt++) {
      if (this.#crashed) throw this.#crashError(method);
      if (this.#stopped) throw stoppedError();
      const connection = opts.on ?? (await this.#ready());
      try {
        return await connection.send<T>(method, params, timeoutMs);
      } catch (error) {
        if (error instanceof CrashedSignal || this.#crashed) throw this.#crashError(method);
        if (error instanceof CdpClosedError) {
          if (this.#stopped) throw stoppedError();
          const retry =
            opts.on === undefined &&
            (error.sent ? opts.idempotent === true && !resent : attempt < UNSENT_ATTEMPTS);
          if (retry) {
            resent ||= error.sent;
            continue;
          }
          throw this.#lostError(method, error, opts.idempotent ? 'read' : 'action');
        }
        if (error instanceof CdpTimeoutError) {
          throw new ToetsError(
            'LEGACY_CDP_TIMEOUT',
            `The page did not answer ${method} in ${timeoutMs} ms.`,
            {
              hint: 'The engine may be busy or hung; check the device. A slow network to a remote browser needs no change: commands wait long.',
              docs: CONNECTION_DOCS,
              cause: error,
            },
          );
        }
        throw error;
      }
    }
  }

  /** Closes the connection for good, and cancels a (re)connect in flight. */
  close(): void {
    this.#stopped = true;
    this.#stop.abort(stoppedError());
    this.#connection?.close();
    this.#connection = null;
  }

  async #ready(signal?: AbortSignal): Promise<CdpConnection> {
    if (this.#stopped) throw stoppedError();
    const current = this.#connection;
    if (current?.open) return current;
    const cancel = signal ? AbortSignal.any([this.#stop.signal, signal]) : this.#stop.signal;
    this.#connecting ??= this.#reconnect(cancel).finally(() => (this.#connecting = null));
    return this.#connecting;
  }

  async #reconnect(signal: AbortSignal): Promise<CdpConnection> {
    const budget = this.#opts.reconnectMs ?? 15_000;
    const deadline = Date.now() + budget;
    let delay = 250;
    let last: unknown;
    for (;;) {
      try {
        const connection = await this.#open(signal);
        if (signal.aborted) {
          connection.close();
          throw abortError(signal);
        }
        this.#connection = connection;
        return connection;
      } catch (error) {
        if (signal.aborted) throw abortError(signal);
        last = error;
        // Wrong credentials or address do not fix themselves.
        if (error instanceof CdpConnectError && (error.status === 401 || error.status === 403))
          break;
        if (error instanceof ToetsError) throw error;
        if (Date.now() + delay > deadline) break;
        await sleep(delay, signal);
        delay = Math.min(delay * 2, 2000);
      }
    }
    const reason = last instanceof Error ? last.message : String(last);
    throw new ToetsError(
      'LEGACY_CDP_CONNECT_FAILED',
      `Could not connect to the browser's DevTools endpoint: ${reason}.`,
      {
        hint:
          last instanceof CdpConnectError && (last.status === 401 || last.status === 403)
            ? 'The endpoint refused the credentials: check `headers`, or the `meta.headers` of the leased device.'
            : 'Check that the browser runs with remote debugging on, that this machine reaches the endpoint, and that no other DevTools client holds the page.',
        docs: CONNECTION_DOCS,
        cause: last,
      },
    );
  }

  /** Opens and sets up a connection; one opened after `signal` aborted is closed again. */
  async #open(signal: AbortSignal): Promise<CdpConnection> {
    const { endpoint, headers } = this.#opts;
    const openOpts = { headers, timeoutMs: 10_000, signal };
    const url = await pageWebSocketUrl(endpoint, openOpts);
    throwIfAborted(signal);
    const connection = await CdpConnection.open(url, openOpts);
    if (signal.aborted) {
      connection.close();
      throw abortError(signal);
    }
    this.#connects++;
    if (this.#connects > 1) this.#opts.log('legacy-cdp: reconnected to the page');
    connection.onClose((code, reason) => {
      if (this.#stopped) return;
      this.#opts.log(
        `legacy-cdp: the DevTools connection closed (${code}${reason ? ` ${reason}` : ''})`,
      );
    });
    connection.on('Inspector.targetCrashed', () => {
      this.#crashed = true;
      this.#opts.log('legacy-cdp: the page crashed');
      connection.failPending(() => new CrashedSignal());
    });
    // Stopping fails the commands in flight at once instead of after their timeout.
    const onAbort = (): void => connection.close();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const features = await detectFeatures(connection);
      throwIfAborted(signal);
      this.#features = features;
      this.#opts.listen(connection, features);
      await enableDomains(connection, features);
      throwIfAborted(signal);
      await this.#opts.onConnect(connection, features);
      throwIfAborted(signal);
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  #crashError(method: string): ToetsError {
    return new ToetsError('LEGACY_CDP_PAGE_CRASHED', `The page crashed (during ${method}).`, {
      hint: 'The engine ran out of memory or hit a bug: check the app logs and the device. The next launch loads the app again.',
      docs: CONNECTION_DOCS,
    });
  }

  #lostError(method: string, error: CdpClosedError, kind: 'read' | 'action'): ToetsError {
    const message = !error.sent
      ? `The DevTools connection closed before ${method} was sent.`
      : kind === 'action'
        ? `The DevTools connection closed during ${method}: whether the page got it is unknown, so toets does not send it again.`
        : `The DevTools connection closed twice during ${method}.`;
    return new ToetsError('LEGACY_CDP_CONNECTION_LOST', message, {
      hint:
        'The connection to the browser dropped (close code ' +
        `${error.closeCode}). Check the network to the device; the next call reconnects.`,
      docs: CONNECTION_DOCS,
      cause: error,
    });
  }
}

/** Rejection of commands in flight when the page crashes. */
class CrashedSignal extends Error {}

function stoppedError(): ToetsError {
  return new ToetsError('LEGACY_CDP_NOT_STARTED', 'The legacy CDP driver is stopped.', {
    hint: 'Call `start()` first (the toets runner does this once per worker).',
    docs: CONNECTION_DOCS,
  });
}

async function detectFeatures(connection: CdpConnection): Promise<EngineFeatures> {
  let domains = new Set<string>();
  try {
    const { domains: list } = await connection.send<{ domains?: Array<{ name?: unknown }> }>(
      'Schema.getDomains',
      {},
      10_000,
    );
    domains = new Set(
      (list ?? []).map((d) => d.name).filter((n): n is string => typeof n === 'string'),
    );
  } catch (error) {
    if (!(error instanceof CdpCommandError)) throw error;
  }
  // `Log` arrived with Chrome 56, together with `Runtime.consoleAPICalled`.
  return { domains, runtimeLogs: domains.has('Log') };
}

async function enableDomains(connection: CdpConnection, features: EngineFeatures): Promise<void> {
  const enable = async (method: string, required = true): Promise<void> => {
    try {
      await connection.send(method, {}, 10_000);
    } catch (error) {
      if (required || !(error instanceof CdpCommandError)) throw error;
    }
  };
  await enable('Page.enable');
  await enable('Runtime.enable');
  await enable('Network.enable');
  await enable('Inspector.enable', false);
  if (features.runtimeLogs) await enable('Log.enable', false);
  else await enable('Console.enable', false);
}
