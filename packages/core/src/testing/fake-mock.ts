import type { RecordedRequest } from '../api.js';
import type {
  MockExchange,
  MockExchangeEvent,
  MockExchangeResponse,
  MockServerLike,
  RequestFilter,
} from '../mock.js';
import { testRegExp } from '../runtime/tree.js';

const EMPTY_RESPONSE: MockExchangeResponse = {
  status: 200,
  statusText: 'OK',
  headers: {},
  body: null,
  bodyEncoding: 'utf8',
  bodyTruncated: false,
  bodyCompressed: false,
};

/** How a {@link FakeMockServer} exchange ends: a response, or a failure without one. */
export type FakeExchangeOutcome =
  | (Partial<MockExchangeResponse> & { readonly error?: undefined })
  | { readonly error: { readonly code: string; readonly message: string } };

/**
 * In-memory stand-in for `@toets/mock`'s server. Tests record requests with
 * {@link FakeMockServer.record} (or {@link FakeMockServer.begin} for one that stays in flight);
 * handlers are stored, not executed. Exchange listeners see both.
 */
export class FakeMockServer implements MockServerLike {
  readonly url = 'http://localhost:9400';
  handlers: unknown[] = [];
  recorded: RecordedRequest[] = [];
  closed = false;
  private readonly listeners = new Set<(event: MockExchangeEvent) => void>();
  private ids = 0;

  use(...handlers: readonly unknown[]): void {
    this.handlers.unshift(...handlers);
  }

  resetHandlers(): void {
    this.handlers = [];
  }

  /** Records a request as if the app had sent it and got its response (or failed) at once. */
  record(req: Partial<RecordedRequest> & { url: string }): void {
    const request: RecordedRequest = {
      method: 'GET',
      headers: {},
      body: null,
      timestamp: Date.now(),
      mocked: true,
      status: 200,
      ...req,
    };
    this.recorded.push(request);
    if (!this.listeners.size) return;
    const exchange = this.exchangeOf(request);
    this.emit({ type: 'start', exchange: { ...exchange, status: null, durationMs: null } });
    this.emit({
      type: 'finish',
      exchange: {
        ...exchange,
        durationMs: 0,
        response:
          request.status === null
            ? null
            : { ...EMPTY_RESPONSE, status: request.status, statusText: '' },
      },
    });
  }

  /**
   * Starts an exchange as if the app had sent the request; it is recorded at once and finishes
   * with `finish(outcome)`: a response (status 200, empty body by default) or an `error`.
   */
  begin(req: Partial<RecordedRequest> & { url: string }): {
    finish(outcome?: FakeExchangeOutcome): void;
  } {
    const started = Date.now();
    const request: RecordedRequest = {
      method: 'GET',
      headers: {},
      body: null,
      timestamp: started,
      mocked: true,
      ...req,
      status: null,
    };
    const index = this.recorded.push(request) - 1;
    const base = this.exchangeOf(request);
    this.emit({ type: 'start', exchange: base });
    let done = false;
    return {
      finish: (outcome = {}) => {
        if (done) return;
        done = true;
        const durationMs = Date.now() - started;
        let exchange: MockExchange;
        if (outcome.error) {
          exchange = { ...base, durationMs, error: outcome.error };
        } else {
          const { error: _none, ...fields } = outcome;
          const response: MockExchangeResponse = { ...EMPTY_RESPONSE, ...fields };
          exchange = { ...base, durationMs, status: response.status, response };
        }
        if (this.recorded[index] === request) {
          this.recorded[index] = {
            ...request,
            status: exchange.status,
            ...(outcome.error ? { error: outcome.error } : {}),
          };
        }
        this.emit({ type: 'finish', exchange });
      },
    };
  }

  onExchange(listener: (event: MockExchangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  requests(filter: RequestFilter = {}): readonly RecordedRequest[] {
    return this.recorded.filter((r) => {
      if (filter.method && r.method.toUpperCase() !== filter.method.toUpperCase()) return false;
      if (filter.url instanceof RegExp) return testRegExp(filter.url, r.url);
      if (typeof filter.url === 'string') return r.url.includes(filter.url);
      return true;
    });
  }

  clearRequests(): void {
    this.recorded = [];
  }

  /** A minimal HAR log of the recorded requests. */
  toHar(): { log: { version: string; entries: { request: { method: string; url: string } }[] } } {
    return {
      log: {
        version: '1.2',
        entries: this.recorded.map((r) => ({ request: { method: r.method, url: r.url } })),
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private exchangeOf(request: RecordedRequest): MockExchange {
    return {
      ...request,
      id: String(++this.ids),
      bodyEncoding: 'utf8',
      durationMs: null,
      response: null,
    };
  }

  private emit(event: MockExchangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
