# Reporting

toets reports through Playwright: every action is a step, artifacts are attachments, and a parity matrix shows which test ran where.

```text
toets parity (10 tests): web: 10 passed; tvos: 6 passed, 4 skipped
  differs: navigation.spec.ts > color keys work: web passed, tvos skipped (requires key.color: not available on tvos)
Parity matrix: toets-report/parity.md
```

## Steps and attachments

- **Steps:** `launch`, `press SELECT`, `pressUntilFocused RIGHT getByTestId('rail-0-card-2')`, `repeat RIGHT x3`, `platformOnly web`. Overridden keys read `press FAST_FORWARD (override: hold RIGHT 800ms)`.
- **On failure:** `toets-failure` (the [failure dump](../../core/docs/failure-dumps.md)) and `toets-screenshot`. A stopped run (UI mode's Stop, Ctrl+C) is `interrupted`, not failed: no dump.
- **Always, when present:** `toets-logs` (app and driver logs) and `toets-network.har` (the test's mock server traffic as HAR 1.2, failed requests included).
- **Optional per step:** `toets: { steps: { screenshot: true, snapshot: true } }` attaches `screenshot` and `snapshot` to every action step, so UI mode, the trace viewer and the HTML report show each one on the action it follows.
- **Video:** `video` (Playwright's option) attaches `video` where the driver supports `video`.

## Playwright options on every platform

toets reads Playwright's own options, so they mean the same on every project:

```ts
// playwright.config.ts
import { defineConfig, platforms } from '@toets/test';

export default defineConfig({
  app: {
    web: { url: 'http://localhost:8080' },
    androidTV: { package: 'com.example.tv' },
  },
  use: { video: 'retain-on-failure' },
  projects: [platforms.web(), platforms.androidTV({ use: { headless: false } })],
});
```

| Option                          | web                   | Android TV                                  | tvOS                                         |
| ------------------------------- | --------------------- | ------------------------------------------- | -------------------------------------------- |
| `video` (every mode)            | page screencast, WebM | `screenrecord`, MP4                         | `simctl io recordVideo`, MP4                 |
| `video: { size, fps }`          | frame size and rate   | ignored: the device resolution and rate     | ignored: the device resolution and rate      |
| `headless` (`--headed`)         | browser window        | emulator window, for emulators toets boots  | no effect: the Simulator window always shows |
| `trace` (`--trace on`, UI mode) | full Playwright trace | steps, attachments, step artifacts          | steps, attachments, step artifacts           |
| `screenshot`                    | Playwright's own      | no effect: use `steps` and the failure dump | no effect: use `steps` and the failure dump  |

Video follows Playwright's modes exactly (`on`, `retain-on-failure`, `on-first-retry`, ...): the recording runs while the `app` fixture is in use and is moved to the test's output folder as `video.webm` or `video.mp4`. As in Playwright, any outcome other than the expected one counts as a failure for the `retain-*` modes: a timed-out or stopped (`interrupted`) test keeps its video, showing what the app was doing, while a `test.fail()` test that fails as expected does not. `video: { show }` (Playwright's action overlay) applies to Playwright's own browser videos only.

Video is a report artifact and never changes a test's result. A recording that fails to start, stop or move (some emulator images have no video encoder; a very short tvOS recording can come out empty) leaves the test as it was and adds a `warning` annotation, such as `video: the recording could not be stopped: ...`, shown in the HTML report and UI mode.

## Parity matrix

Written to `toets-report/parity.md` and `parity.json` next to the config after every run, one row per test and one column per toets project:

```md
| Test                              | web    | tvos                                                |
| --------------------------------- | ------ | --------------------------------------------------- |
| navigation.spec.ts > color keys   | passed | skipped (requires key.color: not available on tvos) |
| navigation.spec.ts > fast forward | passed | passed [overrides: FAST_FORWARD = hold RIGHT 800ms] |
```

Configure with `parityReport: { outputFile, summary }` (`outputFile` is relative to the config file, like Playwright reporter paths) or turn it off with `parityReport: false`.

## Principles

- **Parity is a first-class result.** A suite that is green everywhere but skips half its tests on one platform is not done; the matrix makes that visible.
- **Overrides are flagged, not hidden.** A test that only passes because a key is performed differently says so.

## TV traps

- **A running device keeps its window.** `headless` applies when toets boots the device; a warm emulator is adopted only with the same window mode (others are stopped and booted again), and an `external` device stays as it is. tvOS always shows the Simulator window: XCUITest's headless mode would quit the Simulator app and every other simulator window with it.
- **Video costs device time.** Recording runs on the device during the test; prefer `retain-on-failure` or `on-first-retry` over `on`.
- **`--reporter` replaces the config's reporters.** Passing `--reporter=list` on the command line replaces every configured reporter, including the parity reporter. Configure reporters in the config file instead.
