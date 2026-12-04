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

| Option                          | web                   | Android TV                                          | tvOS                                                |
| ------------------------------- | --------------------- | --------------------------------------------------- | --------------------------------------------------- |
| `video` (every mode)            | page screencast, WebM | `screenrecord`, MP4                                 | `simctl io recordVideo`, MP4                        |
| `video: { size, fps }`          | frame size and rate   | ignored: the device resolution and rate             | ignored: the device resolution and rate             |
| `headless` (`--headed`)         | browser window        | emulator window, for emulators toets boots          | no effect: the Simulator window always shows        |
| `trace` (`--trace on`, UI mode) | full Playwright trace | [mirror page](#native-traces-the-mirror-page) trace | [mirror page](#native-traces-the-mirror-page) trace |
| `screenshot`                    | Playwright's own      | the mirror page, while a trace records              | the mirror page, while a trace records              |

Video follows Playwright's modes exactly (`on`, `retain-on-failure`, `on-first-retry`, ...): the recording runs while the `app` fixture is in use and is moved to the test's output folder as `video.webm` or `video.mp4`. As in Playwright, any outcome other than the expected one counts as a failure for the `retain-*` modes: a timed-out or stopped (`interrupted`) test keeps its video, showing what the app was doing, while a `test.fail()` test that fails as expected does not. `video: { show }` (Playwright's action overlay) applies to Playwright's own browser videos only.

Video is a report artifact and never changes a test's result. A recording that fails to start, stop or move (some emulator images have no video encoder; a very short tvOS recording can come out empty) leaves the test as it was and adds a `warning` annotation, such as `video: the recording could not be stopped: ...`, shown in the HTML report and UI mode.

## Native traces: the mirror page

On Android TV and tvOS, a recording `trace` (`--trace on`, `retain-on-failure`, UI mode, ...) shows the device in Playwright's trace viewer and UI mode as it does a web page: a filmstrip, before and after snapshots of each action, element highlighting, Pick locator, and a live view of the running test in UI mode.

toets shows the device screen on a hidden page of a headless Chromium, the mirror page. After every top-level action (`launch`, `press`, `pressUntilFocused`, ...) it takes a screenshot and the UI tree, and shows both on the page: the screenshot, with one transparent element per tree node laid over it at its bounds. Playwright traces that page like any other, so a snapshot is the device screen with the tree on top. The focused element has a magenta outline.

- **Pick locator gives toets locators.** The tree's elements carry only the test ID (in `testIdAttribute`) and their text, so picked locators are `getByTestId(...)` and `getByText(...)`, which work on every platform. State is in `data-toets-*` attributes (`data-toets-focused`, `data-toets-disabled`, ...), never in roles or labels.
- **What a snapshot shows.** An action's snapshot is the screen once it finished. Actions toets runs inside another (the presses of `pressUntilFocused`, the keys of a `fill`) show their parent's screen; actions inside your own `test.step` or page object method are top-level and each show their own. An assertion shows the screen of the action before it, unless it fails: a failed toets action or assertion shows the screen at the failure, and any other failure (a plain `expect`, a thrown error, a timeout) ends the trace on the screen the test stopped on.
- **Evaluate steps.** Each sync is an `Evaluate` call on the mirror page, listed under its action, and the page loads once per test (a `Navigate` step in Before Hooks).
- **Costs.** One screenshot and one tree per top-level action while the trace records, and about 0.7 MB per action at 1920x1080, plus the [console and network](#console-and-network) the test produced. Prefer `on-first-retry` or `retain-on-failure` over `on` outside UI mode. No trace recording, no mirror page: nothing changes in an untraced run.
- **Needs Playwright's Chromium.** The mirror page runs in the Chromium of the `playwright` package (`npx playwright install chromium`, also on CI), launched once per worker with none of your `launchOptions` or context options. Without it the test runs on and gets a `warning` annotation (`trace: no mirror page, Playwright's Chromium is not installed ...`); the trace then has steps and attachments only.
- **Playwright's `screenshot` captures the mirror page** while a trace records, as Playwright takes it: when the test function ends, before toets's teardown. It shows the screen after the last toets action, or at a failed toets action or assertion; after any other failure it can be a step behind, so the failure dump's `toets-screenshot` is the screen to trust. Without a trace it has no effect; use `steps` and the failure dump.
- **Not in Playwright Inspector.** Under `PWDEBUG=1` toets starts no mirror page, so Inspector does not step through it.

```ts
// playwright.config.ts
import { defineConfig, platforms } from '@toets/test';

export default defineConfig({
  app: { tvOS: { bundleId: 'com.example.tv', app: './build/Example.app' } },
  use: { trace: 'on-first-retry' },
  projects: [platforms.tvOS()],
});
```

### Console and network

The mirror page also replays what the app logs and sends as it happens, so the trace's Console and Network tabs fill in at the right place in the timeline, as on web. Each source needs the toets part that sees it; without it the tab stays empty:

| Tab     | Source                                                                         | Shows                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Console | the in-app SDK's `logs` domain ([SDK](../../core/docs/sdk.md))                 | each `console` call of the app, from `app:1`; an uncaught error or unhandled rejection as a page error with the app's own stack        |
| Network | the [mock server](../../mock/docs/concepts.md) (`network.mock`), black-box too | each request sent through `mockUrl`, with its start, duration, status, headers and body, answered or failed when the app's request was |

Each exchange becomes a request of the mirror page that a route holds until the app's exchange ends, so it is no copy of the wire. `toets-network.har` and `toets-logs` stay the exact record:

- **Only what toets sees.** Requests that bypass `mockUrl` (a player's media segments, a native SDK's own client) are not in the trace, nor are device logs (logcat, the simulator log): those are in `toets-logs`.
- **Headers.** Requests lack what browsers do not let a page send (`Cookie`, `Host`, `User-Agent`, ...) and carry Chromium's own (`Accept-Language`, `sec-ch-ua`, `Accept` when the app sent none). Response bodies are decoded, without `content-encoding`; one the mock server could not decode (`bodyCompressed`) is left out.
- **Rows read like a browser's.** Every request is marked fulfilled by a route. A redirect shows its status without its `Location` (the app's next request is a row of its own). Chromium logs `Failed to load resource` for each failed or 4xx/5xx request, as on web. A request still in flight when the test ends shows as aborted.
- **Logs from before the SDK connects** (app start, a first fetch) wait in the SDK and arrive together once it connects, so the console shows them at that point. `toets-logs` keeps each entry's own timestamp.
- **The mirror page is in the Network tab too:** its document and screenshots, from `127.0.0.1`, under All and Image.
- **Limits per test:** the first 5000 app log entries and 1000 requests; audio and video bodies, and request and response bodies past 50 MB in total, are left out. A cut adds a `warning` annotation.
- **Network needs DOM snapshots.** Playwright records network only with DOM snapshots on, so `trace: { snapshots: false }` (or `snapshots: { dom: false }`) records no network, as on web. The console is still replayed when the trace shows the mirror page at all: with `screenshots` on, or another snapshot kind (`aria`, `screen`).
- **Secrets travel with the trace.** Headers and bodies (tokens, `Authorization`) are in it, as in web traces and `toets-network.har`: share traces like those.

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
- **An empty Network tab is not an idle app.** Native traces show only traffic through the mock server: check that every client in the app uses `mockUrl` before reading the tab as complete.
- **A native snapshot is a picture, not the app.** Text the tree does not report (an image's words, a video frame) is in the screenshot but cannot be picked, and a highlighted element sits where the tree says it is, which is where the driver presses.
- **`--reporter` replaces the config's reporters.** Passing `--reporter=list` on the command line replaces every configured reporter, including the parity reporter. Configure reporters in the config file instead.
