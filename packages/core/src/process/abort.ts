import { ToetsError, packageDocsLink } from '../errors.js';

/**
 * What an aborted operation throws: the signal's reason when it is an error of its own, else
 * `RUN_STOPPED` (also for the bare `AbortError` of `controller.abort()` without a reason).
 * Runners abort a target's start when the run is stopped (UI mode Stop, Ctrl+C, a closed
 * window), so this is rarely shown: the stopped test is reported as interrupted instead.
 */
export function abortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error && reason.name !== 'AbortError') return reason;
  return new ToetsError('RUN_STOPPED', 'Stopped before it finished: the run was stopped.', {
    hint: 'A stopped run (UI mode Stop, Ctrl+C, a closed UI window) aborts what is still starting. Nothing to fix unless you did not stop it.',
    docs: packageDocsLink('test', 'devices'),
  });
}

/** Throws {@link abortError} when `signal` is aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

/** Waits `ms`, or rejects with {@link abortError} as soon as `signal` aborts. Never leaks a timer. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * `promise`, or a rejection with {@link abortError} as soon as `signal` aborts. The operation
 * itself is not cancelled: use it for calls that take no signal (a WebDriver session request),
 * and make sure what they wait on is stopped too.
 */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error as Error);
      },
    );
  });
}

/**
 * `promise`, or `fallback` once `ms` passed (the promise keeps running; a rejection after that
 * is ignored, one before it rejects). The timer never outlives the race, so it never keeps a
 * process alive.
 */
export async function withTimeout<T, F>(
  promise: Promise<T>,
  ms: number,
  fallback: F,
): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  promise.catch(() => {});
  try {
    return await Promise.race([
      promise,
      new Promise<F>((resolve) => {
        timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs start steps at once and settles them all, like `Promise.allSettled`, but fails fast:
 * the first step that rejects aborts the signal the others got, so a slow sibling (a
 * WebDriverAgent build, a device boot) stops instead of holding up the error. Aborting
 * `signal` aborts every step. Results keep the steps' order, so callers can clean up what did
 * start.
 */
export async function settleAllOrAbort<T extends readonly unknown[]>(
  signal: AbortSignal | undefined,
  steps: { readonly [K in keyof T]: (signal: AbortSignal) => Promise<T[K]> },
): Promise<{ -readonly [K in keyof T]: PromiseSettledResult<T[K]> }> {
  const local = new AbortController();
  const linked = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
  const results = await Promise.allSettled(
    (steps as readonly ((s: AbortSignal) => Promise<unknown>)[]).map(async (step) => {
      try {
        return await step(linked);
      } catch (error) {
        if (!local.signal.aborted) local.abort(error);
        throw error;
      }
    }),
  );
  return results as { -readonly [K in keyof T]: PromiseSettledResult<T[K]> };
}

/**
 * The first real failure among settled steps: a step's own error wins over the abort errors of
 * the siblings it cancelled. `undefined` when every step fulfilled.
 */
export function firstFailure(results: readonly PromiseSettledResult<unknown>[]): unknown {
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (!rejected.length) return undefined;
  const own = rejected.find(
    (r) => !(r.reason instanceof ToetsError && r.reason.code === 'RUN_STOPPED'),
  );
  return (own ?? rejected[0]!).reason as unknown;
}
