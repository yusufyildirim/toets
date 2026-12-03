---
'@toets/test': minor
'@toets/core': minor
'@toets/driver-web': minor
'@toets/driver-android-tv': minor
'@toets/driver-tvos': patch
'@toets/mcp': patch
---

Playwright's own options and reporting surfaces now mean the same on every platform.

- **Video is Playwright's `video` option.** `use: { video: ... }` records on web, Android TV and tvOS with every Playwright mode (`on`, `retain-on-failure`, `on-first-retry`, `on-all-retries`, `retain-on-first-failure`, `retain-on-failure-and-retries`). The recording is moved to the test's output folder (`video.webm` / `video.mp4`) and attached as `video`; nothing is left in the worker artifacts folder. `video: { size, fps }` sets the web frame size and rate. As in Playwright, a timed-out or stopped test keeps its video under the `retain-*` modes. A recording that fails to start, stop or move never fails the test or replaces its error: it adds a `warning` annotation instead. **Breaking:** the `toets.video` option is removed: move it to `use.video`. On web, `use.video` used to be ignored.
- **`headless` and `--headed` show the device where the platform can.** Web launches Chromium with Playwright's `headless` (a project's `launchOptions.headless` still wins). Android TV managed emulators boot with a window when `headless` is off. tvOS always shows the Simulator window (XCUITest's headless mode would quit every simulator window). **Breaking:** the Android TV `managed.headless` option is removed: use `--headed` or `use: { headless: false }`.
- **Per-step artifacts attach to their step.** `toets.steps` screenshots and snapshots are named `screenshot` and `snapshot` and appear on the action they follow in UI mode, the trace viewer and the HTML report (they were `step-screenshot` / `step-snapshot` on the test). They are file-backed, so UI mode's live trace no longer carries them inline.
- **A stopped run is not a failure.** An interrupted test (UI mode Stop, Ctrl+C) no longer takes a failure dump from the device.
- `@toets/core`: `DriverCreateContext.headless`, `DeviceProviderContext` (second argument of `createDeviceProvider`), `TargetConfig.headless` and `RecordingOptions` (argument of `startRecording`).
- Recorders clean up when a recording fails: Android TV ends the recording even when the device can not stop `screenrecord` (later recordings in the worker no longer fail) and removes joined segments, tvOS removes an empty recording, web removes the file when the screencast can not stop.
- `@toets/driver-android-tv`: **Breaking:** the driver option `video` (bit rate, `ffmpeg`) is renamed `recording` (type `ScreenRecordOptions`, `AndroidTvScreenRecordOptions` from `@toets/test`), so it no longer reads as a second video switch. `ManagedProviderOptions` adds `headless` to the provider's settings.
