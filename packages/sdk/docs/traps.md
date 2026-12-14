# TV traps

Where web or mobile intuition fails with an in-app SDK on TV.

- **Reload is not relaunch.** A reload (`location.reload()`, Metro, browser refresh) keeps the launch: the new page reads the same payload and reconnects with its token, and toets waits for it. The launch's state and flags apply again, as on a cold start. Only `app.launch()` gives a fresh launch, and only one page per launch can be connected.
- **Cleartext localhost.** The SDK talks `ws://localhost`. Android release-like builds block cleartext unless `network_security_config` allows `localhost`; iOS/tvOS ATS needs `NSAllowsLocalNetworking`.
- **Loopback only.** The SDK refuses a non-loopback `sdkUrl` by default (a crafted deep link must not exfiltrate the UI). Devices reach the host through `adb reverse` or the simulator's shared network, so `localhost` is right for them. An app tested in a browser or on a TV on another machine passes `allowRemoteHost: true` in its test builds, and the test config sets `toets.services` ([config](../../test/docs/config.md#remote-targets-the-app-must-reach-the-test-host)).
- **Focus without DOM focus.** JS focus engines keep focus in app state and only style the focused element. Report it with `reportFocus()` ([focus.md](./focus.md)) or the SDK reports DOM focus, usually nothing.
- **Endless motion.** Shimmers, ambient video and carousels keep apps busy. Infinite animations are ignored; ignore the rest explicitly ([idle.md](./idle.md)).
- **Old engines.** Smart TV browsers can be years behind; the SDK ships ES5 syntax and uses the ES2015 built-ins `Promise`, `Map`, `Set`, `WeakMap` and `Symbol`. Polyfill them only if the engine predates them (Chrome 47 has them all).
- **Ship it out.** Exclude the SDK from production builds ([production.md](./production.md)).
