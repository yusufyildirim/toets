---
order: 1
---

# Legacy CDP driver setup

`@toets/driver-legacy-cdp` runs web TV apps in a Chromium engine it reaches over the Chrome DevTools Protocol (CDP): old engines like Tizen 3 (Chrome 47), webOS and their emulators, or browsers on another machine. It speaks to one page's DevTools WebSocket and uses only commands Chrome 47 has, detecting newer ones before using them. It is a `web` driver: tests, locators and matchers are the same as with `@toets/driver-web`, and the page maps to elements the same way.

Use `@toets/driver-web` when the app can run in a current Chromium that Playwright launches. Use this driver to test against the engine your users have.

## Install

```sh
npm i -D @toets/test @toets/driver-legacy-cdp
```

No browser download: the browser is yours, with remote debugging on (`--remote-debugging-port=9222` for Chromium, the web inspector of a TV emulator, or a remote browser service).

## Where browsers come from

Each worker drives one browser page, like a device. Browsers come from the project's [devices](../../test/docs/devices.md):

- **`external`**: list the DevTools endpoints. Worker slot n drives address n.
- **`command`**: your script leases a browser (from a device farm or a browser service), prints its endpoint as `address`, and releases it at the end. Headers it needs (a bearer token) go into `meta.headers`.
- **`endpoint`** option: one fixed browser, without devices.

An endpoint is either a page WebSocket URL (`ws://host:9222/devtools/page/<id>`) or an HTTP endpoint (`http://host:9222`), whose `/json/list` names the page. The list is fetched below the endpoint's path and with its query (`https://host/b/7?token=t` lists `https://host/b/7/json/list?token=t`); behind `https:`, a `ws:` page URL on the same host is opened as `wss:`.

```ts
// playwright.config.ts
import { defineConfig, platforms } from '@toets/test';
import { WEB_KEY_PRESETS, type LegacyCdpDriverOptions } from '@toets/driver-legacy-cdp';

export default defineConfig({
  // The browser loads the app from here: an address of this machine it reaches.
  app: { web: { url: 'http://192.168.1.20:8080' } },
  workers: 2,
  projects: [
    platforms.web<LegacyCdpDriverOptions>({
      name: 'tizen-3',
      driver: '@toets/driver-legacy-cdp',
      keys: WEB_KEY_PRESETS.tizen,
      devices: {
        mode: 'external',
        addresses: ['http://192.168.1.31:9222', 'http://192.168.1.32:9222'],
      },
    }),
  ],
});
```

With a `command` provider, the acquire script prints for example `{"address":"wss://browsers.example.com/session/42/page","meta":{"headers":{"Authorization":"Bearer ..."}}}`. Headers are sent with every request to the endpoint and never logged.

## Reaching the test host

The browser loads the app and, when the app runs the toets SDK or uses network mocking, connects back to the SDK host and the mock server on the test machine. A browser on another machine can not reach `localhost`: serve the app on an address it reaches, and set where the SDK host and the mock server listen and how the app reaches them with `toets.services`. See [remote targets](../../test/docs/config.md#remote-targets-the-app-must-reach-the-test-host). Black-box tests need only the app URL.

## Lifecycle

- `launch` = terminate, then load the URL with the launch payload, as with the web driver ([launch payload](../../driver-web/docs/launch.md)). It polls the document until `waitUntil` (default `load`), so a connection that drops while the page loads costs nothing.
- `terminate` navigates to `about:blank`. Storage survives.
- `reset` (and `launch({ clearData: true })`) terminates, then clears cookies and the storage of every origin the app visited: all of it on Chrome 56 and later (`Storage.clearDataForOrigin`). Chrome 47 has no such command: the driver clears the web storage of the page still loaded (the app, when it ran before in the worker) and the HTTP cache. **IndexedDB, Cache Storage and service workers survive there.**
- `stop` closes the connection; the browser and its page stay as they are.

## Traces

Playwright does not own this browser, so traces record the app through the mirror page, as on Android TV and tvOS: one snapshot of the screen and its elements per action and assertion ([reporting](../../test/docs/reporting.md)). The end-of-test screenshot comes from the engine.

## TV trap: the engine is old

The app runs as the engine runs it: Chrome 47 lacks syntax and APIs newer than 2015 (arrow functions only with a build step, no `fetch` before 42, no `IntersectionObserver`, no custom elements v1). That is the point of testing there. The toets SDK ships ES5 syntax and runs on Chrome 47; build the app for the engine with its own polyfills.
