# The `app` fixture

Every test gets `app`, the app under test on the project's platform. It is the only fixture a toets test needs.

```ts run
import { test, expect, Key } from '@toets/test';

test('opens details', async ({ app }) => {
  await app.launch();
  await app.focus.pressUntilFocused(Key.RIGHT, app.getByTestId('rail-0-card-1'));
  await app.remote.press(Key.SELECT);
  await expect(app.getByTestId('details-title')).toBeVisible();
});
```

## Lifecycle

- **Per worker:** the device lease, driver session, mock server and SDK host start on the first test that needs them and stop when the worker exits; a [warm device](./devices.md#warm-devices) stays up for the next worker. Booting a device once per worker, not per test, is what keeps suites fast. While a worker starts cold, its first test's timeout is temporarily extended so emulator/simulator boot or WebDriverAgent builds do not eat into the test's own timeout budget; once the worker is ready, the test still gets its full configured timeout.
- **Per test:** the harness resets, the app's data does not. Between tests toets closes the SDK session, terminates the app if it was launched, restores a network the test took down, resets mock handlers and recorded requests, and clears key and log buffers. What the app persisted (storage, cookies, sign-in tokens, onboarding flags, settings) stays, so the next test in the worker starts with it unless it launches with `clearData` ([trap below](#tv-trap-app-data-carries-over-within-a-worker)). Each test calls `app.launch()` itself.
- **Serial blocks share one app.** Tests in a `test.describe.serial` block run in order on the same app: no isolation between them, so step 2 continues where step 1 left off. The next test outside the block gets a terminated app again.

```ts run
import { test } from '@toets/test';

test.describe.serial('onboarding', () => {
  test('pick a profile', async ({ app }) => {
    await app.launch(); /* ... */
  });
  test('then the home screen', async ({ app }) => {
    /* app is still running */
  });
});
```

## Principles

- **Launch explicitly.** `app.launch({ state, flags, clearData, deepLink })` makes the starting point visible in the test. `app.openDeepLink(url)` delivers a link to the running app ([deep links](../../core/docs/deep-links.md)).
- **What `app` holds:** locators (`getByTestId`, `getByText`), `remote`, `focus`, `keyboard` ([text input](../../core/docs/text-input.md)), `media`, `network` and `platform`.
- **Platform escape hatch.** `app.platformOnly('web', async (page) => { ... })` runs code with the driver's native handle (a Playwright `Page` on web) only on that platform, as a recorded step. Use it sparingly; it is not portable.

## TV trap: app data carries over within a worker

Playwright gives every test a fresh browser context. toets does not: each worker keeps one app, terminated between tests but not wiped, the way a TV app keeps its data when the user closes it. A fresh device per test means restoring a snapshot or simulator, seconds per test on Android TV and tvOS, so toets keeps the same rule on every platform and the warm app (its caches, the browser's HTTP cache) keeps tests fast.

- **The risk is leakage.** A test inherits what earlier tests in its worker left (a signed-in account, a dismissed onboarding, a changed setting) and can come to depend on it without anyone noticing.
- **Which tests share a worker is Playwright's choice.** Grouping and order follow `workers`, `fullyParallel`, sharding, `--grep` and retries, and a failed test replaces its worker. A hidden dependency passes locally with 4 workers and fails in CI with 1, or passes in the suite and fails alone.
- **Workers never share an app.** Workers running at the same time each have their own browser or device, mock server and storage. What a later worker or run finds depends on the device: web always starts clean. Managed Android TV emulators start clean when booted from the snapshot (`reuse: 'never'`, the CI default, and each new `session`), but a warm one is adopted as it is, so a replacement worker or a UI mode rerun keeps the app's data. tvOS simulators and external devices are never erased; `command` devices are as clean as your broker leaves them ([warm devices](./devices.md#warm-devices)).
- **Clear when a test writes persisted state or depends on starting clean:** sign-in, profiles, onboarding, settings, anything the app stores. `launch({ clearData: true })` or `app.reset()` wipes the app's data on every platform; the web keeps the HTTP cache ([web lifecycle](../../driver-web/docs/setup.md#lifecycle)), Android TV leaves device settings alone ([devices](../../driver-android-tv/docs/devices.md#trap)), and tvOS clears the app's data container, not Keychain items, which live outside it.
- **Clearing protects only the test that clears.** Tests after it that launch plainly still see what it left. When that is hard to track, make clean the default with a fixture, and reach a signed-in or onboarded start through a [named state](../../sdk/docs/state.md), not through an earlier test.
- **Server-side state is not app data.** `clearData` clears the app's data on the device, not a backend account. Mock it (mock handlers reset per test) or give each worker its own account.

```ts run
import { test as base, expect, Key, type App } from '@toets/test';

/** The app launched without any data earlier tests in this worker left behind. */
export const test = base.extend<{ fresh: App }>({
  fresh: async ({ app }, use) => {
    await app.launch({ clearData: true });
    await use(app);
  },
});

test('a new user accepts the terms and picks a profile', async ({ fresh }) => {
  await expect(fresh.getByTestId('terms-screen')).toBeVisible();
  await fresh.focus.navigateTo(fresh.getByTestId('terms-accept'));
  await fresh.remote.press(Key.SELECT);
  await fresh.focus.navigateTo(fresh.getByTestId('profile-0'));
  await fresh.remote.press(Key.SELECT);
  await expect(fresh.getByTestId('home-screen')).toBeVisible();
});
```
