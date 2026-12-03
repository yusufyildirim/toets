---
'@toets/test': minor
---

Native traces: on Android TV and tvOS, a recording `trace` (`--trace on`, `on-first-retry`, UI mode) now shows the device in Playwright's trace viewer and UI mode like a web page, with a filmstrip, before and after snapshots of each action, element highlighting, Pick locator and a live view of the running test in UI mode. toets shows each top-level action's screenshot on a hidden headless Chromium page (the mirror page), under a transparent pseudo-DOM of the UI tree that carries only test IDs and text, so Pick locator gives `getByTestId` and `getByText` locators that work on every platform. Failed actions and assertions show the screen at the failure. Without Playwright's Chromium the test runs on with a `warning` annotation; untraced runs and web traces are unchanged. While a trace records, Playwright's `screenshot` option captures the mirror page as the test function ended.
