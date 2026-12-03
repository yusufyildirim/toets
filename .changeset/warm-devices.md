---
'@toets/test': minor
'@toets/core': minor
'@toets/driver-android-tv': minor
'@toets/driver-tvos': minor
---

Native reruns start warm: managed emulators and simulators stay up between runs as one reuse policy allows, and the app install is skipped when nothing changed.

- **One reuse policy for every platform.** `devices: { mode: 'managed', reuse: 'never' | 'session' | 'always' }`, or `TOETS_REUSE`. `session` (the local default) keeps devices warm for one CLI run or a whole UI mode, watch mode or VS Code session; `never` (the default when `CI` is set) gives every worker a fresh device and stops it; `always` keeps devices up until you stop them. An unknown value fails with `INVALID_DEVICE_REUSE`. **Breaking:** the Android TV `managed.reuse` and the tvOS `managed.keepBooted` options are removed: use `reuse`.
- **The device session.** `defineConfig` prepends a global setup that opens the session and stops its devices in global teardown, plus orphans of sessions that were killed before theirs.
- **Never shared, across workers and checkouts.** A machine-wide registry and per-device lease locks (in `TOETS_STATE_DIR`) decide which warm device a worker may adopt: one no one holds, of the same session, of an ended session, or kept with `always`. tvOS workers move to the next free simulator slot when theirs is held (`TVOS_NO_FREE_SIMULATOR` when all 16 are).
- **Install skip.** The app is not reinstalled when the local build (`.apk` content hash, `.app` file listing) and the device's install (Android code path and update time, tvOS bundle container) match what toets installed last time.
- **Leftovers are undone.** Device state a killed worker leaves behind (Android network off, a running `screenrecord`, `adb reverse` ports; a tvOS launch payload in user defaults) is noted per device and undone when the next worker starts on it.
- `@toets/driver-android-tv`: a warm emulator is adopted as it is, without a snapshot load (read-only instances refuse it, and the restart that followed lost the app and the UiAutomator2 server). The window mode is part of the match, so `--headed` no longer adopts a headless emulator. Warm emulators run detached with their output in a log file, so they survive the worker. Parallel workers no longer race for the same emulator. `start` overlaps the Appium server start with the boot wait and install.
- `@toets/driver-tvos`: `start` overlaps the Appium server start with the install.
- `@toets/core`: `DevicePool`, `resolveDeviceReuse`, `startDeviceSession` / `endDeviceSession` (`@toets/core/runner`), `installAppIfChanged`, `DeviceJournal`, `withFileLock`, `toetsStateDir`; `DeviceProviderContext.pool` and the `reuse` field of the managed `DeviceSelection`.
