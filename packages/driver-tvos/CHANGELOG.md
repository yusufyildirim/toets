# @toets/driver-tvos

## 0.5.0

### Minor Changes

- b8be412: Native reruns start warm: managed emulators and simulators stay up between runs as one reuse policy allows, and the app install is skipped when nothing changed.
  
  - **One reuse policy for every platform.** `devices: { mode: 'managed', reuse: 'never' | 'session' | 'always' }`, or `TOETS_REUSE`. `session` (the local default) keeps devices warm for one CLI run or a whole UI mode, watch mode or VS Code session; `never` (the default when `CI` is set) gives every worker a fresh device and stops it; `always` keeps devices up until you stop them. An unknown value fails with `INVALID_DEVICE_REUSE`. **Breaking:** the Android TV `managed.reuse` and the tvOS `managed.keepBooted` options are removed: use `reuse`.
  - **The device session.** `defineConfig` prepends a global setup that opens the session and stops its devices in global teardown (all at once, bounded), plus orphans of sessions that were killed before theirs. A web-only run ends at once. Workers still running when it ends (UI mode closed mid-run) stop their device on release. Without a session (no `defineConfig`, the MCP server) `session` acts as `never` everywhere. A device that does not stop stays registered for the next session to retry.
  - **Never shared, across workers and checkouts.** A machine-wide registry and per-device lease locks (in `TOETS_STATE_DIR`) decide which warm device a worker may adopt: one no one holds, of the same session, of an ended session, or kept with `always`. Locks are owner-checked files taken over only from dead processes, and every decision is made on the device's record as read under its lock. A device kept under `always` stays kept when a `session` run borrows it, and `never` runs leave it alone. tvOS workers adopt a warm simulator in any slot first, then take their own slot or the next free one (`TVOS_NO_FREE_SIMULATOR` when all 16 are held).
  - **Install skip.** The app is not reinstalled when the local build (content hash of the `.apk`, or of every file and symbolic link in the `.app`) and the device's install (Android code path and update time, tvOS bundle container) match what toets installed last time on that device while it stayed warm.
  - **Leftovers are undone.** Device state a killed worker leaves behind (Android network off, a running `screenrecord`, `adb reverse` ports; a tvOS launch payload in user defaults) is noted per device and undone when the next worker starts on it.
  - `@toets/driver-android-tv`: a warm emulator is adopted as it is, without a snapshot load (read-only instances refuse it, and the restart that followed lost the app and the UiAutomator2 server). The window mode is part of the match, so `--headed` no longer adopts a headless emulator. Warm emulators run detached with their output in a log file, so they survive the worker. Parallel workers no longer race for the same emulator. `start` overlaps the Appium server start with the boot wait and install.
  - `@toets/driver-tvos`: `start` overlaps the Appium server start with the install.
  - `@toets/core`: `DevicePool`, `resolveDeviceReuse`, `runStopCommand`, `startDeviceSession` / `endDeviceSession` (`@toets/core/runner`), `installAppIfChanged`, `artifactFingerprint`, `DeviceJournal`, `tryLock` / `withFileLock` (`DEVICE_LOCK_TIMEOUT`), `toetsStateDir`; `DeviceProviderContext.pool` and the `reuse` field of the managed `DeviceSelection`.

### Patch Changes

- 202a580: Package `homepage` points at the package's page on the docs site (https://yusufyildirim.github.io/toets/), and every README links to it.
- 7e454ee: Native traces: every toets assertion now has its own snapshot of the device screen, passed or failed, reusing the tree it read (no device round trip when the screen is unchanged). The mirror page's calls no longer show as `Evaluate` and `Set viewport size` steps under actions: they are in Playwright's hidden API call groups, in the trace viewer, UI mode and reports. `--debug=cli` no longer hangs a traced device test: toets resumes and leaves out the mirror page with a `warning`.
  
  Playwright's `screenshot` option now comes from the device on Android TV and tvOS, with or without a trace: `defineConfig` hands it to toets and turns Playwright's off on device projects, and a failed test's screenshot is the screen it failed on, whatever failed it. A file's `test.use({ screenshot: 'off' })` turns it off. Web keeps Playwright's own.
  
  Coordinates: a UI tree's viewport keeps the SDK's `pixelRatio`, and Android TV trees report `pixelRatio: 1` (pixel bounds), so the mirror page, element screenshots and masks scale correctly when the viewport is smaller than the screen. All three share one scale: without a `pixelRatio`, the screenshot over the viewport when that is uniform, else 1 (a ratio that is no positive number is ignored). Drivers can implement `lastTree()` so the core reuses their latest read.
- 9402c00: Stopping a native run is clean and fast, however it is stopped: UI mode Stop, a closed window, Ctrl+C, a VS Code disconnect, a teardown timeout or a hard kill. A worker still starting aborts the device boot, WebDriverAgent build, Appium start, session and every host tool they run; a failed start step stops the others at once; teardown fits Playwright's budget, with part of it kept for releasing the device; a process reaper stops what a killed worker started, runs `command` releases and ends its device session. Only processes provably started by toets are ever signalled (a reused pid is never touched), and a clean exit releases each lease exactly once. Half-booted devices are never kept warm, a clean Android snapshot cut short is made again, a video that will not be kept is discarded without being saved, and saving the video or failure dump of a stopped or timed-out test is bounded by its timeout.
  
  For driver authors, `@toets/core` adds `spawnProcess` and `runProcess`, `stopProcessGroups`, a `Teardown` (with `boundedStep`) that both native drivers stop through, `startLocalAppiumServer` shared by the Appium drivers, and `Driver.stop({ signal })`. `WarmDevice.pid` is replaced by `process` (the device's process group with its start time).
- 6fdf5a9: Playwright's own options and reporting surfaces now mean the same on every platform.
  
  - **Video is Playwright's `video` option.** `use: { video: ... }` records on web, Android TV and tvOS with every Playwright mode (`on`, `retain-on-failure`, `on-first-retry`, `on-all-retries`, `retain-on-first-failure`, `retain-on-failure-and-retries`). The recording is moved to the test's output folder (`video.webm` / `video.mp4`) and attached as `video`; nothing is left in the worker artifacts folder. `video: { size, fps }` sets the web frame size and rate. As in Playwright, a timed-out or stopped test keeps its video under the `retain-*` modes. A recording that fails to start, stop or move never fails the test or replaces its error: it adds a `warning` annotation instead. **Breaking:** the `toets.video` option is removed: move it to `use.video`. On web, `use.video` used to be ignored.
  - **`headless` and `--headed` show the device where the platform can.** Web launches Chromium with Playwright's `headless` (a project's `launchOptions.headless` still wins). Android TV managed emulators boot with a window when `headless` is off. tvOS always shows the Simulator window (XCUITest's headless mode would quit every simulator window). **Breaking:** the Android TV `managed.headless` option is removed: use `--headed` or `use: { headless: false }`.
  - **Per-step artifacts attach to their step.** `toets.steps` screenshots and snapshots are named `screenshot` and `snapshot` and appear on the action they follow in UI mode, the trace viewer and the HTML report (they were `step-screenshot` / `step-snapshot` on the test). They are file-backed, so UI mode's live trace no longer carries them inline.
  - **A stopped run is not a failure.** An interrupted test (UI mode Stop, Ctrl+C) no longer takes a failure dump from the device.
  - `@toets/core`: `DriverCreateContext.headless`, `DeviceProviderContext` (second argument of `createDeviceProvider`), `TargetConfig.headless` and `RecordingOptions` (argument of `startRecording`).
  - Recorders clean up when a recording fails: Android TV ends the recording even when the device can not stop `screenrecord` (later recordings in the worker no longer fail) and removes joined segments, tvOS removes an empty recording, web removes the file when the screencast can not stop.
  - `@toets/driver-android-tv`: **Breaking:** the driver option `video` (bit rate, `ffmpeg`) is renamed `recording` (type `ScreenRecordOptions`, `AndroidTvScreenRecordOptions` from `@toets/test`), so it no longer reads as a second video switch. `ManagedProviderOptions` adds `headless` to the provider's settings.
- Updated dependencies [279ba0c]
- Updated dependencies [202a580]
- Updated dependencies [6a26314]
- Updated dependencies [a4fef21]
- Updated dependencies [7e454ee]
- Updated dependencies [9402c00]
- Updated dependencies [4caa1d8]
- Updated dependencies [e138a0c]
- Updated dependencies [6fdf5a9]
- Updated dependencies [e6ec8e5]
- Updated dependencies [1c3fe94]
- Updated dependencies [b8be412]
  - @toets/core@0.5.0
  - @toets/protocol@0.5.0

## 0.4.0

### Patch Changes

- 80366a3: Fix cross-platform TV device edge cases uncovered while bringing up Android TV and tvOS CI:
  
  - `@toets/core`: retry `UP`/`DOWN` once in `focus.navigateTo` and `focus.pressUntilFocused` when an editable text field consumes the first press on its caret.
  - `@toets/test`: extend the first test's timeout during cold worker startup (emulator/simulator boot, WDA build) and restore the test's full timeout once the worker is ready.
  - `@toets/driver-tvos`: recover stale WebDriverAgent build locks whose owner process exited; wait for the fullscreen keyboard to dismiss in `text.close()` (failing on timeout) and restore text cleanly when the keyboard opens empty or with a placeholder.
  - `@toets/driver-android-tv`: fall back from `x86_64` to `x86` TV system images on non-arm64 hosts, pass `ANDROID_AVD_HOME` explicitly to `avdmanager` and `emulator`, and verify `service check activity` in `waitForBoot` so devices with a crashed `system_server` are not treated as ready.
- 65a27a1: Fix issues found integrating toets into a React Native TV app (react-native-tvos 0.88, Fabric, React 19, npm):
  
  - `@toets/protocol`: launch tokens allow one session at a time instead of one session ever. After the app closes its session (a page reload, a JS reload or restart), the same launch reconnects with its token until the host closes the session or calls the new `SdkHost.revokeToken()`.
  - `@toets/core`: when the app reloads, the core waits for it to reconnect (up to `timeouts.sdkConnectMs`) and attaches the new session; reads wait meanwhile. `focus.pressUntilFocused` and `navigateTo` accept a non-focusable target (a button's text label) once the element around it holds focus.
  - `@toets/driver-tvos`: recreate `Documents`, `Library/Caches`, `Library/Preferences` and `tmp` after `mobile: clearApp` (`launch({ clearData })`, `app.reset()`), so React Native debug builds can write the Metro bundle again. Start Appium with a private `APPIUM_HOME` that links the pinned XCUITest driver, wherever npm or yarn hoisted it.
  - `@toets/driver-android-tv`: new `reversePorts` option for extra host ports such as Metro's `8081`. Managed emulators that refuse a snapshot load in `-read-only` mode (`reuse: true`, reused workers) are restarted from the clean snapshot; an emulator that can not be reset is replaced.
  - `@toets/sdk`, `@toets/sdk-react-native`, `@toets/protocol`: `engines.node` is `>=18`, so apps pinned to older Node versions can install them.
- 7143d72: Fix `fill` on a tvOS email field failing with `TVOS_NO_TEXT_FIELD` on slow simulators: walking the previously-used-emails list to "Enter New..." no longer eats the keyboard-open window, and the keyboard is checked once more before giving up.
- Updated dependencies [80366a3]
- Updated dependencies [65a27a1]
  - @toets/core@0.4.0
  - @toets/protocol@0.4.0

## 0.3.0

### Minor Changes

- e75a122: Deep links. `app.launch({ deepLink })` starts the app from a link (new capability `deeplink.launch`: web, Android TV, tvOS), combined with `state`, `flags` and `clearData`; `app.openDeepLink(url)` delivers a link to the running app (`deeplink.open`: Android TV, tvOS). Tests use one canonical absolute URL; each driver's `deepLink` mapper (`DeepLinkMapper<T>`) translates it: a page path on web, a URI or an intent (`AndroidDeepLink`: action, categories, MIME type, typed extras) on Android TV and Fire TV, a URL on tvOS. Android starts the intent with `am start -p <package>` so the app's intent filters resolve it; tvOS opens the URL through XCTest and passes the launch payload in the app's user defaults; web loads the link's page with the payload in an init script. Step titles and failure dumps show the translation (`last launch`, `last deep link`). New error codes `DEEPLINK_INVALID`, `DEEPLINK_UNHANDLED`, `APP_NOT_LAUNCHED`. MCP: `launch` takes `deepLink`, new `open_deep_link` tool, `capabilities` reports deep link support.
- d1ed8c3: Text input. `locator.fill(text)` and `app.keyboard` (`type`, `erase`, `submit`) enter text like a user: system text fields through the platform's text entry (new `text.input` capability: CDP `insertText` on web, UiAutomator2 on Android TV, XCUITest on tvOS), app-drawn keyboards declared with `defineKeyboard()` in the new `keyboards` option, typed key by key with the remote. New matchers `toHaveValue` and `expect(app.keyboard).toBeOpen()`; `{ mask: true }` hides secrets in reports. Snapshots show `editable`, `secure` and `value` and collapse declared keyboards to one line; failure dumps name the open keyboard. Protocol 1.1: nodes carry `editable`, `value` and `secure` (masked). MCP: `fill`, `type`, `erase` and `submit` tools. New error codes `NO_KEYBOARD`, `AMBIGUOUS_KEYBOARD`, `CHAR_NOT_ON_KEYBOARD`, `TEXT_NOT_ENTERED`, `KEYBOARD_ACTION_MISSING`, `NOT_EDITABLE`, `SECURE_FIELD`, `DUPLICATE_KEYBOARD`. With the SDK on, a native element holding focus without a framework focus event (a react-native-tvos `TextInput` on tvOS) counts as focused. Android TV sends D-pad keys and `SELECT` from the D-pad input source, like a remote, so focus leaves a focused `EditText`. Fixes the W3C element key the Android TV and tvOS drivers read.
- dcd62ec: Breaking: remove `focusWaitMs`. The tvOS driver no longer waits for native focus before each press; apps with a JS focus engine paid the full wait on every press. tvOS still drops presses until a new screen holds focus: assert focus on it (`toBeFocused`) before pressing. `TvosSession` no longer needs `getActiveElement`.

### Patch Changes

- c4e4967: Bump `appium` to 4.0.1 (session and plugin lifecycle fixes).
- Updated dependencies [e75a122]
- Updated dependencies [d1ed8c3]
  - @toets/core@0.3.0
  - @toets/protocol@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [a6ff1a2]
  - @toets/core@0.2.0
  - @toets/protocol@0.2.0

## 0.1.0

### Minor Changes

- 9fbc939: Initial release.

### Patch Changes

- Updated dependencies [9fbc939]
  - @toets/core@0.1.0
  - @toets/protocol@0.1.0
