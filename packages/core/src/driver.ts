import type { LaunchPayload } from '@toets/protocol';
import type { PlatformEvent } from './api.js';
import type { Capability } from './capabilities.js';
import type { DeviceLease, DeviceProvider } from './devices.js';
import type { DevicePool } from './pool/pool.js';
import type { Key, PressOptions } from './keys.js';
import type { Platform } from './platform.js';
import type { SelectorChain } from './selectors.js';
import type { ElementRef, ElementSnapshot, LogEntry, UITree } from './snapshot.js';

export interface DriverLaunchOptions {
  /** Encoded by the driver using the platform's transport (see `@toets/protocol` launch). */
  readonly payload: LaunchPayload;
  /** Clear app data before launching. */
  readonly clearData?: boolean;
  /**
   * Launch from this deep link (from {@link DriverDeepLinks.translate}) instead of the
   * launcher entry. The payload still reaches the app, never inside the link.
   */
  readonly deepLink?: TranslatedDeepLink;
}

/**
 * A canonical deep link translated into one platform's input by
 * {@link DriverDeepLinks.translate}.
 */
export interface TranslatedDeepLink {
  /**
   * The platform input in words, for step titles, errors and failure dumps: a URL, or for
   * Android intents without a plain VIEW URI `intent com.example.PLAY extras { id: "42" }`.
   */
  readonly description: string;
  /** Driver-defined data; the core hands it back to `launch` and `open` unchanged. */
  readonly data: unknown;
}

/**
 * Deep links (`deeplink.launch`, `deeplink.open`). The core validates the canonical link,
 * translates it once, reports the translation and passes it back to the driver. The app
 * config's `deepLink` mapper is the driver's to apply.
 */
export interface DriverDeepLinks {
  /**
   * Translates the canonical link into this platform's input with the app config's `deepLink`
   * mapper, or the platform default. Pure: no device I/O. Throws `DEEPLINK_INVALID` for a
   * mapper result the platform can not use; anything else it throws (the mapper's own errors)
   * the core reports as `DEEPLINK_INVALID`.
   */
  translate(link: URL): TranslatedDeepLink;
  /**
   * Delivers the link to the running app the way the OS does, without restarting it
   * (`deeplink.open`). Throws `DEEPLINK_UNHANDLED` when no app handles it.
   */
  open?(link: TranslatedDeepLink): Promise<void>;
}

/**
 * The contract every platform driver implements. Drivers are deliberately thin: they report
 * raw state and perform raw input. Waiting, retrying, matching, key overrides, capability
 * checks and reporting all live in the core so behavior is identical on every platform.
 *
 * Rules for implementers:
 * - Never wait or retry inside `query`/`focused`/`tree`: return the current state immediately.
 * - `ElementSnapshot.ref` must identify the same element across `query`, `focused` and `tree`
 *   and stay stable while the element is attached: the core compares refs to detect focus
 *   movement and to find a located element in the tree.
 * - `press` sends real platform input (no synthetic in-app events).
 * - Throw `ToetsError` with a precise `hint` for anything the user can fix.
 * - Start processes with `spawnProcess` / `runProcess` (never `node:child_process` directly):
 *   they run in their own process group and die with the worker, however it dies.
 * - Register what stops each resource the moment it is up in a `Teardown`, and run it from
 *   both a failed start and `stop`: nothing that started is left out, however far the start
 *   got.
 * - Stopping is always fast: `start` is abortable, `stop` aborts a start in flight, and every
 *   teardown step is bounded (the runner gives a worker's whole teardown about 20 s).
 */
export interface Driver {
  readonly platform: Platform;
  /** Static capabilities of this driver on this target (SDK capabilities are added by the core). */
  readonly capabilities: ReadonlySet<Capability>;
  /**
   * The app runs in a page of the worker's Playwright browser (`@toets/driver-web`), so
   * Playwright's own traces and `screenshot` record it. Leave it unset otherwise (devices,
   * browsers driven over CDP): `@toets/test` then records traces through the mirror page and
   * takes the end-of-test screenshot with `screenshot()`.
   */
  readonly ownsPlaywrightPage?: boolean;

  /**
   * Opens the automation session (browser page, Appium session). Called once per worker. When
   * `opts.signal` aborts (the run was stopped), stop every wait and child process, clean up
   * what already started and reject with the abort reason; see `settleAllOrAbort` for parallel
   * steps.
   */
  start(opts?: DriverStartOptions): Promise<void>;
  /**
   * Closes the session and frees resources, in a few seconds at most: each step is bounded,
   * and an active recording is discarded (never finalized or pulled). Aborts a `start` still
   * in flight and waits for it to clean up. When `opts.signal` aborts (the teardown budget is
   * spent), stop waiting: kill what is left locally and return. `Teardown` runs such steps.
   * Must be safe to call twice.
   */
  stop(opts?: DriverStopOptions): Promise<void>;

  /**
   * Terminates the app if running, then launches it with the payload, from `opts.deepLink` when
   * set (`DEEPLINK_UNHANDLED` when the platform finds no handler). Returns once launched.
   */
  launch(opts: DriverLaunchOptions): Promise<void>;
  terminate(): Promise<void>;
  /** Restores a clean app state (clear data / storage). */
  reset(): Promise<void>;

  /** All elements matching the chain, in document/tree order. Empty when none. */
  query(chain: SelectorChain): Promise<readonly ElementSnapshot[]>;
  /** The element holding focus, or `null`. */
  focused(): Promise<ElementSnapshot | null>;
  /** The whole UI tree (used for text snapshots, failure dumps, focus geometry). */
  tree(): Promise<UITree>;
  /**
   * The tree the latest `query`, `focused` or `tree` call was computed from, or `null` when that
   * call read no whole tree (or before the first). For drivers that answer all three from one
   * tree: the core reuses it instead of reading the screen again (native traces show an
   * assertion's screen with it). Never reads the device.
   */
  lastTree?(): UITree | null;

  /** Presses a key. Only called for keys whose capability the driver declares. */
  press(key: Key, opts?: PressOptions): Promise<void>;
  /** PNG bytes of the viewport or one element (`screenshot.element`). */
  screenshot(opts?: { readonly element?: ElementRef }): Promise<Uint8Array>;

  /** Returns and clears logs collected since the last call. */
  drainLogs(): Promise<readonly LogEntry[]>;

  /** Emits an OS-level lifecycle or environment event (`platform.events`). */
  emit?(event: PlatformEvent): Promise<void>;

  /**
   * Starts screen recording (`video`) into the worker's artifacts directory. Throws when it can
   * not start; the runner then runs the test without a video.
   */
  startRecording?(opts?: RecordingOptions): Promise<void>;
  /**
   * Stops recording and returns the file path of the video. The caller owns the file from then
   * on: it moves it next to the test's results or deletes it. When it throws (no usable video),
   * the recording is over all the same: the driver has removed what it recorded and can record
   * again. When `opts.signal` aborts (saving would exceed the teardown budget), stop
   * finalizing and copying, discard the recording and throw.
   */
  stopRecording?(opts?: { readonly signal?: AbortSignal }): Promise<string>;
  /**
   * Stops recording and deletes the video without finalizing or copying it: what the runner
   * calls when the video will not be kept (a passing test under `retain-on-failure`). Without
   * it, the runner calls `stopRecording` and deletes the file.
   */
  discardRecording?(): Promise<void>;

  /**
   * Deep links. Present when the driver declares `deeplink.launch`; `open` present exactly when
   * it declares `deeplink.open`.
   */
  readonly deepLinks?: DriverDeepLinks;

  /**
   * System text entry (`text.input`). Present exactly when the driver declares `text.input`.
   */
  readonly text?: DriverTextInput;

  /** The underlying tool handle for `app.platformOnly` (Playwright `Page`, WebdriverIO `Browser`). */
  escapeHatch(): unknown;
}

/**
 * System text entry: how the platform puts text into an editable field, the way its own
 * keyboards (on-screen, IME, remote apps) do. The core reaches fields with real D-pad presses
 * first, then calls these; it verifies the result and closes a keyboard `replace` left open.
 * Text never goes through synthetic in-app events (VISION decision 17).
 */
export interface DriverTextInput {
  /**
   * Whether system text entry is active now: a system keyboard is on screen, or (web, where TV
   * keyboards have no DOM) an editable element holds focus.
   */
  isOpen(): Promise<boolean>;
  /**
   * Replaces the whole text of `field`, the focused editable element, with `text` (`''`
   * clears it). Never submits. May open the system keyboard.
   */
  replace(field: ElementSnapshot, text: string): Promise<void>;
  /**
   * Inserts `text` at the caret of active text entry. May open the system keyboard. `field` is
   * the focused editable element as the core sees it (its `value` included), or `null` when the
   * core sees none (a system keyboard holds focus).
   */
  insert(text: string, field: ElementSnapshot | null): Promise<void>;
  /** Deletes `count` characters before the caret of active text entry. `field` as in `insert`. */
  deleteBackward(count: number, field: ElementSnapshot | null): Promise<void>;
  /** Triggers the keyboard's action key (Search, Done, Go) of active text entry. */
  submit(field: ElementSnapshot | null): Promise<void>;
  /** Closes the system keyboard if one is on screen, keeping the text. */
  close(): Promise<void>;
}

/**
 * Translates the canonical deep link a test uses (`launch({ deepLink })`, `openDeepLink`) into
 * one platform's input. Set as `deepLink` in a platform's app config; what `T` is depends on
 * the platform (a URL or path string, an Android intent).
 */
export type DeepLinkMapper<T> = (link: URL) => T;

/** Options of {@link Driver.start}. */
export interface DriverStartOptions {
  /** Aborted when the run is stopped while the driver is still starting. */
  readonly signal?: AbortSignal;
}

/** Options of {@link Driver.stop}. */
export interface DriverStopOptions {
  /** Aborted when the teardown is out of time: what is still running is killed, not awaited. */
  readonly signal?: AbortSignal;
}

/** Options of {@link Driver.startRecording}. */
export interface RecordingOptions {
  /**
   * Frame size, from Playwright's `video: { mode, size }`. Drivers that record a device screen
   * at its own resolution ignore it.
   */
  readonly size?: { readonly width: number; readonly height: number };
  /**
   * Frames per second, from Playwright's `video: { mode, fps }`. Drivers that record at the
   * device's own rate ignore it.
   */
  readonly fps?: number;
}

/** Per-platform app config from the user's toets config. */
export interface AppTargetConfig {
  readonly [key: string]: unknown;
}

export interface DriverCreateContext {
  readonly app: AppTargetConfig;
  /** Directory relative paths in `app` (APKs, app bundles) resolve against. Default: the cwd. */
  readonly configDir?: string;
  /** Present for device-backed platforms. */
  readonly device?: DeviceLease;
  readonly workerIndex: number;
  /** Directory for this worker's artifacts (videos, logs). */
  readonly artifactsDir: string;
  /**
   * Whether the target runs without a visible window: Playwright's `headless` in the test
   * runner (`--headed` sets `false`). `undefined` means the driver's default. Drivers apply it
   * where the platform can and ignore it elsewhere (their docs say which).
   */
  readonly headless?: boolean;
  readonly log: (message: string) => void;
}

/** What {@link DriverModule.createDeviceProvider} receives besides the driver options. */
export interface DeviceProviderContext {
  /**
   * Whether devices boot without a window (Playwright's `headless`). `undefined` means the
   * provider's default. Applies to devices the provider boots; running devices keep theirs.
   */
  readonly headless?: boolean;
  /**
   * The warm device registry with this run's reuse policy (`devices: { mode: 'managed', reuse }`).
   * Managed providers adopt, register and release their devices through it. Default: a pool
   * with the `never` policy.
   */
  readonly pool?: DevicePool;
}

/**
 * What a driver package exports as `default`. `@toets/test` loads driver packages lazily so
 * users install only the platforms they target.
 */
export interface DriverModule<Options = Record<string, unknown>> {
  readonly platform: Platform;
  createDriver(options: Options, ctx: DriverCreateContext): Promise<Driver>;
  /** Device-backed platforms provide a provider for the `managed` device mode. */
  createDeviceProvider?(options: Options, ctx?: DeviceProviderContext): DeviceProvider;
}
