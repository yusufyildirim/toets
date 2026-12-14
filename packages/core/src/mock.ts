import type { RecordedRequest } from './api.js';

/** Request filter shared by `app.network.requests()` and `toHaveRequested()`. */
export interface RequestFilter {
  readonly method?: string;
  /** A string matches by the mock server's URL rules; a RegExp is tested against the full URL. */
  readonly url?: string | RegExp;
}

/**
 * Mock server settings of the `mock` runtime option, handed to the server factory. Handlers are
 * opaque to the core: `@toets/mock` takes MSW request handlers.
 */
export interface MockServerConfig {
  /** Port to listen on. Default: a free port. */
  readonly port?: number;
  /**
   * Interface to listen on, from the runtime option `services.listen`. Default: loopback only
   * (`127.0.0.1` and `::1`).
   */
  readonly host?: string;
  /**
   * Baseline handlers, active in every test. Handlers a test adds with `app.network.use()` are
   * removed after it; these stay.
   */
  readonly handlers?: readonly unknown[];
  /**
   * A request no handler answers: `proxy` (default) forwards it to the real origin, `reject`
   * fails it (`MOCK_UNHANDLED`), which keeps a suite hermetic.
   */
  readonly onUnhandledRequest?: 'proxy' | 'reject';
  /** Max bytes recorded per request or response body (bodies are always forwarded in full). */
  readonly maxRecordedBodyBytes?: number;
}

/** The response of a {@link MockExchange}, as the app received it. */
export interface MockExchangeResponse {
  readonly status: number;
  readonly statusText: string;
  /** Headers as sent to the app (lowercase names, repeated values joined with `, `). */
  readonly headers: Readonly<Record<string, string>>;
  /** Body without `content-encoding` (see `bodyEncoding`); `null` when empty or not recorded. */
  readonly body: string | null;
  readonly bodyEncoding: 'utf8' | 'base64';
  /** The body was longer than the recording limit: `body` is a prefix. */
  readonly bodyTruncated: boolean;
  /** `content-encoding` could not be removed (truncated, or not decodable): `body` is as sent. */
  readonly bodyCompressed: boolean;
}

/**
 * One exchange the mock server saw, with what a report needs beyond {@link RecordedRequest}.
 * `@toets/mock`'s `RecordedMockRequest` satisfies it.
 */
export interface MockExchange extends RecordedRequest {
  /** Unique per server. */
  readonly id: string;
  /** How the request `body` is encoded: UTF-8 text, or base64 for binary bodies. */
  readonly bodyEncoding: 'utf8' | 'base64';
  /** Time from the request until the end of the response; `null` while in flight. */
  readonly durationMs: number | null;
  /** `null` while in flight before headers, and when no response was sent. */
  readonly response: MockExchangeResponse | null;
}

/**
 * An exchange starting (the mock server has read the request) or finishing (the response
 * ended, or the exchange failed). Every `start` is followed by one `finish` with the same `id`,
 * unless the server closes first.
 */
export interface MockExchangeEvent {
  readonly type: 'start' | 'finish';
  readonly exchange: MockExchange;
}

/**
 * What the core needs from the host-side mock server. `@toets/mock`'s `MockServer`
 * satisfies it; the core never imports that package so the dependency stays optional.
 */
export interface MockServerLike {
  /** Base URL handed to the app in the launch payload (`localhost`, see the protocol docs). */
  readonly url: string;
  use(...handlers: readonly unknown[]): void;
  resetHandlers(): void;
  requests(filter?: RequestFilter): readonly RecordedRequest[];
  clearRequests(): void;
  /** Recorded traffic as a HAR 1.2 log, attached to each test's report. */
  toHar?(): unknown;
  /**
   * Calls `listener` as exchanges start and finish, until the returned function is called.
   * Reports (native traces) replay the traffic from it. Listeners must not throw.
   */
  onExchange?(listener: (event: MockExchangeEvent) => void): () => void;
  close(): Promise<void>;
}
