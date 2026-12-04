# Android TV devices

Each worker holds one emulator for its lifetime. Where it comes from is the device provider's job; the driver only needs its serial.

## managed

toets creates, boots and snapshots emulators itself, and keeps them warm between runs as the reuse policy allows (see Warm devices in `@toets/test`).

- **AVD**: `toets_<model>_api<level>_<tag>` (e.g. `toets_tv_1080p_api34_android-tv`), created with `avdmanager` from an installed system image. toets never downloads images; a missing one fails with the exact `sdkmanager` command.
- **Clean snapshot**: on first use the AVD is cold-booted once and saved as the `toets_clean` snapshot. Creation is locked across worker processes. A snapshot counts only once it is saved completely: one cut short by a stopped run is deleted and made again, and the emulator that made it is stopped.
- **Workers** boot `-read-only` instances from `toets_clean`: several run at once, none can change the snapshot, and boots take seconds instead of minutes. Each console port is leased with a lock, so parallel workers and checkouts never boot on the same port.
- **Warm emulators** (`reuse: 'session'`, the local default, or `'always'`) stay up when a worker is done, detached from it, and the next worker adopts one that matches: same AVD, window mode and `emulatorArgs`, not held by anyone. It is adopted as it is, with the app and the UiAutomator2 server still installed; toets does not reload the snapshot (read-only instances refuse snapshot loads, and restarting would lose both). Emulators of the same AVD with other settings are stopped (unless kept under `always` and this run is not). With `reuse: 'never'` (CI) each worker boots a fresh emulator and stops it when it exits.
- **Stopping**: `adb emu kill` (5 s), then SIGKILL to the emulator's process group when it is not gone within 10 s. A boot cut short by a stopped run is stopped the same way, and an emulator that is not kept warm dies with its worker, however the worker ends. Each emulator writes its output to `<avdHome>/<avd>.avd/toets-emulator-<port>.log`, started empty with every boot.
- **Window**: emulators boot without a window (`-no-window`) unless Playwright's `headless` is off: `npx playwright test --headed`, or `use: { headless: false }` in the config or project. The window mode is part of the match: switching to `--headed` stops the warm headless emulators and boots new ones with a window.
- **Start**: the Appium server starts while the emulator boots and the APK installs. The install is skipped when the same `.apk` is still installed from the last run on that emulator.

```ts
import { platforms } from '@toets/test';

platforms.androidTV({
  model: 'tv_1080p',
  osVersion: '34',
  devices: { mode: 'managed', reuse: 'always' },
  managed: { emulatorArgs: ['-gpu', 'swiftshader_indirect'] },
});
```

| `managed` option | Default                        |
| ---------------- | ------------------------------ |
| `imageTag`       | `android-tv` (or `google-tv`)  |
| `abi`            | host architecture              |
| `bootTimeoutMs`  | `300000`                       |
| `basePort`       | `5554` (worker `n` from `+2n`) |
| `emulatorArgs`   | none                           |
| `avdHome`        | `ANDROID_AVD_HOME`             |

## external

You start the emulators and own their state: toets does not reset them, so app data from earlier runs stays until a test launches with `clearData` or calls `app.reset()`. toets hands them out by worker slot (Playwright's parallel index), so a replacement worker gets the same emulator (`TOETS_DEVICES=emulator-5554,emulator-5556`) (`devices: { mode: 'external' }`, see `@toets/test`). The driver waits for boot on start.

## command

A lease broker or device farm leases and releases devices through commands that print JSON (see `@toets/test`). Return the `adb` serial as the address. `prepareAndroidDevice(serial)` waits for boot and reports API level and whether it is a TV, so a broker integration can fail fast.

## CI

Android emulators need hardware acceleration: Linux with KVM (`/dev/kvm` accessible) or macOS. Cache the SDK system image and the AVD directory (it holds `toets_clean`) between runs to skip the cold boot. Emulators are never kept warm on CI (`reuse` defaults to `never` when `CI` is set).

## Trap

App data and device state are separate. `app.reset()` clears app data (`pm clear`); it does not undo device-level changes such as settings a test toggled, and a warm emulator carries them into the next run. Run with `TOETS_REUSE=never` to start from `toets_clean` again.
