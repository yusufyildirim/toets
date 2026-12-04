import {
  DeviceJournal,
  Teardown,
  abortable,
  abortError,
  boundedStep,
  evaluateChain,
  firstFailure,
  settleAllOrAbort,
  throwIfAborted,
  focusedIn,
  installAppIfChanged,
  leaseEnvironment,
  type Capability,
  type Driver,
  type DriverCreateContext,
  type DriverStartOptions,
  type DriverStopOptions,
  type DriverDeepLinks,
  type DriverLaunchOptions,
  type DriverTextInput,
  type ElementRef,
  type ElementSnapshot,
  type Key,
  type LogEntry,
  type PlatformEvent,
  type PressOptions,
  type SelectorChain,
  type UITree,
} from '@toets/core';
import { encodeLaunchPayloadParam, LAUNCH_PARAM, type LaunchPayload } from '@toets/protocol';
import { join } from 'node:path';
import { Adb, type LaunchTarget } from './adb.js';
import {
  externalAppiumServer,
  freePort,
  startAppiumServer,
  type AppiumServer,
  type StartAppiumOptions,
} from './appium.js';
import { nodeCommandRunner, type CommandRunner } from './command.js';
import { intentArgs, translateAndroidDeepLink, type AndroidIntent } from './deep-link.js';
import { DOCS, androidError } from './errors.js';
import { KeyHolder } from './key-hold.js';
import { ANDROID_KEYCODES, REMOTE_PROFILE_CAPABILITIES, keySource, keySupported } from './keys.js';
import { LogcatCollector } from './logcat.js';
import { parseAppConfig, type AndroidTvAppConfig, type AndroidTvDriverOptions } from './options.js';
import { findByRef, parsePageSource } from './page-source.js';
import { cropPng } from './png.js';
import { ScreenRecorder } from './recorder.js';
import { resolveAndroidSdk } from './sdk.js';

/**
 * The part of a WebdriverIO `Browser` the driver uses. Narrow on purpose: everything else
 * (launch, reset, logs, video, long press) goes through adb, which is faster and testable.
 */
export interface AppiumSession {
  getPageSource(): Promise<string>;
  takeScreenshot(): Promise<string>;
  execute(script: string, ...args: unknown[]): Promise<unknown>;
  updateSettings(settings: Record<string, unknown>): Promise<unknown>;
  deleteSession(): Promise<unknown>;
  /** W3C Find Element; returns the element reference object. */
  findElement(using: string, value: string): Promise<Record<string, string>>;
  elementClear(elementId: string): Promise<unknown>;
  elementSendKeys(elementId: string, text: string): Promise<unknown>;
}

/** W3C element reference key. */
const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
const KEYCODE_DEL = 67;

/** Seams for unit tests. Production code uses the defaults. */
export interface AndroidTvDriverDeps {
  readonly runner?: CommandRunner;
  readonly env?: NodeJS.ProcessEnv;
  readonly startServer?: (opts: StartAppiumOptions) => Promise<AppiumServer>;
  readonly createSession?: (
    server: AppiumServer,
    capabilities: Record<string, unknown>,
  ) => Promise<AppiumSession>;
  /** Where install records and the device journal are kept. Default: `toetsStateDir()`. */
  readonly stateDir?: string;
}

/**
 * UiAutomator2 settings applied to every session. `waitForIdleTimeout: 0` stops UiAutomator
 * from waiting for the UI to idle before each command (toets retries in the core instead, and
 * TV screens with video or animations may never idle); invisible elements are included so
 * `visible: false` can be reported instead of the element vanishing.
 */
export const DEFAULT_UIA2_SETTINGS: Readonly<Record<string, unknown>> = {
  waitForIdleTimeout: 0,
  allowInvisibleElements: true,
  ignoreUnimportantViews: false,
};

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Time limit of each step of `stop()` that talks to the device or the Appium server. */
const STOP_STEP_MS = 5_000;
/** How long `stop()` waits for an aborted start to clean up after itself. */
const ABORTED_START_MS = 5_000;

/** Journal entries: device changes a stopped worker may leave behind (see `DeviceJournal`). */
const NETWORK_OFF = 'network-off';
const SCREENRECORD = 'screenrecord';
const REVERSE = 'reverse';

/**
 * The Android TV / Fire TV driver: Appium UiAutomator2 for UI state and key presses, adb for
 * app lifecycle, port reversing, logs, video and key holds. One instance per worker and device.
 */
export class AndroidTvDriver implements Driver {
  readonly platform = 'android-tv' as const;
  readonly capabilities: ReadonlySet<Capability>;
  readonly adb: Adb;
  readonly app: AndroidTvAppConfig;

  private readonly runner: CommandRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logcat: LogcatCollector | undefined;
  private readonly recorder: ScreenRecorder;
  private readonly keyHolder: KeyHolder;
  private readonly reversedPorts = new Set<number>();
  private readonly driverLogs: LogEntry[] = [];
  /** What the latest `tree` (and so `query` and `focused`) read. */
  private latestTree: UITree | null = null;
  private readonly journal: DeviceJournal;
  private launchTarget: LaunchTarget | undefined;
  private session: AppiumSession | undefined;
  private started: Promise<void> | undefined;
  /** Aborts the start in flight (`stop()` during `start()`). */
  private starting: AbortController | undefined;
  private stopping: Promise<void> | undefined;
  /** Stops what the current start brought up (see `Teardown`). */
  private teardown: Teardown | undefined;

  constructor(
    private readonly options: AndroidTvDriverOptions,
    private readonly ctx: DriverCreateContext,
    serial: string,
    adbPath: string,
    private readonly deps: AndroidTvDriverDeps = {},
  ) {
    this.runner = deps.runner ?? nodeCommandRunner;
    this.env = deps.env ?? process.env;
    this.app = parseAppConfig(ctx.app, ctx.configDir);
    this.adb = new Adb(this.runner, adbPath, serial, this.env);
    this.capabilities = new Set<Capability>([
      ...REMOTE_PROFILE_CAPABILITIES[options.remote ?? 'android-tv'],
      'key.longpress',
      'screenshot.element',
      'video',
      'platform.events',
      'text.input',
      'deeplink.launch',
      'deeplink.open',
      ...(options.logcat === false ? [] : (['logs'] as const)),
    ]);
    this.logcat =
      options.logcat === false
        ? undefined
        : new LogcatCollector(this.adb, {
            scope: options.logcat ?? 'app',
            packageName: this.app.package,
          });
    this.recorder = new ScreenRecorder(this.adb, {
      outputDir: ctx.artifactsDir,
      runner: this.runner,
      log: (m) => this.note('info', m),
      ...(options.recording?.bitRate ? { bitRate: options.recording.bitRate } : {}),
      ...(options.recording?.ffmpeg ? { ffmpeg: options.recording.ffmpeg } : {}),
    });
    this.keyHolder = new KeyHolder(this.adb);
    this.journal = new DeviceJournal(`android-tv:${serial}`, deps.stateDir);
  }

  get serial(): string {
    return this.adb.serial;
  }

  /**
   * Prepares the device and starts Appium at once, then opens the session. Aborting
   * `opts.signal`, or calling {@link stop}, stops whatever is still starting; a failed start
   * cleans up after itself. Everything that comes up is registered in a `Teardown` at once, so
   * a stop finds it however far the start got.
   */
  start(opts: DriverStartOptions = {}): Promise<void> {
    this.started ??= (async () => {
      const abort = new AbortController();
      this.starting = abort;
      const teardown = new Teardown({
        stepMs: STOP_STEP_MS,
        log: (m) => this.ctx.log(`android-tv: cleanup error: ${m}`),
      });
      this.teardown = teardown;
      const signal = opts.signal ? AbortSignal.any([opts.signal, abort.signal]) : abort.signal;
      try {
        await this.doStart(signal, teardown);
      } catch (e) {
        this.started = undefined;
        // A stop in progress runs the teardown itself, within its budget.
        if (!this.stopping && this.teardown === teardown) {
          this.teardown = undefined;
          await this.runTeardown(teardown);
        }
        throw signal.aborted ? abortError(signal) : e;
      } finally {
        this.starting = undefined;
      }
    })();
    return this.started;
  }

  private async doStart(signal: AbortSignal, teardown: Teardown): Promise<void> {
    const t0 = performance.now();
    // Appium boots (seconds) while the device is prepared; the session needs both. The first
    // to fail stops the other.
    const [prepared, server] = await settleAllOrAbort(signal, [
      (s) => this.prepareDevice(s, teardown),
      (s) => this.startServer(s, teardown),
    ]);
    const failed = firstFailure([prepared, server]);
    if (failed !== undefined || server.status === 'rejected') throw failed;
    const appium = this.options.appium ?? {};
    const t1 = performance.now();
    const capabilities = {
      ...(await this.sessionCapabilities()),
      ...appium.capabilities,
    };
    throwIfAborted(signal);
    // WebdriverIO takes no signal: an abort stops waiting, and stopping Appium ends the request.
    const opening = (this.deps.createSession ?? createWebdriverSession)(server.value, capabilities);
    let session: AppiumSession;
    try {
      session = await abortable(opening, signal);
    } catch (e) {
      if (signal.aborted) {
        // A session that opens after all is closed, so a shared server does not keep it.
        void opening.then((late) => late.deleteSession()).catch(() => {});
        throw e;
      }
      throw androidError(
        'ANDROID_SESSION_FAILED',
        `Could not open a UiAutomator2 session on ${this.serial}: ${(e as Error).message}`,
        {
          hint: appium.url
            ? 'Check that the Appium server at appium.url has the uiautomator2 driver installed.'
            : `See the Appium log in ${this.ctx.artifactsDir}.`,
          docs: DOCS.setup,
          cause: e,
        },
      );
    }
    teardown.add('deleting the session', () => session.deleteSession());
    this.session = session;
    await abortable(
      session.updateSettings({ ...DEFAULT_UIA2_SETTINGS, ...appium.settings }),
      signal,
    );
    // What tests leave behind, undone first on stop: a recording nobody asked to keep (never
    // finalized or pulled), then the port reverses.
    teardown.add('removing port reverses', async () => {
      const reversed = [...this.reversedPorts];
      this.reversedPorts.clear();
      if (reversed.length) await this.removeReverses(reversed);
    });
    teardown.add('discarding the recording', async () => {
      if (this.recorder.recording) await this.discardRecording();
    });
    this.ctx.log(
      `android-tv: ${this.serial} ready in ${Math.round(performance.now() - t0)}ms (device and Appium ${Math.round(t1 - t0)}ms, session ${Math.round(performance.now() - t1)}ms)`,
    );
  }

  /**
   * Waits for boot, undoes what an interrupted worker left on the device, installs the app when
   * it changed, and starts logcat. Every device command takes `signal`.
   */
  private async prepareDevice(signal: AbortSignal, teardown: Teardown): Promise<void> {
    const adb = this.adb.withSignal(signal);
    await adb.waitForBoot(this.options.bootTimeoutMs ?? 180_000, 1000);
    const isTv = (
      await adb.shell(['pm', 'has-feature', 'android.software.leanback']).catch(() => {
        throwIfAborted(signal);
        return '';
      })
    ).includes('true');
    if (!isTv)
      this.note('warn', `${this.serial} is not an Android TV device (no leanback feature).`);
    await this.undoLeftovers(adb);
    throwIfAborted(signal);

    const apk = this.app.apk;
    if (apk) {
      await installAppIfChanged({
        device: `android-tv:${this.serial}`,
        appId: this.app.package,
        artifact: apk,
        identity: () => adb.installIdentity(this.app.package),
        install: () => adb.install(apk),
        log: (m) => this.ctx.log(`android-tv: ${m}`),
        ...(this.deps.stateDir ? { stateDir: this.deps.stateDir } : {}),
      });
      throwIfAborted(signal);
    }
    if (!(await adb.isInstalled(this.app.package))) {
      throw androidError(
        'ANDROID_APP_NOT_INSTALLED',
        `${this.app.package} is not installed on ${this.serial}.`,
        {
          hint: 'Set `app.apk` so toets installs it, or install it before the run.',
          docs: DOCS.setup,
        },
      );
    }
    this.launchTarget = await this.resolveLaunchTarget(adb);
    if (this.logcat) {
      const logcat = this.logcat;
      logcat.setAppUid(await adb.appUid(this.app.package));
      throwIfAborted(signal);
      logcat.start();
      teardown.add('stopping logcat', (s) => logcat.stop(s));
    }
  }

  /**
   * Undoes device changes an earlier driver made and could not undo (its worker was stopped
   * mid-test): the network it turned off, its screen recording, its port reverses. A warm
   * device then starts the way a fresh one would.
   */
  private async undoLeftovers(adb: Adb): Promise<void> {
    const pending = await this.journal.pending();
    if (pending[NETWORK_OFF]) {
      this.ctx.log(`android-tv: turning the network of ${this.serial} back on`);
      await adb.shell(['svc', 'wifi', 'enable']);
      await adb.shell(['svc', 'data', 'enable']);
      await this.journal.clear(NETWORK_OFF);
    }
    if (pending[SCREENRECORD]) {
      // The recording is thrown away, so the recorder is killed (not finalized) before its
      // files go.
      await adb.run(['shell', 'pkill', '-KILL', '-x', 'screenrecord']);
      await adb.run(['shell', 'rm -f /sdcard/toets-*.mp4']);
      await this.journal.clear(SCREENRECORD);
    }
    const reversed = pending[REVERSE];
    if (Array.isArray(reversed)) {
      await this.removeReverses(
        reversed.filter((p): p is number => typeof p === 'number'),
        adb,
      );
    }
  }

  /**
   * Removes port reverses and keeps the journal in step: ports whose removal failed stay in it,
   * so the next driver on this device tries again.
   */
  private async removeReverses(ports: readonly number[], adb = this.adb): Promise<void> {
    const left: number[] = [];
    for (const port of ports) {
      if (!(await adb.removeReverse(port).catch(() => false))) left.push(port);
    }
    if (left.length) await this.journal.mark(REVERSE, left);
    else await this.journal.clear(REVERSE);
  }

  private async startServer(signal: AbortSignal, teardown: Teardown): Promise<AppiumServer> {
    const appium = this.options.appium ?? {};
    if (appium.url) return externalAppiumServer(appium.url);
    const server = await (this.deps.startServer ?? startAppiumServer)({
      runner: this.runner,
      env: {
        ...this.env,
        ANDROID_HOME: resolveAndroidSdk(this.options.sdkRoot, this.env).root,
      },
      logFile: join(this.ctx.artifactsDir, `appium-${this.ctx.workerIndex}.log`),
      log: this.ctx.log,
      signal,
      ...(appium.port ? { port: appium.port } : {}),
    });
    // Gracefully unless the budget is spent: Appium ends WebDriverAgent in the device on SIGTERM.
    teardown.add('stopping Appium', (s) => server.stop(s));
    return server;
  }

  private async sessionCapabilities(): Promise<Record<string, unknown>> {
    const adbPort = Number(this.env.ANDROID_ADB_SERVER_PORT);
    return {
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:udid': this.serial,
      'appium:noReset': true,
      'appium:autoLaunch': false,
      'appium:skipUnlock': true,
      'appium:skipLogcatCapture': true,
      // A driver-owned server dies with the worker, so idle sessions (debugging) may live on.
      'appium:newCommandTimeout': this.options.appium?.url ? 600 : 0,
      // Loaded CI hosts and cold emulators exceed Appium's 20 s default.
      'appium:adbExecTimeout': 60_000,
      'appium:uiautomator2ServerLaunchTimeout': 120_000,
      'appium:uiautomator2ServerInstallTimeout': 120_000,
      // Explicit per-worker port: the driver's own pick races between parallel servers.
      'appium:systemPort': await freePort(),
      ...(adbPort > 0 ? { 'appium:adbPort': adbPort } : {}),
    };
  }

  private async resolveLaunchTarget(adb = this.adb): Promise<LaunchTarget> {
    const { activity } = this.app;
    if (activity) {
      const component = activity.includes('/') ? activity : `${this.app.package}/${activity}`;
      return { component, action: 'android.intent.action.MAIN' };
    }
    const resolved = await adb.resolveLauncher(this.app.package);
    if (!resolved) {
      throw androidError(
        'ANDROID_APP_CONFIG',
        `${this.app.package} has no launcher activity (LEANBACK_LAUNCHER or LAUNCHER).`,
        { hint: 'Set `app.activity` to the activity toets should start.', docs: DOCS.setup },
      );
    }
    return resolved;
  }

  /**
   * Stops a start in flight, then cleans up: discards an active recording (no pull), removes
   * port reverses, ends the session, stops Appium and logcat. Every step is bounded, so this
   * takes seconds even on a device that stopped answering, and `opts.signal` ends it sooner.
   */
  stop(opts: DriverStopOptions = {}): Promise<void> {
    this.stopping ??= (async () => {
      const started = this.started;
      if (this.starting && started) {
        this.starting.abort();
        await boundedStep('aborting the start', () => started, {
          timeoutMs: ABORTED_START_MS,
          signal: opts.signal,
        }).catch(() => {});
      }
      this.started = undefined;
      const teardown = this.teardown;
      this.teardown = undefined;
      this.session = undefined;
      if (teardown) await this.runTeardown(teardown, opts.signal);
    })().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private async runTeardown(teardown: Teardown, signal?: AbortSignal): Promise<void> {
    const errors = await teardown.run(signal ? { signal } : {});
    for (const e of errors) this.ctx.log(`android-tv: cleanup error: ${e}`);
  }

  async launch(opts: DriverLaunchOptions): Promise<void> {
    const target = this.requireTarget();
    await this.adb.forceStop(this.app.package);
    if (opts.clearData) await this.adb.clearData(this.app.package);
    for (const port of [...(this.options.reversePorts ?? []), ...payloadPorts(opts.payload)]) {
      if (this.reversedPorts.has(port)) continue;
      this.reversedPorts.add(port);
      await this.journal.mark(REVERSE, [...this.reversedPorts]);
      await this.adb.reverse(port);
    }
    const payload = encodeLaunchPayloadParam(opts.payload);
    if (opts.deepLink) {
      const intent = opts.deepLink.data as AndroidIntent;
      await this.adb.startIntent(
        [...intentArgs(intent, this.app.package), '--es', LAUNCH_PARAM, payload],
        this.app.package,
        opts.deepLink.description,
      );
      return;
    }
    await this.adb.startActivity(target, { [LAUNCH_PARAM]: payload });
  }

  /**
   * Deep links are intents started with `am start -p <package>` (never `-n`), so the OS picks
   * the activity from the app's intent filters. `launch` force-stops the app first (a cold
   * start) and adds the payload extra; `open` sends the same intent to the running app, which
   * gets it in `onNewIntent` (singleTop / singleTask) or as a new activity.
   */
  readonly deepLinks: Required<DriverDeepLinks> = {
    translate: (link) => translateAndroidDeepLink(link, this.app.deepLink),
    open: async (link) => {
      this.requireTarget();
      await this.adb.startIntent(
        intentArgs(link.data as AndroidIntent, this.app.package),
        this.app.package,
        link.description,
      );
    },
  };

  async terminate(): Promise<void> {
    await this.adb.forceStop(this.app.package);
  }

  /**
   * - `network-lost` / `network-restored`: Wi-Fi and mobile data off (`svc`) and back on. `adb
   *   reverse` runs over adb, so the SDK host and mock server stay reachable.
   * - `suspend`: HOME, the app goes to the background. `resume`: its task comes back to the front
   *   unchanged, as from the launcher.
   */
  async emit(event: PlatformEvent): Promise<void> {
    switch (event) {
      case 'network-lost':
      case 'network-restored': {
        const state = event === 'network-lost' ? 'disable' : 'enable';
        if (event === 'network-lost') await this.journal.mark(NETWORK_OFF);
        await this.adb.shell(['svc', 'wifi', state]);
        await this.adb.shell(['svc', 'data', state]);
        if (event === 'network-restored') await this.journal.clear(NETWORK_OFF);
        return;
      }
      case 'suspend':
        await this.adb.shell(['input', 'keyevent', String(ANDROID_KEYCODES.HOME)]);
        return;
      case 'resume':
        await this.adb.startActivity(this.requireTarget(), {}, { bringToFront: true });
        return;
    }
  }

  async reset(): Promise<void> {
    // `pm clear` also stops the app.
    await this.adb.clearData(this.app.package);
  }

  async query(chain: SelectorChain): Promise<readonly ElementSnapshot[]> {
    return evaluateChain(await this.tree(), chain);
  }

  async focused(): Promise<ElementSnapshot | null> {
    return focusedIn(await this.tree());
  }

  /** One page-source round trip; `query` and `focused` are computed from it on the host. */
  async tree(): Promise<UITree> {
    const source = await this.requireSession().getPageSource();
    this.latestTree = parsePageSource(
      source,
      this.options.testIdAttribute ? { testIdAttribute: this.options.testIdAttribute } : {},
    );
    return this.latestTree;
  }

  lastTree(): UITree | null {
    return this.latestTree;
  }

  async press(key: Key, opts?: PressOptions): Promise<void> {
    if (!keySupported(key, this.capabilities)) {
      throw androidError(
        'ANDROID_KEY_UNSUPPORTED',
        `Key ${key} is not available on the '${this.options.remote ?? 'android-tv'}' remote.`,
        { hint: 'Gate the test with `requires` or change `remote`.', docs: DOCS.keys },
      );
    }
    const keycode = ANDROID_KEYCODES[key];
    const source = keySource(key);
    if (opts?.holdMs !== undefined) {
      await this.keyHolder.hold(keycode, opts.holdMs, source);
      return;
    }
    await this.requireSession().execute(
      'mobile: pressKey',
      source === undefined ? { keycode } : { keycode, source },
    );
  }

  async screenshot(opts: { readonly element?: ElementRef } = {}): Promise<Uint8Array> {
    const session = this.requireSession();
    if (!opts.element) return decodeBase64(await session.takeScreenshot());
    const node = findByRef((await this.tree()).root, opts.element);
    if (!node) {
      throw androidError('ANDROID_ELEMENT_DETACHED', 'The element is no longer on screen.', {
        hint: 'Take element screenshots through a locator so the element is resolved again.',
      });
    }
    const cropped = cropPng(decodeBase64(await session.takeScreenshot()), node.bounds);
    if (!cropped) {
      throw androidError('ANDROID_ELEMENT_DETACHED', 'The element has no visible area.', {
        hint: 'Scroll or navigate until the element is on screen.',
        docs: DOCS.traps,
      });
    }
    return cropped;
  }

  async drainLogs(): Promise<readonly LogEntry[]> {
    const out = [...this.driverLogs, ...(this.logcat?.drain() ?? [])];
    this.driverLogs.length = 0;
    return out.sort((a, b) => a.timestamp - b.timestamp);
  }

  async startRecording(): Promise<void> {
    await this.journal.mark(SCREENRECORD);
    await this.recorder.start();
  }

  async stopRecording(opts: { readonly signal?: AbortSignal } = {}): Promise<string> {
    try {
      return await this.recorder.stop(opts);
    } finally {
      await this.journal.clear(SCREENRECORD);
    }
  }

  /** Stops recording and deletes it on the device, without finalizing or pulling it. */
  async discardRecording(): Promise<void> {
    try {
      await this.recorder.discard();
    } finally {
      await this.journal.clear(SCREENRECORD);
    }
  }

  /**
   * System text entry through UiAutomator2, the way IMEs set text: `replace` sets the focused
   * field's text (unicode included) without opening the keyboard, `insert` types at the caret
   * (`mobile: type`), `deleteBackward` presses DEL, `submit` performs the IME action (`done`;
   * apps receive it as `onEditorAction` / `onSubmitEditing`), `close` hides the IME.
   */
  readonly text: DriverTextInput = {
    isOpen: async () => (await this.requireSession().execute('mobile: isKeyboardShown')) === true,
    replace: async (_field, text) => {
      const session = this.requireSession();
      const id = await this.focusedFieldId();
      await session.elementClear(id);
      if (text !== '') await session.elementSendKeys(id, text);
    },
    insert: async (text) => {
      if (text === '') return;
      await this.requireSession().execute('mobile: type', { text });
    },
    deleteBackward: async (count) => {
      const session = this.requireSession();
      for (let i = 0; i < count; i++) {
        await session.execute('mobile: pressKey', { keycode: KEYCODE_DEL });
      }
    },
    submit: async () => {
      await this.requireSession().execute('mobile: performEditorAction', { action: 'done' });
    },
    close: async () => {
      await this.requireSession().execute('mobile: hideKeyboard');
    },
  };

  private async focusedFieldId(): Promise<string> {
    let ref: Record<string, string>;
    try {
      ref = await this.requireSession().findElement(
        '-android uiautomator',
        'new UiSelector().focused(true)',
      );
    } catch (e) {
      throw androidError(
        'ANDROID_NO_TEXT_FIELD',
        `No focused text field to enter text into: ${(e as Error).message}`,
        { hint: 'Move focus to the field first (fill() does).', docs: DOCS.capabilities },
      );
    }
    const id = ref[ELEMENT_KEY] ?? ref.ELEMENT;
    if (!id) {
      throw androidError(
        'ANDROID_NO_TEXT_FIELD',
        'Appium returned no element for the focused field.',
        {
          hint: 'Check the Appium UiAutomator2 driver version.',
          docs: DOCS.capabilities,
        },
      );
    }
    return id;
  }

  /** The WebdriverIO `Browser` (Appium UiAutomator2 session) for `app.platformOnly`. */
  escapeHatch(): unknown {
    return this.requireSession();
  }

  private requireSession(): AppiumSession {
    if (!this.session) throw notStarted();
    return this.session;
  }

  private requireTarget(): LaunchTarget {
    if (!this.launchTarget) throw notStarted();
    return this.launchTarget;
  }

  private note(level: LogEntry['level'], message: string): void {
    this.ctx.log(`android-tv: ${message}`);
    this.driverLogs.push({ level, message, timestamp: Date.now(), source: 'driver' });
  }
}

/** Creates the driver for the device in `ctx.device` (or `options.serial` / `ANDROID_SERIAL`). */
export function createAndroidTvDriver(
  options: AndroidTvDriverOptions,
  ctx: DriverCreateContext,
  deps: AndroidTvDriverDeps = {},
): AndroidTvDriver {
  const env = { ...(deps.env ?? process.env), ...leaseEnvironment(ctx.device) };
  const serial = ctx.device?.address ?? options.serial ?? env.ANDROID_SERIAL;
  if (!serial) {
    throw androidError('ANDROID_NO_DEVICE', 'No Android device to run on.', {
      hint: 'Use the `managed` device provider, or pass a serial (TOETS_DEVICES, `serial` option or ANDROID_SERIAL).',
      docs: DOCS.devices,
    });
  }
  const sdk = resolveAndroidSdk(options.sdkRoot, env);
  return new AndroidTvDriver(options, ctx, serial, sdk.adb, { ...deps, env });
}

/** Ports to `adb reverse` so the payload's `localhost` URLs reach the host. */
export function payloadPorts(payload: LaunchPayload): number[] {
  const ports = new Set<number>();
  for (const raw of [payload.sdkUrl, payload.mockUrl]) {
    if (!raw) continue;
    const url = new URL(raw);
    if (!LOCAL_HOSTS.has(url.hostname)) continue;
    const port =
      Number(url.port) || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80);
    ports.add(port);
  }
  return [...ports];
}

async function createWebdriverSession(
  server: AppiumServer,
  capabilities: Record<string, unknown>,
): Promise<AppiumSession> {
  const { remote } = await import('webdriverio');
  const browser = await remote({
    hostname: server.hostname,
    port: server.port,
    path: '/',
    logLevel: 'error',
    connectionRetryCount: 0,
    connectionRetryTimeout: 300_000,
    capabilities: capabilities as WebdriverIO.Capabilities,
  });
  return browser as unknown as AppiumSession;
}

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

function notStarted() {
  return androidError('ANDROID_NOT_STARTED', 'The Android TV driver is not started.', {
    hint: 'Call `start()` first (the toets runner does this for you).',
  });
}
