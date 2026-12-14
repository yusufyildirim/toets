import { rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { test as base, type TestInfo, type TestStepInfo } from '@playwright/test';
import {
  packageDocsLink,
  ToetsError,
  formatFailureDump,
  screenshotPng,
  withTimeout,
  type ActionHooks,
  type App,
  type AppRuntime,
  type KeyboardDefinition,
  type LogEntry,
} from '@toets/core';
import type { ToetsOptions, ToetsProjectConfig } from './config.js';
import { explainForRunner, withExplainedErrors } from './errors.js';
import {
  inspectorActive,
  Mirror,
  mirrorCloseBudget,
  MirrorHost,
  mirrorUnavailable,
  setMirror,
  traceRecords,
  traceRecordsNetwork,
  type TraceOption,
} from './mirror.js';
import { MirrorReplay } from './mirror-replay.js';
import { requiredCapabilities, requiresSkipReason } from './requires.js';
import { attachScreenshot, deviceScreenshotMode, shouldCapture } from './screenshot.js';
import { serialGroupOf } from './serial.js';
import { startVideo } from './video.js';
import { ToetsWorker, workerArtifactsDir } from './worker.js';

/** Lazily started worker state; nothing boots until a test needs it. */
export interface ToetsWorkerHandle {
  readonly ready: boolean;
  get(): Promise<ToetsWorker>;
}

/**
 * Cold worker startup (booting an emulator/simulator, taking the clean snapshot, building
 * WebDriverAgent) can take minutes on CI and must not be cut short by a single test's timeout.
 * Set above WDA's 15-minute build timeout so driver-specific errors surface first.
 */
const COLD_START_TIMEOUT_MS = 20 * 60_000;

/** Upper bound of a worker's teardown (stopping the driver, Appium, logs, the device lease). */
const WORKER_STOP_MAX_MS = 20_000;

/**
 * How long a worker's teardown may take: {@link WORKER_STOP_MAX_MS}, less when Playwright gives
 * worker teardown less (it shares the project `timeout`), with a margin so it ends before
 * Playwright gives up on the worker. Whatever is still running then is left to the process
 * reaper.
 * @internal
 */
export function workerStopBudget(projectTimeout: number): number {
  if (projectTimeout <= 0) return WORKER_STOP_MAX_MS;
  return Math.max(1_000, Math.min(WORKER_STOP_MAX_MS, projectTimeout - 5_000));
}

/** Longest time the failure dump of a timed-out or stopped test may take. */
const FAILURE_DUMP_MAX_MS = 10_000;

/**
 * How long the failure dump may take: unbounded after a test that failed on its own, else
 * {@link FAILURE_DUMP_MAX_MS} or a quarter of the test's timeout when that is shorter (the
 * device may be what stopped answering).
 * @internal
 */
export function failureDumpBudget(testInfo: Pick<TestInfo, 'status' | 'timeout'>): number {
  if (testInfo.status !== 'timedOut') return Infinity;
  if (!(testInfo.timeout > 0)) return FAILURE_DUMP_MAX_MS;
  return Math.max(500, Math.min(FAILURE_DUMP_MAX_MS, Math.round(testInfo.timeout / 4)));
}

/** @internal */
export async function acquireWorker(
  handle: ToetsWorkerHandle,
  testInfo: Pick<TestInfo, 'timeout' | 'setTimeout'>,
): Promise<ToetsWorker> {
  if (handle.ready) return handle.get();
  const originalTimeout = testInfo.timeout;
  const startedAt = Date.now();
  const extend = originalTimeout > 0 && originalTimeout < COLD_START_TIMEOUT_MS;
  if (extend) testInfo.setTimeout(COLD_START_TIMEOUT_MS);
  try {
    return await handle.get();
  } finally {
    if (extend) testInfo.setTimeout(Date.now() - startedAt + originalTimeout);
  }
}

export interface ToetsTestFixtures {
  /** The app under test on this project's platform. Serial blocks share one instance. */
  app: App;
  /**
   * App-drawn keyboards (`defineKeyboard`) that `fill` and `app.keyboard` type on. Set in
   * `defineConfig({ keyboards })`, per project (`platforms.web({ keyboards })`) or per file
   * (`test.use({ keyboards })`); each level replaces the one above.
   */
  keyboards: readonly KeyboardDefinition[] | undefined;
  /** @internal Skips tests whose `requires()` capabilities the platform lacks. */
  _toetsRequires: void;
}

export interface ToetsWorkerFixtures {
  /** @internal Project config set by `platforms.*()`; do not set it by hand. */
  toets: ToetsProjectConfig | undefined;
  /** @internal */
  _toetsWorker: ToetsWorkerHandle;
  /** @internal The worker's mirror page browser (native traces), started on first use. */
  _toetsMirror: MirrorHost;
}

const debug = (workerIndex: number) => (message: string) => {
  if (process.env.TOETS_DEBUG) process.stderr.write(`[toets w${workerIndex}] ${message}\n`);
};

function notAToetsProject(project: string): ToetsError {
  return new ToetsError('NOT_A_TOETS_PROJECT', `Project "${project}" is not a toets project.`, {
    hint: 'Create projects with platforms.web() / platforms.androidTV() / platforms.tvOS() in defineConfig from @toets/test.',
    docs: packageDocsLink('test', 'config'),
  });
}

/**
 * Turns every action into a boxed `test.step`, with optional per-step artifacts. With a mirror
 * page (a native trace), the screen after each top-level toets action is shown on it: actions
 * toets runs inside another (the keys of a `fill`, the presses of `pressUntilFocused`) show their
 * parent's. Depth counts toets actions only: actions in a `test.step` each show their own.
 */
function stepHooks(
  runtime: AppRuntime,
  testInfo: TestInfo,
  options: ToetsOptions,
  mirror: Mirror | undefined,
): ActionHooks {
  const overrides = new Set<string>();
  let artifacts = 0;
  let depth = 0;
  /**
   * Attaches to the step itself (not the test), so UI mode, the trace viewer and the HTML report
   * show it on the action it belongs to. From a file, not a body: bodies travel inline through
   * UI mode's live trace.
   */
  const attachToStep = async (
    step: TestStepInfo,
    name: string,
    contentType: string,
    ext: string,
    body: string | Uint8Array,
  ): Promise<void> => {
    const path = testInfo.outputPath(`.toets-step-${++artifacts}${ext}`);
    try {
      await writeFile(path, body);
      await step.attach(name, { path, contentType });
    } finally {
      await rm(path, { force: true });
    }
  };
  return {
    step: (info, run) =>
      base.step(
        info.title,
        async (step) => {
          if (info.override && !overrides.has(info.override.key)) {
            overrides.add(info.override.key);
            testInfo.annotations.push({
              type: 'toets:key-override',
              description: `${info.override.key} = ${info.override.performedAs}`,
            });
          }
          const showScreen = mirror && depth === 0 ? mirror : undefined;
          depth++;
          let result: Awaited<ReturnType<typeof run>>;
          try {
            result = await withExplainedErrors(run);
          } catch (e) {
            depth--;
            // The screen the action failed on.
            await showScreen?.sync('failure');
            throw e;
          }
          depth--;
          const shown = (await showScreen?.sync('step')) ?? null;
          const summary = info.summary?.();
          if (summary) step.annotations.push({ type: 'toets', description: summary });
          if (options.steps?.screenshot) {
            const png = shown ?? screenshotPng(await runtime.app.screenshot());
            await attachToStep(step, 'screenshot', 'image/png', '.png', png);
          }
          if (options.steps?.snapshot) {
            const snapshot = await runtime.app.snapshot();
            await attachToStep(step, 'snapshot', 'text/yaml', '.yaml', snapshot);
          }
          return result;
        },
        { box: true },
      ),
  };
}

const formatLogs = (logs: readonly LogEntry[]): string =>
  logs
    .map((l) => `${new Date(l.timestamp).toISOString()} ${l.level} [${l.source}] ${l.message}`)
    .join('\n') + '\n';

/**
 * The failure dump and screenshot as files in the test's output dir, so the console reporter
 * prints their paths (it truncates inline text) and agents can read them from `test-results/`.
 */
async function attachFailure(
  runtime: AppRuntime,
  testInfo: TestInfo,
  warn: (message: string) => void,
): Promise<Uint8Array | null> {
  const budget = failureDumpBudget(testInfo);
  const dumping = runtime.failureDump();
  const dump = Number.isFinite(budget) ? await withTimeout(dumping, budget, null) : await dumping;
  if (!dump) {
    dumping.catch(() => {});
    warn(`toets: the failure dump did not finish within ${budget}ms and was left out`);
    return null;
  }
  const dumpPath = testInfo.outputPath('toets-failure.md');
  await writeFile(dumpPath, formatFailureDump(dump));
  await testInfo.attach('toets-failure', { path: dumpPath, contentType: 'text/markdown' });
  if (dump.screenshot?.length) {
    const pngPath = testInfo.outputPath('toets-screenshot.png');
    await writeFile(pngPath, dump.screenshot);
    await testInfo.attach('toets-screenshot', { path: pngPath, contentType: 'image/png' });
  }
  return dump.screenshot?.length ? dump.screenshot : null;
}

/** Longest the end-of-test screenshot of a passing test may take. */
const SCREENSHOT_MAX_MS = 10_000;

/**
 * Playwright's `screenshot` option on a device project, from the device (see `./screenshot.ts`):
 * a failed test reuses the failure dump's screenshot, a passing one takes one. Like video, it
 * never fails the test: a screenshot that can not be taken is a `warning`.
 */
async function attachDeviceScreenshot(
  runtime: AppRuntime,
  testInfo: TestInfo,
  failurePng: Uint8Array | null,
  failed: boolean,
  warn: (message: string) => void,
): Promise<void> {
  try {
    let png = failurePng;
    if (!png && !failed) {
      png = await withTimeout(runtime.driver.screenshot(), SCREENSHOT_MAX_MS, null);
      if (!png) throw new Error(`it took longer than ${SCREENSHOT_MAX_MS}ms`);
    }
    // A failure without the dump's screenshot already has a warning about the dump.
    if (png) await attachScreenshot(png, testInfo);
  } catch (e) {
    warn(`screenshot: the device screenshot could not be taken: ${firstLine(e)}`);
  }
}

const firstLine = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? '';

/** The test's mock server traffic as `toets-network.har` (HAR 1.2), when there was any. */
async function attachNetwork(runtime: AppRuntime, testInfo: TestInfo): Promise<void> {
  const mock = runtime.mock;
  if (!mock?.requests().length) return;
  const body = mock.toHar ? mock.toHar() : { requests: mock.requests() };
  await testInfo.attach(mock.toHar ? 'toets-network.har' : 'toets-requests', {
    body: JSON.stringify(body, null, 2),
    contentType: 'application/json',
  });
}

/** Longest the failure screen of a failed test may take to reach the mirror page. */
const MIRROR_FAILURE_MAX_MS = 10_000;

/**
 * The test's mirror page, when Playwright records a trace of a test whose app is not in a
 * Playwright page (devices, browsers driven over CDP; see `mirror.ts`).
 * Chromium that can not start leaves the trace without one and adds a `warning`. A test that
 * continues a serial group starts on the screen the previous test left, so that is shown at
 * once; any other test starts with a black page until its first action (`launch`).
 */
async function openMirror(
  host: MirrorHost,
  runtime: AppRuntime,
  opts: {
    readonly trace: TraceOption;
    readonly testIdAttribute: string;
    readonly contextOptions: object | undefined;
    readonly testInfo: TestInfo;
    readonly continued: boolean;
    readonly warn: (message: string) => void;
  },
): Promise<Mirror | undefined> {
  const { platform, ownsPlaywrightPage } = runtime.driver;
  // Traces of a Playwright page record that page itself.
  if (ownsPlaywrightPage) return undefined;
  if (!traceRecords(opts.trace, opts.testInfo) || inspectorActive()) return undefined;
  try {
    const replay = new MirrorReplay(traceRecordsNetwork(opts.trace), opts.warn);
    const page = await host.open(platform, Object.keys(opts.contextOptions ?? {}), replay);
    const mirror = new Mirror(
      page,
      runtime,
      opts.testIdAttribute,
      opts.warn,
      () => opts.testInfo.errors.length,
    );
    if (opts.continued) await mirror.sync('step');
    return mirror;
  } catch (e) {
    opts.warn(mirrorUnavailable(e));
    return undefined;
  }
}

/**
 * The toets test function: Playwright's `test` with the `app` fixture.
 *
 * ```ts
 * test('opens details', async ({ app }) => {
 *   await app.launch();
 *   await app.focus.pressUntilFocused(Key.RIGHT, app.getByTestId('card_1'));
 *   await app.remote.press(Key.SELECT);
 *   await expect(app.getByTestId('details')).toBeVisible();
 * });
 * ```
 */
export const test = base.extend<ToetsTestFixtures, ToetsWorkerFixtures>({
  toets: [undefined, { option: true, scope: 'worker' }],
  keyboards: [undefined, { option: true }],

  _toetsWorker: [
    async ({ toets, headless }, use, workerInfo) => {
      const log = debug(workerInfo.workerIndex);
      const state: { started: Promise<ToetsWorker> | null; ready: boolean } = {
        started: null,
        ready: false,
      };
      // Aborted when the worker is torn down while still starting (UI mode Stop, Ctrl+C, a
      // closed window): the device boot, WebDriverAgent build and Appium start stop at once.
      const abort = new AbortController();
      const budget = workerStopBudget(workerInfo.project.timeout);
      await use({
        get ready() {
          return state.ready;
        },
        get: () => {
          if (!toets)
            return Promise.reject(explainForRunner(notAToetsProject(workerInfo.project.name)));
          state.started ??= withExplainedErrors(() =>
            ToetsWorker.start(toets, {
              workerIndex: workerInfo.workerIndex,
              parallelIndex: workerInfo.parallelIndex,
              configDir: workerInfo.config.configFile
                ? dirname(workerInfo.config.configFile)
                : process.cwd(),
              artifactsDir: workerArtifactsDir(
                workerInfo.project.outputDir,
                workerInfo.workerIndex,
              ),
              headless,
              log,
              signal: abort.signal,
              stopTimeoutMs: budget,
            }),
          ).then((worker) => {
            state.ready = true;
            return worker;
          });
          return state.started;
        },
      });
      const deadline = Date.now() + budget;
      if (state.started && !state.ready) {
        log('stopping a worker that is still starting');
        abort.abort();
      }
      const started = state.started?.catch(() => null) ?? Promise.resolve(null);
      const worker = await withTimeout(started, budget, null);
      if (worker) {
        await worker.stop(log, { timeoutMs: Math.max(1_000, deadline - Date.now()) });
      } else {
        // A start that finishes after all is stopped then, not left running (if the worker
        // exits first, the process reaper stops what it started).
        void started.then((late) => late?.stop(log, { timeoutMs: budget })).catch(() => {});
      }
    },
    { scope: 'worker', box: true },
  ],

  _toetsRequires: [
    async ({ _toetsWorker }, use, testInfo) => {
      const required = requiredCapabilities(testInfo.annotations);
      if (required.length) {
        const worker = await acquireWorker(_toetsWorker, testInfo);
        const have = worker.runtime.declaredCapabilities;
        const missing = required.filter((c) => !have.has(c));
        const { sdk, mock } = worker.config.options;
        testInfo.skip(
          missing.length > 0,
          requiresSkipReason(missing, worker.config.platform, { sdk: !!sdk, mock: !!mock }),
        );
      }
      await use();
    },
    { auto: true, box: true },
  ],

  _toetsMirror: [
    async ({ playwright }, use) => {
      const host = new MirrorHost(playwright);
      await use(host);
      await host.close();
    },
    { scope: 'worker', box: true },
  ],

  app: [
    async (
      {
        _toetsWorker,
        _toetsMirror,
        keyboards,
        video,
        trace,
        screenshot,
        testIdAttribute,
        contextOptions,
      },
      use,
      testInfo,
    ) => {
      const worker = await acquireWorker(_toetsWorker, testInfo);
      const runtime = worker.runtime;
      const options = worker.config.options;

      const group = serialGroupOf(testInfo);
      const continued = group !== null && group === worker.lastGroup;
      if (!continued) {
        await runtime.isolate();
      } else {
        // Same serial group: keep the app, its SDK session and mock handlers.
        runtime.mock?.clearRequests();
      }
      worker.lastGroup = group;

      /** Report artifacts that could not be made: a `warning` annotation, never a failure. */
      const warn = (description: string) => {
        debug(testInfo.workerIndex)(description);
        testInfo.annotations.push({ type: 'warning', description });
      };
      // Playwright's `video` option, with Playwright's modes, on every platform with `video`.
      const driver = runtime.driver;
      const recording = runtime.capabilities.has('video')
        ? await startVideo(driver, video, testInfo, warn)
        : undefined;
      let mirror: Mirror | undefined;
      try {
        mirror = await openMirror(_toetsMirror, runtime, {
          trace,
          testIdAttribute,
          contextOptions,
          testInfo,
          continued,
          warn,
        });
        setMirror(testInfo, mirror);
        runtime.setKeyboards(keyboards);
        runtime.setHooks(stepHooks(runtime, testInfo, options, mirror));
        try {
          await use(runtime.app);
        } finally {
          runtime.setHooks(undefined);
          runtime.setKeyboards(undefined);
        }

        // A stopped run (UI mode Stop, Ctrl+C) is not a failure: no device round trips for a
        // dump. Its video follows Playwright's modes (`retain-on-failure` keeps it).
        const failed =
          testInfo.status !== testInfo.expectedStatus && testInfo.status !== 'interrupted';
        if (failed && mirror) {
          // The trace ends on the screen the test failed on.
          await mirror.syncFailure(Math.min(failureDumpBudget(testInfo), MIRROR_FAILURE_MAX_MS));
        }
        setMirror(testInfo, undefined);
        await mirror?.close(mirrorCloseBudget(testInfo));
        const failurePng = failed ? await attachFailure(runtime, testInfo, warn) : null;
        // Playwright's `screenshot`, from the device: a Playwright page keeps Playwright's own.
        const shotMode = driver.ownsPlaywrightPage
          ? 'off'
          : deviceScreenshotMode(worker.config.screenshot, screenshot);
        if (shouldCapture(shotMode, testInfo)) {
          await attachDeviceScreenshot(runtime, testInfo, failurePng, failed, warn);
        }
        const logs = await runtime.takeLogs();
        if (logs.length)
          await testInfo.attach('toets-logs', {
            body: formatLogs(logs),
            contentType: 'text/plain',
          });
        await attachNetwork(runtime, testInfo);
      } finally {
        setMirror(testInfo, undefined);
        await mirror?.close(mirrorCloseBudget(testInfo));
        await recording?.finish(testInfo);
      }
    },
    { box: true },
  ],
});
