# Writing a driver

A driver connects toets to one platform. It is a package whose default export is a `DriverModule`; `@toets/test` imports it by name only when a project uses it.

```ts nocheck
import type { DriverModule } from '@toets/core';

const module: DriverModule = {
  platform: 'android-tv',
  async createDriver(options, ctx) {
    return new AndroidTvDriver(options, ctx.app, ctx.device);
  },
  // For `managed` devices; `ctx.headless` is Playwright's `headless` (`--headed` sets false).
  createDeviceProvider: (options, ctx) => new EmulatorProvider(options, ctx?.headless),
};
export default module;
```

## Contract

- **Small and dumb.** A driver answers `query`, `focused`, `tree`, `press`, `launch`, `screenshot` and declares its `capabilities`. It never claims `network.mock` (the core grants it when the mock server is on) or SDK capabilities. Retries, strictness, matchers, navigation, idle and reporting live in core, so every platform behaves the same.
- **Selector semantics are shared.** Answer `query` with `evaluateChain` (and `focused` with `focusedIn`) from `@toets/core` over your tree instead of reimplementing them: the first step searches the whole tree, text matches the deepest element (`matchText`), regexes are stateless (`testRegExp`), `nth` picks among the current matches. A driver that must evaluate elsewhere for speed (the web driver evaluates in the page) keeps exactly these semantics.
- **Stable refs.** `ElementSnapshot.ref` must be the same for one element across `query`, `focused` and `tree`, and stay stable while the element is attached. Focus navigation and `focus.current()` compare refs.
- **One coordinate space.** Bounds and `UITree.viewport` share the tree's coordinate space (points, dp or CSS pixels), with the viewport origin at 0,0. The viewport screenshot may be in device pixels: set `viewport.pixelRatio` (screenshot pixels per tree unit) when you know it, and always when the viewport can be smaller than the screen (Android TV's is derived from what is on screen when the page source has no root size, so it sets 1). Without it, core scales by the screenshot's size over the viewport's when that is one uniform scale (within 1%), and takes bounds to be screenshot pixels when it is not; element screenshots, masks and a native trace's mirror page all use that scale.
- **Reads it can reuse.** A driver that answers `query` and `focused` from one `tree` read implements `lastTree()`: the tree its latest read was computed from (`null` when that read used none). A native trace then shows what an assertion saw without reading the screen again.
- **Reports.** A driver whose app runs in a page of the worker's Playwright browser sets `ownsPlaywrightPage` (only `@toets/driver-web` does): Playwright's own traces and `screenshot` record that page. Leave it unset for anything else, including a browser driven over CDP: `@toets/test` then shows the app in traces through the [mirror page](../../test/docs/reporting.md#native-traces-the-mirror-page) and takes the end-of-test screenshot with `screenshot()`.
- **Launch passes the payload** (`sdkUrl`, `token`, `mockUrl`, `state`, `flags`) to the app in the platform's way (URL parameter, intent extra, launch arguments), always encoded with `encodeLaunchPayloadParam` from `@toets/protocol` (base64url JSON).
- **Deep links.** A driver that declares `deeplink.launch` provides `deepLinks` (`DriverDeepLinks`): `translate(link)` turns the canonical URL into the platform's form through the user's `deepLink` mapper (`DeepLinkMapper<T>`), with a one-line `description` for reports; `launch({ deepLink })` starts the app from it, through the OS so its routing is tested; `open(link)` (with `deeplink.open`) delivers it to the running app. Fail with `DEEPLINK_INVALID` for a mapper result the platform can not open and `DEEPLINK_UNHANDLED` when the app does not handle it.
- **Text entry.** A driver that declares `text.input` provides `text` (`DriverTextInput`): replace, insert, delete backward, submit and close, through the platform's own text entry, into the focused field (the core passes the field as it sees it, `value` included). The core moves focus there with real presses, verifies the result and closes a keyboard `fill` opened. Report fields as `editable` with their `value`, masked (one `•` per character) and `secure` for passwords. Never inject text through the SDK.
- **Devices:** use `DeviceAcquireOptions.parallelIndex` to pick an exclusive device per worker slot.
- **Warm devices.** A `managed` provider keeps devices warm through `DeviceProviderContext.pool` (a `DevicePool` with the run's reuse policy), never through its own bookkeeping, so the policy means the same on every platform:
  - **Acquire**: `pool.adopt(profile, isAlive)` first: it locks a matching warm device, re-reads its record, checks the policy and session, and drops it when `isAlive` says it is down. `profile` is everything fixed at boot that a request must match (image, window mode, boot arguments), encoded unambiguously (`JSON.stringify` of a list). Otherwise `pool.lock(key)` a device, decide on its state and record (`pool.get`, `pool.mayTake`) as read after locking, then `pool.register` it before booting. A failed boot stops the device before the error propagates.
  - **Release**: `pool.release(key)` answers `keep` (the lock is released) or `stop`. After stopping, `pool.forget(key)`; when the stop can not be confirmed, `pool.unlock(key)` instead, so the record stays and the session end retries.
  - **Keys** are machine-wide and equal to the `device` of the driver's `DeviceJournal` and `installAppIfChanged` (`android-tv:emulator-5554`, `tvos:<udid>`): the pool drops install records when it boots or forgets a device, and the journal too when the record says `resetsOnStop`.
  - **Stop commands** in the record run in another process (the session teardown) with a 20 s limit: give `goneExitCodes` for "already stopped", and `process` (the `group` of the `SpawnedProcess` that runs the device) when a host process can be killed instead. It is killed only while the process table shows it is still that process. Spawn a device process without `keep` and call `keep()` once it is registered, so a worker killed in between never leaves it running unrecorded.
  - Drivers note device changes that a killed worker would leave behind in a `DeviceJournal` before making them, undo pending entries on `start`, and clear an entry only once its change is undone.
- **Headless.** `DriverCreateContext.headless` and the `DeviceProviderContext` passed to `createDeviceProvider` carry Playwright's `headless` (`false` with `--headed`, `undefined` when the runner sets none). Apply it where the platform can show or hide a window (a browser, an emulator the provider boots) and document where it has no effect; never fail over it.
- **Recording.** A driver that declares `video` implements `startRecording(opts)` and `stopRecording()`. Record into `DriverCreateContext.artifactsDir`; honor `RecordingOptions.size` and `fps` where the platform can scale and pace the recording, and ignore them otherwise. `stopRecording({ signal })` returns a finished file, which the caller owns from then on (`@toets/test` moves it next to the test's results or deletes it); when `signal` aborts (a stopped run saves for a few seconds at most), discard the recording and throw. `discardRecording()` ends a recording without saving it, for a video that will not be kept. When `stopRecording` throws, clean up first: remove partial files on the host and device and end the recording, so the next `startRecording` works. The runner turns recording errors into a warning, never a test failure.
- **Processes.** Start host processes with `spawnProcess` and `runProcess` from `@toets/core`, never `child_process` directly. Each runs in its own process group and is stopped with it (helpers included), on a normal exit by an exit hook and after a hard kill by the process reaper. Pass `keep: true` (or call `keep()` once the device is registered) only for a device that stays warm. Never signal a process by a pid you recorded: a pid is reused once its process is gone. Stop one you no longer supervise with `stopProcessGroups`, which signals only groups the process table proves are still the ones you started. Shared host daemons (the adb server, CoreSimulatorService) must keep running.
- **Appium.** An Appium-based driver starts its server with `startLocalAppiumServer` (localhost, own process group, ready once it printed that it listens and `/status` answers, killed when the start is aborted) and a private `APPIUM_HOME` from `appiumHome`. The driver package pins Appium and its platform driver and passes their paths, so every Appium driver starts, aborts and stops it the same way.
- **Starting stops when asked.** `start({ signal })` passes the signal to every step that waits (device checks, installs, builds, starting a server); start independent steps with `settleAllOrAbort`, so the first failure stops the others; wrap calls that take no signal (opening a WebDriver session) in `abortable` and close a session that opens late. `stop()` aborts a start in flight and waits for it a few seconds at most. Device providers get the signal in `DeviceAcquireOptions.signal`, pass it to every call they make, stop a device whose boot they abort and unlock a device they locked but did not take.
- **Stopping is fast.** Add a step to a `Teardown` for each resource the moment it is up (`teardown.add('stopping Appium', (signal) => server.stop(signal))`), and have both a failed start and `stop()` run it. Steps run last added first, each with its own time limit, so nothing that started is left out however far the start got. `stop({ signal })` passes the runner's budget to `teardown.run({ signal })`: once it is spent, the remaining steps still start with an aborted signal (kill, don't wait) and are not waited for. Use `boundedStep` for one bounded, abortable step elsewhere. Discard an active recording instead of saving it. Register a booting device with `pool.register` and call `pool.markReady(key)` once it is up, so a boot cut short is never kept warm.
- **Errors** are `ToetsError` with a `hint` and a `docs` slug.

## Runners

`@toets/core/runner` brings a target up and down for a runner: `RunningTarget.start` loads the driver module, picks the device provider (`managed`, `external`, `command`), leases a device, starts the driver, the mock server and the SDK host, and builds the `AppRuntime`. `@toets/test` (per worker) and `@toets/mcp` (per session) both use it, so a target behaves the same in tests and in agent exploration. It also has the small helpers interactive runners need to report like tests: `settleFocus` (wait for a press to land, as `navigateTo` does), `jsString` and `describeKeyOverride`.

## Web drivers

Web drivers share `@toets/core/web`, so a page maps to elements, keys reach it and it launches the same way whichever driver controls the browser:

- **The in-page agent.** `pageAgent(request)` walks the DOM once per call and answers queries, focus and the tree (see the web driver's element mapping). Drivers that evaluate functions (Playwright) pass it directly. Drivers that send expressions over the Chrome DevTools Protocol evaluate `AGENT_SCRIPT` once per document, then `agentExpression(request)`, which returns `null` when the page holds no agent of this version (a new document): install it and ask again. The script is ES5 and feature-detects what engines as old as Chrome 47 lack, so the answers are the same there; a test holds both forms to that.
- **Keys.** `DEFAULT_KEY_MAP`, the `WEB_KEY_PRESETS` of TV runtimes (Tizen, webOS) and `resolveKeyMap(overrides, docs)`, which validates a `keys` option and links its errors to the driver's own docs page. `keyCapabilities` declares only keys the map has.
- **Launch.** `launchUrl` puts the payload into the app URL; `translateWebDeepLink` turns a canonical link into the page URL to load.

## Testing a driver

`@toets/core/testing` has `FakeDriver` (a scripted screen with geometry-based focus), `FakeSdkHost` and `FakeMockServer`. Run the core behaviour against the fake, and keep real-device tests for the mapping your driver owns.

## TV trap: focus is not keyboard focus

On Android TV and tvOS the focused element comes from the platform's focus engine, not from accessibility focus. Read the real focus state (`focused` attribute, `hasFocus`), and never move focus with taps or accessibility actions.
