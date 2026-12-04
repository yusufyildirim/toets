import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DeviceJournal,
  Teardown,
  abortError,
  abortable,
  boundedStep,
  evaluateChain,
  firstFailure,
  settleAllOrAbort,
  throwIfAborted,
  findNode,
  focusedIn,
  installAppIfChanged,
  type Capability,
  type Driver,
  type DriverCreateContext,
  type DriverDeepLinks,
  type DriverLaunchOptions,
  type DriverStartOptions,
  type DriverStopOptions,
  type DriverTextInput,
  type ElementRef,
  type ElementSnapshot,
  type Key,
  type LogEntry,
  type PressOptions,
  type SelectorChain,
  type TranslatedDeepLink,
  type UITree,
} from '@toets/core';
import { LAUNCH_PARAM, encodeLaunchPayloadParam } from '@toets/protocol';
import {
  startAppiumServer,
  freePort,
  type AppiumServer,
  type StartAppiumOptions,
} from './appium-server.js';
import { defaultRunner, tail, type CommandRunner } from './command.js';
import { translateTvosDeepLink, unregisteredScheme, urlSchemes } from './deep-link.js';
import { deviceSetFromLease, prepareSimulator, type TvosSimulator } from './devices.js';
import { DOCS, TvosErrorCode, errorMessage, tvosError } from './errors.js';
import { cropPng } from './image.js';
import { REMOTE_BUTTONS, TVOS_CAPABILITIES } from './keys.js';
import { AppLogStream } from './logs.js';
import { resolveAppConfig, type TvosAppConfig, type TvosDriverOptions } from './options.js';
import { ScreenRecorder } from './recording.js';
import { createWebdriverioSession, type CreateSession, type TvosSession } from './session.js';
import { Simctl } from './simctl.js';
import { SOURCE_EXCLUDED_ATTRIBUTES, parseSource, type WdaSourceNode } from './source.js';
import { ensurePrebuiltWda, type PrebuiltWdaOptions } from './wda.js';

/** Collaborators of {@link TvosDriver}; replaced by fakes in unit tests. */
export interface TvosDriverDeps {
  readonly runner: CommandRunner;
  readonly createSession: CreateSession;
  readonly startAppium: (opts: StartAppiumOptions) => Promise<AppiumServer>;
  readonly ensureWda: (opts: PrebuiltWdaOptions) => Promise<string>;
  readonly prepareSimulator: typeof prepareSimulator;
  readonly freePort: () => Promise<number>;
  /** Where install records and the device journal are kept. Default: `toetsStateDir()`. */
  readonly stateDir?: string;
}

const DEFAULT_DEPS: TvosDriverDeps = {
  runner: defaultRunner,
  createSession: createWebdriverioSession,
  startAppium: startAppiumServer,
  ensureWda: ensurePrebuiltWda,
  prepareSimulator,
  freePort,
};

/**
 * Journal entry: the launch payload sits in the user defaults of the app with this bundle ID
 * (see `DeviceJournal`). Several apps may share a simulator, one at a time.
 */
const launchPayloadEntry = (bundleId: string) => `launch-payload:${bundleId}`;
const LAUNCH_PAYLOAD_PREFIX = 'launch-payload:';

/** Each stop step (a defaults delete, ending the session, stopping Appium) gets this long. */
const STOP_STEP_MS = 5_000;
/** How long {@link TvosDriver.stop} waits for an aborted start to unwind. */
const ABORTED_START_MS = 5_000;
/** Time limit of installing the app build (`simctl install`). */
const INSTALL_TIMEOUT_MS = 300_000;
/** Time limit of reading the app's `Info.plist` with `plutil`. */
const PLUTIL_TIMEOUT_MS = 30_000;

/** Folders a fresh app data container has, relative to its root. */
const CONTAINER_FOLDERS = ['Documents', 'Library/Caches', 'Library/Preferences', 'tmp'];

interface Started {
  readonly session: TvosSession;
  readonly simulator: TvosSimulator;
  readonly simctl: Simctl;
  readonly journal: DeviceJournal;
  /** Log of the Appium server this driver started, for error hints. */
  readonly appiumLog: string | undefined;
  readonly logs: AppLogStream | undefined;
  readonly recorder: ScreenRecorder;
}

/**
 * toets driver for tvOS simulators on Appium XCUITest. One instance drives one simulator for
 * one worker. Every read (`query`, `focused`, `tree`) is a single page source fetch; input is
 * real `XCUIRemote` button presses.
 */
export class TvosDriver implements Driver {
  readonly platform = 'tvos' as const;
  readonly capabilities: ReadonlySet<Capability> = TVOS_CAPABILITIES;

  private readonly app: TvosAppConfig;
  private readonly deps: TvosDriverDeps;
  private started: Started | undefined;
  private starting: { readonly abort: AbortController; readonly done: Promise<void> } | undefined;
  private stopping: Promise<void> | undefined;
  /** Stops what the current start brought up (see `Teardown`). */
  private teardown: Teardown | undefined;
  /** The launch payload sits in the app's user defaults (a deep link launch). */
  private payloadInDefaults = false;
  private urlSchemes: Promise<ReadonlySet<string>> | undefined;
  /** What the latest `tree` (and so `query` and `focused`) read. */
  private latestTree: UITree | null = null;

  constructor(
    private readonly options: TvosDriverOptions,
    private readonly ctx: DriverCreateContext,
    deps: Partial<TvosDriverDeps> = {},
  ) {
    this.app = resolveAppConfig(ctx.app, ctx.configDir);
    this.deps = { ...DEFAULT_DEPS, ...deps };
  }

  /**
   * Prepares the simulator, then builds or finds WebDriverAgent, starts Appium and installs the
   * app at once (the first to fail stops the others), and opens the session. Aborting
   * `opts.signal`, or calling {@link stop}, stops whatever is still starting, and every host
   * tool it runs; a failed start cleans up after itself. Everything that comes up is registered
   * in a `Teardown` at once, so a stop finds it however far the start got.
   */
  start(opts: DriverStartOptions = {}): Promise<void> {
    if (this.started) return Promise.resolve();
    if (this.starting) return this.starting.done;
    const abort = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, abort.signal]) : abort.signal;
    const teardown = new Teardown({
      stepMs: STOP_STEP_MS,
      log: (m) => this.ctx.log(`tvOS: cleanup error: ${m}`),
    });
    this.teardown = teardown;
    const done = (async () => {
      try {
        await this.doStart(signal, teardown);
      } catch (e) {
        // A stop in progress runs the teardown itself, within its budget.
        if (!this.stopping && this.teardown === teardown) {
          this.teardown = undefined;
          await this.runTeardown(teardown);
        }
        throw signal.aborted ? abortError(signal) : e;
      }
    })().finally(() => {
      this.starting = undefined;
    });
    this.starting = { abort, done };
    return done;
  }

  private async doStart(signal: AbortSignal, teardown: Teardown): Promise<void> {
    const { options, ctx, deps } = this;
    const udid = ctx.device?.address ?? options.udid;
    if (!udid) {
      throw tvosError(TvosErrorCode.NO_DEVICE, 'No tvOS simulator to drive.', {
        hint: 'Use the `managed` device provider, lease one through `external`/`command`, or set the `udid` driver option.',
        docs: DOCS.simulators,
      });
    }
    const deviceSet = options.deviceSet ?? deviceSetFromLease(ctx.device);
    // Calls made after the start (and by its teardown) are not stopped with it.
    const simctl = new Simctl(deviceSet, deps.runner);
    const live = simctl.withSignal(signal);
    const t0 = performance.now();
    const simulator = await deps.prepareSimulator(udid, { deviceSet, runner: deps.runner, signal });
    const journal = new DeviceJournal(`tvos:${simulator.udid}`, deps.stateDir);
    await mkdir(ctx.artifactsDir, { recursive: true });
    throwIfAborted(signal);

    // Build/locate WDA while Appium boots and the app installs; the first to fail stops the
    // others.
    const [wda, server, prepared] = await settleAllOrAbort(signal, [
      (s) => this.wdaPath(s),
      (s) => (options.appium?.url ? Promise.resolve(undefined) : this.startServer(s, teardown)),
      (s) => this.prepareApp(live.withSignal(s), simulator, journal, s),
    ]);
    const failed = firstFailure([server, wda, prepared]);
    if (failed !== undefined || wda.status === 'rejected' || server.status === 'rejected') {
      throw failed;
    }
    const appium = server.value;
    const serverUrl = options.appium?.url ?? appium?.url ?? '';
    const capabilities = buildCapabilities({
      simulator,
      wdaLocalPort: await deps.freePort(),
      wdaPath: wda.value,
      externalServer: options.appium?.url !== undefined,
      extra: options.capabilities,
    });
    const t1 = performance.now();
    throwIfAborted(signal);
    const session = await this.openSession(serverUrl, capabilities, appium, signal);
    teardown.add('ending the session', () => session.deleteSession());
    const logs = await this.startLogs(live, simulator, signal);
    if (logs) teardown.add('stopping the app log stream', (s) => logs.stop(s));
    const recorder = new ScreenRecorder(simctl, simulator.udid);
    // What tests leave behind, undone first on stop: a recording nobody asked to keep (never
    // finalized), then a deep link launch's payload in the app's user defaults.
    teardown.add('removing the launch payload', (s) =>
      this.removeLeftPayload(simctl, simulator, journal, s),
    );
    teardown.add('discarding the recording', () => recorder.discard());
    throwIfAborted(signal);
    ctx.log(
      `tvOS ${simulator.name} (${simulator.osVersion}) ready in ${Math.round(performance.now() - t0)}ms (simulator, app and Appium ${Math.round(t1 - t0)}ms, session ${Math.round(performance.now() - t1)}ms)`,
    );
    this.started = {
      session,
      simulator,
      simctl,
      journal,
      appiumLog: appium?.logFile,
      logs,
      recorder,
    };
  }

  /**
   * Removes a deep link launch's payload on stop. Left in the journal when that does not
   * finish: the next start removes it.
   */
  private async removeLeftPayload(
    simctl: Simctl,
    simulator: TvosSimulator,
    journal: DeviceJournal,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.payloadInDefaults) return;
    this.payloadInDefaults = false;
    const res = await simctl.run(
      ['spawn', simulator.udid, 'defaults', 'delete', this.app.bundleId, LAUNCH_PARAM],
      STOP_STEP_MS,
      signal,
    );
    if (res.exitCode === 0 || /does not exist/i.test(res.stderr)) {
      await journal.clear(launchPayloadEntry(this.app.bundleId));
    }
  }

  /**
   * Removes a launch payload an interrupted worker left in the app's user defaults, then
   * installs the app build unless the simulator still has exactly this build from toets.
   * `simctl` is stopped with the start.
   */
  private async prepareApp(
    simctl: Simctl,
    simulator: TvosSimulator,
    journal: DeviceJournal,
    signal: AbortSignal,
  ): Promise<void> {
    const { bundleId, app } = this.app;
    for (const entry of Object.keys(await journal.pending())) {
      if (!entry.startsWith(LAUNCH_PAYLOAD_PREFIX)) continue;
      const owner = entry.slice(LAUNCH_PAYLOAD_PREFIX.length);
      // Fails when the key is already gone (the app was reinstalled or cleared): fine.
      await simctl
        .run(['spawn', simulator.udid, 'defaults', 'delete', owner, LAUNCH_PARAM], 30_000)
        .catch(() => null);
      throwIfAborted(signal);
      await journal.clear(entry);
    }
    if (!app) return;
    await installAppIfChanged({
      device: `tvos:${simulator.udid}`,
      appId: bundleId,
      artifact: app,
      identity: () => simctl.appBundlePath(simulator.udid, bundleId),
      install: async () => {
        throwIfAborted(signal);
        await simctl.exec(['install', simulator.udid, app], INSTALL_TIMEOUT_MS);
      },
      log: (m) => this.ctx.log(`tvOS: ${m}`),
      ...(this.deps.stateDir ? { stateDir: this.deps.stateDir } : {}),
    });
  }

  /**
   * Stops a start in flight, then cleans up: discards an active recording (never finalized),
   * removes a launch payload, stops the log stream, ends the session and stops Appium. Every
   * step is bounded, so this takes seconds even on a simulator that stopped answering, and
   * all of it ends within `opts.signal` (what is left then is killed, not waited for).
   */
  stop(opts: DriverStopOptions = {}): Promise<void> {
    this.stopping ??= (async () => {
      const starting = this.starting;
      if (starting) {
        starting.abort.abort();
        await boundedStep('aborting the start', () => starting.done.catch(() => {}), {
          timeoutMs: ABORTED_START_MS,
          signal: opts.signal,
        }).catch(() => {});
      }
      this.started = undefined;
      this.urlSchemes = undefined;
      const teardown = this.teardown;
      this.teardown = undefined;
      if (teardown) await this.runTeardown(teardown, opts.signal);
    })().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private async runTeardown(teardown: Teardown, signal?: AbortSignal): Promise<void> {
    const errors = await teardown.run(signal ? { signal } : {});
    for (const e of errors) this.ctx.log(`tvOS: cleanup error: ${e}`);
  }

  /**
   * A deep link launch can not pass launch arguments: the system starts the app for the URL. The
   * payload goes into the app's user defaults instead (`defaults write <bundleId> __toets`),
   * which `NSUserDefaults` (and React Native `Settings`) read like the `-__toets` argument; it is
   * removed on the next launch, terminate or stop. `launchArguments` and `launchEnvironment` do
   * not apply to deep link launches.
   */
  async launch(opts: DriverLaunchOptions): Promise<void> {
    const { bundleId, launchArguments = [], launchEnvironment = {} } = this.app;
    // An unhandled link fails before the app is touched.
    if (opts.deepLink) await this.requireScheme(opts.deepLink);
    await this.mobile('terminateApp', { bundleId });
    if (opts.clearData) await this.clearApp();
    const payload = encodeLaunchPayloadParam(opts.payload);
    if (opts.deepLink) {
      await this.require().journal.mark(launchPayloadEntry(bundleId));
      await this.defaults(['write', bundleId, LAUNCH_PARAM, '-string', payload]);
      this.payloadInDefaults = true;
      try {
        await this.openUrl(opts.deepLink);
      } catch (err) {
        await this.removePayloadDefaults().catch(() => {});
        throw err;
      }
      return;
    }
    await this.removePayloadDefaults();
    await this.mobile('launchApp', {
      bundleId,
      arguments: [...launchArguments, `-${LAUNCH_PARAM}`, payload],
      environment: launchEnvironment,
    });
  }

  async terminate(): Promise<void> {
    await this.mobile('terminateApp', { bundleId: this.app.bundleId });
    await this.removePayloadDefaults();
  }

  /** Clears the app's data container (terminates the app first). */
  async reset(): Promise<void> {
    await this.clearApp();
  }

  /**
   * `mobile: clearApp`, then recreates the data container's standard folders. XCUITest removes
   * `tmp/` and `Library/Caches` too, and apps expect them: React Native debug builds write the
   * Metro bundle to `NSTemporaryDirectory()` and show "The folder 'ReactNativeDevBundle.js'
   * doesn't exist" without it.
   */
  private async clearApp(): Promise<void> {
    const { bundleId } = this.app;
    await this.mobile('clearApp', { bundleId });
    const { simctl, simulator, journal } = this.require();
    if (this.payloadInDefaults) await journal.clear(launchPayloadEntry(bundleId));
    this.payloadInDefaults = false;
    const container = await simctl.appDataPath(simulator.udid, bundleId);
    // XCUITest keeps the container itself; without one there is nothing to restore.
    if (!container || !(await isDirectory(container))) return;
    await Promise.all(
      CONTAINER_FOLDERS.map((folder) => mkdir(join(container, folder), { recursive: true })),
    );
  }

  /**
   * Deep links are URLs opened in the app the way the system opens them: a terminated app is
   * launched for the URL, a running one receives it (`scene(_:openURLContexts:)`). They go
   * through XCTest (`XCUIApplication.open`, Appium `mobile: deepLink` with the bundle ID), which
   * opens the URL in this app; `simctl openurl` would stop at a system "Open in ...?" prompt.
   */
  readonly deepLinks: Required<DriverDeepLinks> = {
    translate: (link) => translateTvosDeepLink(link, this.app.deepLink),
    open: async (link) => {
      await this.requireScheme(link);
      await this.openUrl(link);
    },
  };

  /** Throws `DEEPLINK_UNHANDLED` when the app registers no URL scheme for the link. */
  private async requireScheme(link: TranslatedDeepLink): Promise<void> {
    this.urlSchemes ??= this.readUrlSchemes().catch((err: unknown) => {
      // A failed read is retried on the next link instead of failing every one after it.
      this.urlSchemes = undefined;
      throw err;
    });
    const unhandled = unregisteredScheme(
      link.data as string,
      this.app.bundleId,
      await this.urlSchemes,
    );
    if (unhandled) throw unhandled;
  }

  private async openUrl(link: TranslatedDeepLink): Promise<void> {
    const { session } = this.require();
    const url = link.data as string;
    try {
      await session.execute('mobile: deepLink', { url, bundleId: this.app.bundleId });
    } catch (cause) {
      throw tvosError(
        TvosErrorCode.COMMAND_FAILED,
        `Opening ${url} failed: ${errorMessage(cause)}`,
        {
          hint: 'Check that the app is installed and see the Appium log for details.',
          docs: DOCS.traps,
          cause,
        },
      );
    }
  }

  /** URL schemes the installed app registers, read once per driver start. */
  private async readUrlSchemes(): Promise<ReadonlySet<string>> {
    const { simctl, simulator } = this.require();
    const bundle = await this.installedBundle(simctl, simulator.udid);
    const res = await this.deps.runner.run(
      'plutil',
      ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', join(bundle, 'Info.plist')],
      { timeoutMs: PLUTIL_TIMEOUT_MS },
    );
    // A non-zero exit means the key is missing: the app registers no schemes.
    if (res.exitCode !== 0) return new Set();
    let types: unknown;
    try {
      types = JSON.parse(res.stdout);
    } catch {
      return new Set();
    }
    return urlSchemes(types);
  }

  /** `defaults <args>` inside the simulator. */
  private async defaults(args: readonly string[]): Promise<void> {
    const { simctl, simulator } = this.require();
    await simctl.exec(['spawn', simulator.udid, 'defaults', ...args], 30_000);
  }

  /** Removes a deep link launch's payload from the app's user defaults. */
  private async removePayloadDefaults(): Promise<void> {
    if (!this.payloadInDefaults) return;
    this.payloadInDefaults = false;
    const { simctl, simulator, journal } = this.require();
    // Fails when the key is already gone (cleared app data): nothing to remove then.
    await simctl.run(
      ['spawn', simulator.udid, 'defaults', 'delete', this.app.bundleId, LAUNCH_PARAM],
      30_000,
    );
    await journal.clear(launchPayloadEntry(this.app.bundleId));
  }

  async query(chain: SelectorChain): Promise<readonly ElementSnapshot[]> {
    return evaluateChain(await this.tree(), chain);
  }

  async focused(): Promise<ElementSnapshot | null> {
    return focusedIn(await this.tree());
  }

  /** One source round trip; `query` and `focused` are computed from it on the host. */
  async tree(): Promise<UITree> {
    const source = await this.mobile('source', {
      format: 'json',
      excludedAttributes: SOURCE_EXCLUDED_ATTRIBUTES,
    });
    this.latestTree = parseSource(source as WdaSourceNode);
    return this.latestTree;
  }

  lastTree(): UITree | null {
    return this.latestTree;
  }

  async press(key: Key, opts?: PressOptions): Promise<void> {
    const name = REMOTE_BUTTONS[key];
    if (!name) {
      throw tvosError(TvosErrorCode.KEY_UNSUPPORTED, `The Siri Remote has no button for ${key}.`, {
        hint: 'Gate the test with `requires`, or declare an app-level key override (e.g. FAST_FORWARD = hold RIGHT) in your toets config.',
        docs: DOCS.remote,
      });
    }
    const holdMs = opts?.holdMs ?? 0;
    await this.mobile(
      'pressButton',
      holdMs > 0 ? { name, durationSeconds: holdMs / 1000 } : { name },
    );
  }

  async screenshot(opts?: { readonly element?: ElementRef }): Promise<Uint8Array> {
    const { session } = this.require();
    if (!opts?.element)
      return decodeBase64(await this.call('screenshot', () => session.takeScreenshot()));
    // Resolve the element against the current screen, then crop one viewport screenshot.
    const tree = await this.tree();
    const node = findNode(tree, opts.element);
    if (!node) {
      throw tvosError(
        TvosErrorCode.ELEMENT_DETACHED,
        `Element ${opts.element} is no longer on screen.`,
        {
          hint: 'Re-resolve the locator; refs are tied to the screen structure they came from.',
          docs: DOCS.traps,
        },
      );
    }
    const png = decodeBase64(await this.call('screenshot', () => session.takeScreenshot()));
    const cropped = node.visible ? cropPng(png, node.bounds, tree.viewport.width) : null;
    if (!cropped) {
      throw tvosError(
        TvosErrorCode.ELEMENT_NOT_VISIBLE,
        `Element ${opts.element} is not visible on screen.`,
        {
          hint: 'Bring it into view (navigate focus to it) before taking its screenshot.',
          docs: DOCS.traps,
        },
      );
    }
    return cropped;
  }

  async drainLogs(): Promise<readonly LogEntry[]> {
    return this.started?.logs?.drain() ?? [];
  }

  async startRecording(): Promise<void> {
    const { recorder } = this.require();
    await recorder.start(
      join(this.ctx.artifactsDir, `tvos-w${this.ctx.workerIndex}-${Date.now()}.mp4`),
    );
  }

  async stopRecording(opts: { readonly signal?: AbortSignal } = {}): Promise<string> {
    return this.require().recorder.stop(opts);
  }

  async discardRecording(): Promise<void> {
    await this.started?.recorder.discard();
  }

  /**
   * System text entry through WebDriverAgent, which types the way the fullscreen keyboard does:
   * text is typed on the keyboard, opened with SELECT on the focused field first (XCUITest types
   * nothing while it is closed), `\b` deletes, `\n` is the keyboard's action key (Done,
   * Search). `close` presses Menu, which dismisses the keyboard and keeps the text.
   */
  readonly text: DriverTextInput = {
    isOpen: async () => {
      const { session } = this.require();
      const found = await this.call('keyboard check', () =>
        session.findElements('class name', 'XCUIElementTypeKeyboard'),
      );
      return found.length > 0;
    },
    replace: async (field, text) => {
      const { session } = this.require();
      await this.openKeyboard();
      const id = await this.textFieldId(field);
      await this.call('clear', () => session.elementClear(id));
      if (text !== '') await this.call('type', () => session.elementSendKeys(id, text));
    },
    insert: async (text, field) => {
      if (text === '') return;
      const id = await this.keepText(field);
      await this.call('type', () => this.require().session.elementSendKeys(id, text));
    },
    deleteBackward: async (count, field) => {
      const id = await this.keepText(field);
      const keys = '\b'.repeat(count);
      await this.call('delete', () => this.require().session.elementSendKeys(id, keys));
    },
    submit: async (field) => {
      const id = await this.keepText(field);
      await this.call('submit', () => this.require().session.elementSendKeys(id, '\n'));
    },
    close: async () => {
      if (!(await this.text.isOpen())) return;
      await this.mobile('pressButton', { name: 'menu' });
      const deadline = performance.now() + KEYBOARD_OPEN_MS;
      while (performance.now() < deadline) {
        if (!(await this.text.isOpen())) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!(await this.text.isOpen())) return;
      throw tvosError(
        TvosErrorCode.COMMAND_FAILED,
        `Menu did not dismiss the fullscreen keyboard within ${KEYBOARD_OPEN_MS}ms.`,
        {
          hint: 'Check that the tvOS fullscreen keyboard accepts Menu to dismiss.',
          docs: DOCS.capabilities,
        },
      );
    },
  };

  /**
   * Opens the fullscreen keyboard on the focused field with SELECT, like a user. An email field
   * may first show tvOS's list of previously used emails, whose last entry is "Enter New...":
   * that is picked the way a user does, DOWN to the end of the list, then SELECT.
   */
  private async openKeyboard(): Promise<{ opened: boolean; picked: boolean }> {
    if (await this.text.isOpen()) return { opened: false, picked: false };
    await this.press('SELECT');
    let picked = false;
    let deadline = performance.now() + KEYBOARD_OPEN_MS;
    while (performance.now() < deadline) {
      if (await this.text.isOpen()) return { opened: true, picked };
      if (!picked && (await this.activeElement()).type === 'XCUIElementTypeCell') {
        await this.pickLastCell();
        picked = true;
        // Walking the list takes several presses: the keyboard gets its own full window to open.
        deadline = performance.now() + KEYBOARD_OPEN_MS;
        continue;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (await this.text.isOpen()) return { opened: true, picked };
    throw tvosError(
      TvosErrorCode.NO_TEXT_FIELD,
      `SELECT on the text field did not open the keyboard within ${KEYBOARD_OPEN_MS}ms.`,
      {
        hint: 'Check that the focused text field is enabled and opens the keyboard on SELECT.',
        docs: DOCS.capabilities,
      },
    );
  }

  /**
   * Opens the keyboard on the focused field, keeping its text: "Enter New..." in the
   * previously-used-emails list (and email keyboards on newer tvOS) can open the keyboard empty
   * or with a placeholder value, so the text is restored before typing. `field` is the core's
   * view of the field (XCUITest reports a React Native field's placeholder as its value).
   * Returns the id of the field to type into.
   */
  private async keepText(field: ElementSnapshot | null): Promise<string> {
    const before = field?.editable && !field.secure ? (field.value ?? '') : '';
    const { opened, picked } = await this.openKeyboard();
    const id = await this.textFieldId(field);
    if (opened && before) {
      const current = picked
        ? ''
        : await this.require()
            .session.getElementAttribute(id, 'value')
            .catch(() => null);
      if (current !== null && current !== before) {
        if (current !== '') {
          await this.call('clear', () => this.require().session.elementClear(id));
        }
        await this.call('type', () => this.require().session.elementSendKeys(id, before));
      }
    }
    return id;
  }

  /** DOWN until focus stops moving (the end of the list), then SELECT. */
  private async pickLastCell(): Promise<void> {
    let at = (await this.activeElement()).id;
    for (let i = 0; i < MAX_PICKER_ENTRIES; i++) {
      await this.press('DOWN');
      await new Promise((r) => setTimeout(r, 300));
      const now = (await this.activeElement()).id;
      if (now === at) break;
      at = now;
    }
    await this.press('SELECT');
  }

  /** The focused element's id and type, `{}` when there is none. */
  private async activeElement(): Promise<{ id?: string; type?: string | null }> {
    const { session } = this.require();
    try {
      const id = elementId(await session.getActiveElement());
      if (!id) return {};
      return { id, type: await session.getElementAttribute(id, 'type') };
    } catch {
      return {};
    }
  }

  /** The last text field typed into: the fullscreen keyboard takes focus from the field. */
  private lastField: string | undefined;

  /**
   * The text field to type into: `field` by accessibility identifier, else the focused text
   * field, else the last one typed into while the keyboard is still open.
   */
  private async textFieldId(field: ElementSnapshot | null): Promise<string> {
    const { session } = this.require();
    const types = [...TEXT_FIELD_TYPES].map((t) => `'XCUIElementType${t}'`).join(', ');
    const lookups: [string, string][] = [
      ...(field?.testId ? ([['accessibility id', field.testId]] as [string, string][]) : []),
      ['-ios predicate string', `type IN {${types}} AND hasFocus == 1`],
    ];
    for (const [using, value] of lookups) {
      const found = await session.findElements(using, value).catch(() => []);
      const id = found.map(elementId).find((e) => e !== undefined);
      if (id) {
        this.lastField = id;
        return id;
      }
    }
    if (this.lastField && field === null && (await this.text.isOpen())) return this.lastField;
    throw tvosError(TvosErrorCode.NO_TEXT_FIELD, 'No focused text field to enter text into.', {
      hint: 'Move focus to the text field first (fill() does).',
      docs: DOCS.capabilities,
    });
  }

  /** The WebdriverIO `Browser` of the Appium session, for `app.platformOnly('tvos', ...)`. */
  escapeHatch(): unknown {
    return this.require().session;
  }

  private require(): Started {
    if (!this.started) {
      throw tvosError(TvosErrorCode.NOT_STARTED, 'The tvOS driver is not started.', {
        hint: 'Call start() first; @toets/test does this per worker.',
      });
    }
    return this.started;
  }

  /** Runs an XCUITest `mobile:` extension command. */
  private async mobile(command: string, args: Record<string, unknown>): Promise<unknown> {
    const { session } = this.require();
    return this.call(command, () => session.execute(`mobile: ${command}`, args));
  }

  private async call<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (cause) {
      const appiumLog = this.started?.appiumLog;
      throw tvosError(TvosErrorCode.COMMAND_FAILED, `tvOS ${what} failed: ${errorMessage(cause)}`, {
        hint: appiumLog
          ? `See the Appium log at ${appiumLog} for details.`
          : 'See the Appium server log for details.',
        docs: DOCS.traps,
        cause,
      });
    }
  }

  private async wdaPath(signal: AbortSignal): Promise<string | undefined> {
    const wda = this.options.wda ?? {};
    if (wda.mode === 'xcodebuild') return undefined;
    if (wda.path) return wda.path;
    return this.deps.ensureWda({
      runner: this.deps.runner,
      log: this.ctx.log,
      signal,
      ...(wda.cacheDir === undefined ? {} : { cacheDir: wda.cacheDir }),
      ...(wda.buildTimeoutMs === undefined ? {} : { buildTimeoutMs: wda.buildTimeoutMs }),
    });
  }

  private async startServer(signal: AbortSignal, teardown: Teardown): Promise<AppiumServer> {
    const a = this.options.appium ?? {};
    const server = await this.deps.startAppium({
      signal,
      logFile: join(this.ctx.artifactsDir, `appium-w${this.ctx.workerIndex}.log`),
      ...(a.home === undefined ? {} : { home: a.home }),
      ...(a.port === undefined ? {} : { port: a.port }),
      ...(a.args === undefined ? {} : { args: a.args }),
      ...(a.startTimeoutMs === undefined ? {} : { startTimeoutMs: a.startTimeoutMs }),
    });
    // Gracefully unless the budget is spent: Appium ends WebDriverAgent in the device on SIGTERM.
    teardown.add('stopping Appium', (s) => server.stop(s));
    return server;
  }

  private async openSession(
    serverUrl: string,
    capabilities: Record<string, unknown>,
    appium: AppiumServer | undefined,
    signal: AbortSignal,
  ): Promise<TvosSession> {
    // WebdriverIO takes no signal: an abort stops waiting, and stopping Appium ends the request.
    const opening = this.deps.createSession({
      serverUrl,
      capabilities,
      timeoutMs: this.options.sessionTimeoutMs ?? 300_000,
    });
    try {
      return await abortable(opening, signal);
    } catch (cause) {
      if (signal.aborted) {
        // A session that opens after all is closed, so a shared server does not keep it.
        void opening.then((late) => late.deleteSession()).catch(() => {});
        throw cause;
      }
      throw tvosError(
        TvosErrorCode.SESSION_FAILED,
        `Could not open an Appium XCUITest session on ${serverUrl}: ${errorMessage(cause)}`,
        {
          hint: appium
            ? `See the Appium log at ${appium.logFile}. WebDriverAgent install/launch problems show up there.`
            : 'Check the log of your Appium server and that the XCUITest driver is installed in it.',
          docs: DOCS.setup,
          cause,
        },
      );
    }
  }

  private async startLogs(
    simctl: Simctl,
    simulator: TvosSimulator,
    signal: AbortSignal,
  ): Promise<AppLogStream | undefined> {
    const logsOpt = this.options.logs ?? {};
    if (logsOpt.enabled === false) return undefined;
    const processName =
      logsOpt.process ?? (await this.executableName(simctl, simulator.udid, signal));
    throwIfAborted(signal);
    const stream = new AppLogStream(simctl, simulator.udid, processName);
    stream.start();
    return stream;
  }

  /** Path of the installed app bundle; `TVOS_APP_NOT_INSTALLED` when it is not installed. */
  private async installedBundle(simctl: Simctl, udid: string): Promise<string> {
    const bundle = await simctl.appBundlePath(udid, this.app.bundleId);
    if (!bundle) {
      throw tvosError(
        TvosErrorCode.APP_NOT_INSTALLED,
        `${this.app.bundleId} is not installed on simulator ${udid}.`,
        {
          hint: 'Set `app` in the tvOS app config to a simulator .app build so toets installs it, or install it before the run.',
          docs: DOCS.setup,
        },
      );
    }
    return bundle;
  }

  /** `CFBundleExecutable` of the installed app (the process name its logs carry). */
  private async executableName(simctl: Simctl, udid: string, signal: AbortSignal): Promise<string> {
    const bundle = await this.installedBundle(simctl, udid);
    const res = await this.deps.runner.run(
      'plutil',
      ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', join(bundle, 'Info.plist')],
      { timeoutMs: PLUTIL_TIMEOUT_MS, signal },
    );
    const name = res.stdout.trim();
    if (res.exitCode !== 0 || !name) {
      throw tvosError(
        TvosErrorCode.APP_NOT_INSTALLED,
        `Could not read CFBundleExecutable of ${bundle}: ${tail(res.stderr)}`,
        { hint: 'Set the `logs.process` driver option to the app process name.', docs: DOCS.setup },
      );
    }
    return name;
  }
}

const TEXT_FIELD_TYPES = ['TextField', 'SecureTextField', 'SearchField', 'TextView'] as const;
/** How long SELECT on a text field may take to open the fullscreen keyboard. */
const KEYBOARD_OPEN_MS = 5000;
/** At most this many entries are walked in tvOS's previously-used-emails list. */
const MAX_PICKER_ENTRIES = 20;

function elementId(ref: Record<string, string>): string | undefined {
  return ref['element-6066-11e4-a52e-4f735466cecf'] ?? ref.ELEMENT;
}

/** Appium capabilities for one tvOS simulator session. `extra` is merged last. */
export function buildCapabilities(input: {
  readonly simulator: TvosSimulator;
  readonly wdaLocalPort: number;
  readonly wdaPath: string | undefined;
  readonly externalServer: boolean;
  readonly extra?: Readonly<Record<string, unknown>> | undefined;
}): Record<string, unknown> {
  const { simulator, wdaPath } = input;
  return {
    platformName: 'tvOS',
    'appium:automationName': 'XCUITest',
    'appium:udid': simulator.udid,
    'appium:deviceName': simulator.name,
    ...(simulator.osVersion ? { 'appium:platformVersion': simulator.osVersion } : {}),
    ...(simulator.deviceSet ? { 'appium:simulatorDevicesSetPath': simulator.deviceSet } : {}),
    // Each parallel simulator shares the host network, so WDA needs its own port.
    'appium:wdaLocalPort': input.wdaLocalPort,
    ...(wdaPath ? { 'appium:usePreinstalledWDA': true, 'appium:prebuiltWDAPath': wdaPath } : {}),
    'appium:noReset': true,
    // toets streams app logs itself, filtered to the app process.
    'appium:skipLogCapture': true,
    // Reads must return the current state immediately; the core owns waiting.
    'appium:waitForIdleTimeout': 0,
    // A server we own dies with the worker; a shared one must reap abandoned sessions.
    'appium:newCommandTimeout': input.externalServer ? 600 : 0,
    ...input.extra,
  };
}

function decodeBase64(data: string): Uint8Array {
  return new Uint8Array(Buffer.from(data, 'base64'));
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
