import { existsSync, readFileSync } from 'node:fs';
import {
  expect as baseExpect,
  test as base,
  type ExpectMatcherState,
  type TestInfo,
} from '@playwright/test';
import type { MediaState } from '@toets/protocol';
import {
  appRuntime,
  packageDocsLink,
  ToetsError,
  isLocator,
  keyboardMatchers as km,
  locatorMatchers as lm,
  mediaMatchers as mm,
  networkMatchers as nm,
  normalizeTextSnapshot,
  screenshotPng,
  toMatchTextSnapshot as matchInline,
  type App,
  type Keyboard,
  type Locator,
  type MatchContext,
  type MatchResult,
  type Media,
  type Network,
  type RequestFilter,
} from '@toets/core';
import { withExplainedErrors } from './errors.js';
import { mirrorOf, type AssertionSubject } from './mirror.js';

/** Every toets matcher accepts a per-call timeout (ms); the default is `expect.timeout`. */
export interface TimeoutOption {
  readonly timeout?: number;
}

export interface TextSnapshotOptions extends TimeoutOption {
  /** Baseline file name, per project (platform). Default: derived from the test title. */
  readonly name?: string;
}

export interface ScreenshotAssertionOptions extends TimeoutOption {
  /** Baseline file name, per project (platform). Default: derived from the test title. */
  readonly name?: string;
  /** Regions painted over before comparing: video surfaces, clocks, spinners. */
  readonly mask?: readonly Locator[];
  /** Allowed number of differing pixels. */
  readonly maxDiffPixels?: number;
  /** Allowed ratio of differing pixels, 0 to 1. */
  readonly maxDiffPixelRatio?: number;
  /** Per-pixel color distance tolerance, 0 to 1. Default 0.2. */
  readonly threshold?: number;
}

const ctx = (state: ExpectMatcherState, opts?: TimeoutOption): MatchContext => ({
  isNot: state.isNot,
  timeoutMs: opts?.timeout ?? state.timeout,
});

const counters = new WeakMap<TestInfo, Map<string, number>>();

/** `<test title>-<n>.<ext>`, numbered per test and extension, like Playwright's own names. */
function defaultName(testInfo: TestInfo, ext: string): string {
  const perTest = counters.get(testInfo) ?? new Map<string, number>();
  counters.set(testInfo, perTest);
  const n = (perTest.get(ext) ?? 0) + 1;
  perTest.set(ext, n);
  const slug = testInfo.titlePath
    .slice(1)
    .join(' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100);
  return `${slug || 'snapshot'}-${n}.${ext}`;
}

function notSupported(name: string): ToetsError {
  return new ToetsError('NEGATION_UNSUPPORTED', `${name}() cannot be negated.`, {
    hint: 'Assert the expected state instead.',
    docs: packageDocsLink('core', 'assertions'),
  });
}

function assertSnapshotSubject(name: string, subject: unknown): asserts subject is App | Locator {
  if (!isLocator(subject) && !appRuntime(subject)) {
    throw new ToetsError('INVALID_SUBJECT', `${name}() expects the app or a toets Locator.`, {
      hint: `e.g. await expect(app).${name}() or await expect(app.getByTestId('rail')).${name}()`,
      docs: packageDocsLink('core', 'assertions'),
    });
  }
}

async function failFrom(name: string, run: () => void): Promise<MatchResult> {
  try {
    run();
    return { pass: true, name, message: () => `${name} passed` };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { pass: false, name, message: () => message };
  }
}

/**
 * Text snapshot assertion. With a string, compares inline (indentation ignored). Without one,
 * compares to a per-platform baseline file, written on first run or with `--update-snapshots`.
 */
async function toMatchTextSnapshot(
  this: ExpectMatcherState,
  subject: App | Locator,
  expected?: string | TextSnapshotOptions,
  opts?: TimeoutOption,
): Promise<MatchResult> {
  assertSnapshotSubject('toMatchTextSnapshot', subject);
  if (typeof expected === 'string') return matchInline(ctx(this, opts), subject, expected);
  if (this.isNot) throw notSupported('toMatchTextSnapshot');
  const testInfo = base.info();
  const name = expected?.name ?? defaultName(testInfo, 'yml');
  const path = testInfo.snapshotPath(name);
  let actual: string;
  if (existsSync(path)) {
    const result = await matchInline(ctx(this, expected), subject, readFileSync(path, 'utf8'));
    if (result.pass) return result;
    actual = typeof result.actual === 'string' ? result.actual : await subject.snapshot();
  } else {
    actual = normalizeTextSnapshot(await subject.snapshot());
  }
  // Playwright owns writing, updating and attaching baselines.
  return failFrom('toMatchTextSnapshot', () => baseExpect(`${actual}\n`).toMatchSnapshot(name));
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Screenshot assertion against a per-platform baseline. Waits for two identical consecutive
 * screenshots (after masking) before comparing with Playwright's image comparator.
 */
async function toMatchScreenshot(
  this: ExpectMatcherState,
  subject: App | Locator,
  opts: ScreenshotAssertionOptions = {},
): Promise<MatchResult> {
  assertSnapshotSubject('toMatchScreenshot', subject);
  if (this.isNot) throw notSupported('toMatchScreenshot');
  const timeout = opts.timeout ?? this.timeout;
  const shoot = async () =>
    screenshotPng(await subject.screenshot(opts.mask ? { mask: opts.mask } : undefined));
  const deadline = performance.now() + timeout;
  let previous = await shoot();
  let current = previous;
  for (;;) {
    await new Promise((r) => setTimeout(r, 100));
    current = await shoot();
    if (sameBytes(previous, current)) break;
    if (performance.now() > deadline) {
      return {
        pass: false,
        name: 'toMatchScreenshot',
        message: () =>
          `expect(${isLocator(subject) ? 'locator' : 'app'}).toMatchScreenshot() failed\n\nThe screen kept changing for ${timeout}ms, so no stable screenshot could be taken.\nHint: mask moving regions (video, clocks, spinners) with { mask: [locator] }.`,
      };
    }
    previous = current;
  }
  const testInfo = base.info();
  const name = opts.name ?? defaultName(testInfo, 'png');
  const compare = {
    name,
    ...(opts.maxDiffPixels === undefined ? {} : { maxDiffPixels: opts.maxDiffPixels }),
    ...(opts.maxDiffPixelRatio === undefined ? {} : { maxDiffPixelRatio: opts.maxDiffPixelRatio }),
    ...(opts.threshold === undefined ? {} : { threshold: opts.threshold }),
  };
  return failFrom('toMatchScreenshot', () =>
    baseExpect(Buffer.from(current)).toMatchSnapshot(compare),
  );
}

/** The toets matchers, typed per subject: locators, `app`, `app.media`, `app.network`. */
export const toetsMatchers = {
  toBeVisible(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toBeVisible(ctx(this, opts), locator);
  },
  toBeInViewport(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toBeInViewport(ctx(this, opts), locator);
  },
  toBeFocused(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toBeFocused(ctx(this, opts), locator);
  },
  toHaveFocusWithin(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toHaveFocusWithin(ctx(this, opts), locator);
  },
  toBeEnabled(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toBeEnabled(ctx(this, opts), locator);
  },
  toBeDisabled(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toBeDisabled(ctx(this, opts), locator);
  },
  toBeSelected(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toBeSelected(ctx(this, opts), locator);
  },
  toBeBusy(this: ExpectMatcherState, locator: Locator, opts?: TimeoutOption) {
    return lm.toBeBusy(ctx(this, opts), locator);
  },
  toHaveText(
    this: ExpectMatcherState,
    locator: Locator,
    expected: string | RegExp,
    opts?: TimeoutOption,
  ) {
    return lm.toHaveText(ctx(this, opts), locator, expected);
  },
  toContainText(
    this: ExpectMatcherState,
    locator: Locator,
    expected: string | RegExp,
    opts?: TimeoutOption,
  ) {
    return lm.toContainText(ctx(this, opts), locator, expected);
  },
  toHaveCount(this: ExpectMatcherState, locator: Locator, count: number, opts?: TimeoutOption) {
    return lm.toHaveCount(ctx(this, opts), locator, count);
  },
  /** Value of a system text field. Others: `NOT_EDITABLE`; password fields: `SECURE_FIELD`. */
  toHaveValue(
    this: ExpectMatcherState,
    locator: Locator,
    expected: string | RegExp,
    opts?: TimeoutOption,
  ) {
    return lm.toHaveValue(ctx(this, opts), locator, expected);
  },
  /** `app.keyboard`: system text entry is active, or a declared keyboard is on screen. */
  toBeOpen(this: ExpectMatcherState, keyboard: Keyboard, opts?: TimeoutOption) {
    return km.toBeOpen(ctx(this, opts), keyboard);
  },
  toMatchTextSnapshot,
  toMatchScreenshot,
  toBePlaying(this: ExpectMatcherState, media: Media, opts?: TimeoutOption) {
    return mm.toBePlaying(ctx(this, opts), media);
  },
  toBePaused(this: ExpectMatcherState, media: Media, opts?: TimeoutOption) {
    return mm.toBePaused(ctx(this, opts), media);
  },
  toHaveMediaState(
    this: ExpectMatcherState,
    media: Media,
    state: MediaState,
    opts?: TimeoutOption,
  ) {
    return mm.toHaveMediaState(ctx(this, opts), media, state);
  },
  /** Position within `tolerance` seconds (default 1) of `seconds`. */
  toHavePosition(
    this: ExpectMatcherState,
    media: Media,
    seconds: number,
    opts?: TimeoutOption & { tolerance?: number },
  ) {
    return mm.toHavePosition(ctx(this, opts), media, seconds, opts);
  },
  /** At least one recorded request matching `filter`, or exactly `times`. */
  toHaveRequested(
    this: ExpectMatcherState,
    network: Network,
    filter: RequestFilter,
    opts?: TimeoutOption & { times?: number },
  ) {
    return nm.toHaveRequested(ctx(this, opts), network, filter, opts);
  },
};

/**
 * What each matcher's result rests on, when not the UI tree it read: a native trace shows a
 * fresh screenshot for pixels and media state even when the tree is unchanged (the OS keyboard
 * can be on screen without changing the SDK's tree), and a passed network assertion snapshots
 * the screen already shown (see `Mirror.syncAssertion`).
 */
const SUBJECTS: Partial<Record<keyof typeof toetsMatchers, AssertionSubject>> = {
  toMatchScreenshot: 'pixels',
  toBePlaying: 'pixels',
  toBePaused: 'pixels',
  toHaveMediaState: 'pixels',
  toHavePosition: 'pixels',
  toBeOpen: 'pixels',
  toHaveRequested: 'none',
};

/**
 * Playwright's `expect` with the toets matchers. Every toets matcher retries until it passes or
 * `expect.timeout` elapses, waiting for app idle first when the SDK provides it.
 */
export const expect = baseExpect.extend(explainingErrors(toetsMatchers));

/** The running test, or `null` outside one (a matcher used in a plain script). */
function currentTest(): TestInfo | null {
  try {
    return base.info();
  } catch {
    return null;
  }
}

/**
 * The same matchers, with `ToetsError`s they throw explained for Playwright's output. In a
 * native trace, each one shows the screen it saw on the mirror page once it is done, passed or
 * failed, so its `Expect` step has its own snapshot (see `Mirror.syncAssertion`).
 */
function explainingErrors<T extends Record<string, (...args: never[]) => Promise<MatchResult>>>(
  matchers: T,
): T {
  const out: Record<string, unknown> = {};
  for (const [name, matcher] of Object.entries(matchers)) {
    const subject = SUBJECTS[name as keyof typeof toetsMatchers] ?? 'tree';
    out[name] = async function (this: ExpectMatcherState, ...args: never[]) {
      const mirror = mirrorOf(currentTest());
      const mark = mirror?.mark() ?? 0;
      let result: MatchResult;
      try {
        result = await withExplainedErrors(() => matcher.apply(this, args));
      } catch (e) {
        await mirror?.syncAssertion({ mark, failed: true, subject });
        throw e;
      }
      await mirror?.syncAssertion({ mark, failed: result.pass === this.isNot, subject });
      return result;
    };
  }
  return out as T;
}
