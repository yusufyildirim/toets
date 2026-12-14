---
order: 2
---

# Legacy CDP driver options

Set in `app.web` or `platforms.web({...})` (platform wins). Options only `@toets/driver-web` knows (`page`, `contextOptions`, ...) are ignored. Invalid values fail fast with `WEB_INVALID_CONFIG`.

| Option            | Default                              | Meaning                                                                                                        |
| ----------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `url`             | required                             | Absolute URL the browser loads the app from; an address of this machine the browser reaches.                   |
| `endpoint`        | the leased device's address          | DevTools endpoint: a page WebSocket URL or an HTTP endpoint with `/json/list`. See [setup](./setup.md).        |
| `headers`         | none                                 | HTTP headers for the endpoint (`Authorization`). A leased device's `meta.headers` win over them. Never logged. |
| `testIdAttribute` | `data-testid`                        | Attribute read as the element's test ID.                                                                       |
| `keys`            | standard key values                  | Per-key overrides, `null` unmaps; spread a preset (`WEB_KEY_PRESETS.tizen`). See [keys](./keys.md).            |
| `launchTransport` | `query`                              | `query` (`?__toets=`) or `initScript` (`window.__TOETS__`), as with the web driver.                            |
| `deepLink`        | host, path, query and hash as a path | `(link: URL) => string`: the page URL or path a deep link loads.                                               |
| `waitUntil`       | `load`                               | `domcontentloaded` or `load`: when `launch()` returns.                                                         |
| `keyRepeat`       | `{ delayMs: 500, intervalMs: 50 }`   | Auto-repeat timing of long presses.                                                                            |
| `launchTimeoutMs` | `30000`                              | How long `launch()` waits for the document.                                                                    |

Keep secrets out of the config file: read them from the environment (`headers: { Authorization: `Bearer ${process.env.BROWSER_TOKEN}` }`) or let the `command` provider hand them over in `meta.headers`.
