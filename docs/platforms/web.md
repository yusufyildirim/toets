---
description: The web platform drives TV web apps in Chromium through Playwright - the fastest loop, with full Playwright traces of the app's own page.
---

# Web

Runs the app in Chromium through Playwright. It is the fastest platform to start, and its Playwright traces record the app's own page (DOM, network, console), so it is where tests are usually written first. Package: [`@toets/driver-web`](../reference/driver-web.md).

```ts
import { defineConfig, platforms } from '@toets/test';

export default defineConfig({
  app: { web: { url: 'http://localhost:8080' } },
  projects: [platforms.web()],
});
```

The app must already be served at `url`; start it with Playwright's [`webServer`](https://playwright.dev/docs/test-webserver) option or in your CI job.

| Aspect    | Web                                                                         |
| --------- | --------------------------------------------------------------------------- |
| Test ID   | `data-testid`                                                               |
| Focus     | `document.activeElement`, or the SDK's focus when connected                 |
| Keys      | `KeyboardEvent`s; the key mapping is configurable for TV web keycodes       |
| Launch    | navigates to `url` with the launch payload as a `__toets` query parameter   |
| Artifacts | Playwright trace (`--trace on`), video (Playwright's `video`), console logs |

Options (test ID attribute, key map, viewport, launch transport): [web driver options](../reference/driver-web/docs/options.md).

## Traps

- **No fresh context per test.** Unlike Playwright's `page` fixture, a worker keeps one browser context: cookies and storage carry over to its next test, as on the TV platforms. Launch with `clearData` when a test needs a clean start ([app data](../reference/test/docs/app-fixture.md#tv-trap-app-data-carries-over-within-a-worker)).
- **Desktop Chromium is not a TV browser.** It is modern Chromium, not the engine of a given TV OS. Old-engine coverage (Tizen, webOS) is a later phase.
- **Apps that listen to `keyCode`.** Many TV web apps read legacy key codes (for example 461 for back on webOS). Configure the driver's [key map](../reference/driver-web/docs/keys.md) to match what your app expects.
- **Virtual focus.** Apps whose JS focus engine highlights elements without moving DOM focus report focus through the [SDK](../concepts/sdk.md) with `reportFocus()`; without it, focus assertions see nothing.
- **Do not lean on web-only trace details.** Device traces show the screen and UI tree through the [mirror page](../reference/test/docs/reporting.md#native-traces-the-mirror-page), but no DOM, and only the console and network toets sees (the SDK, the mock server); make failures understandable from the failure dump, step artifacts and screen.
