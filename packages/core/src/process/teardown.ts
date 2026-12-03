import { abortError } from './abort.js';

/** Default time limit of one {@link Teardown} step. */
const STEP_MS = 5_000;

/** Options of {@link boundedStep}. */
export interface BoundedStepOptions {
  /** Time limit of the step; it fails with a timeout error past it. Default: none (`Infinity`). */
  readonly timeoutMs?: number;
  /** Aborts the step: it fails with the abort reason at once. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * Runs one step of a start or a stop within its time limit and `opts.signal`. `fn` gets a
 * signal that aborts when either runs out, so it can stop what it waits on; the step settles
 * with `fn`'s outcome, or rejects as soon as the signal aborts (the abort reason, or an error
 * naming `what` on a timeout) without waiting for `fn` any longer. The timer never outlives
 * the step.
 */
export async function boundedStep<T>(
  what: string,
  fn: (signal: AbortSignal) => Promise<T>,
  opts: BoundedStepOptions = {},
): Promise<T> {
  const limit = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, limit.signal]) : limit.signal;
  if (opts.signal?.aborted) throw abortError(opts.signal);
  const timer =
    opts.timeoutMs === undefined || !Number.isFinite(opts.timeoutMs)
      ? undefined
      : setTimeout(
          () => limit.abort(new Error(`${what} did not finish within ${opts.timeoutMs}ms`)),
          Math.max(0, opts.timeoutMs),
        );
  let onAbort: (() => void) | undefined;
  try {
    const running = Promise.resolve().then(() => fn(signal));
    running.catch(() => {});
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {});
    return await Promise.race([running, aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

interface Step {
  readonly name: string;
  readonly fn: (signal: AbortSignal) => Promise<unknown>;
  readonly timeoutMs: number | undefined;
}

/** Options of {@link Teardown}. */
export interface TeardownOptions {
  /** Time limit of each step that sets none (`Infinity`: the budget only). Default 5000 ms. */
  readonly stepMs?: number;
  /** Receives the failures of steps added after the teardown ran (they run on their own). */
  readonly log?: (message: string) => void;
}

/**
 * What stops everything a start brought up, in one place: a start adds a step for each
 * resource the moment it is up (a server, a log stream, a session), and whoever ends it (the
 * start itself when it fails or is aborted, or `stop()`) runs them. So nothing that started is
 * left out, however far the start got, and every stop step is bounded the same way.
 *
 * - Steps run last added first, each within its own limit ({@link TeardownOptions.stepMs}) and
 *   all within the `signal` given to {@link run} (the teardown budget). A step gets a signal
 *   that aborts when its time is up: then it should do only what is immediate (kill a local
 *   process), as it is no longer waited for.
 * - Once the budget is spent, the remaining steps still start (so a hung device never keeps
 *   a server running), with an aborted signal, and are not waited for.
 * - A step added after the teardown ran (a start that brought something up after its stop)
 *   runs at once.
 */
export class Teardown {
  private steps: Step[] = [];
  private ran = false;

  constructor(private readonly opts: TeardownOptions = {}) {}

  /** Steps not run yet. */
  get size(): number {
    return this.steps.length;
  }

  /** Adds the step that stops a resource that just started (see {@link Teardown}). */
  add(
    name: string,
    fn: (signal: AbortSignal) => Promise<unknown>,
    opts: { readonly timeoutMs?: number } = {},
  ): void {
    const step: Step = { name, fn, timeoutMs: opts.timeoutMs };
    if (!this.ran) {
      this.steps.push(step);
      return;
    }
    void this.runSteps([step], undefined).then((errors) => {
      for (const e of errors) this.opts.log?.(e);
    });
  }

  /**
   * Runs the steps added so far (see {@link Teardown}). Never throws: resolves the failures,
   * one message per step that failed or ran out of time.
   */
  async run(opts: { readonly signal?: AbortSignal } = {}): Promise<string[]> {
    this.ran = true;
    const steps = this.steps.splice(0).reverse();
    return this.runSteps(steps, opts.signal);
  }

  private async runSteps(steps: readonly Step[], budget: AbortSignal | undefined) {
    const errors: string[] = [];
    const late: string[] = [];
    for (const step of steps) {
      if (budget?.aborted) {
        // Out of time: started all the same, with its signal aborted, and never waited for.
        Promise.resolve()
          .then(() => step.fn(budget))
          .catch(() => {});
        late.push(step.name);
        continue;
      }
      try {
        await boundedStep(step.name, step.fn, {
          timeoutMs: step.timeoutMs ?? this.opts.stepMs ?? STEP_MS,
          signal: budget,
        });
      } catch (e) {
        errors.push(`${step.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (late.length) errors.push(`out of time, not waited for: ${late.join(', ')}`);
    return errors;
  }
}
