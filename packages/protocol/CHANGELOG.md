# @toets/protocol

## 0.5.0

### Minor Changes

- e6ec8e5: Remote targets: `toets.services` sets where the SDK host and the mock server listen (`listen`) and the address the app reaches them at (`address`, put into `sdkUrl` and `mockUrl`). `sdk.port` and `mock.port` also take a function of the worker slot (`({ parallelIndex }) => 9400 + parallelIndex`) for port forwards set up ahead of a run. `createMockServer` takes a `host`. `services.address` must be a host name or IP address (`INVALID_SERVICE_ADDRESS` otherwise), and `@toets/protocol/host` exports `listenUrlHost`, the URL host of a listen address. The run log shows a URL device address without its user info and query.
  
  `Driver.ownsPlaywrightPage`: `@toets/driver-web` sets it, and `@toets/test` keeps Playwright's own traces and screenshots for it. Any other driver, including a web driver of a browser Playwright does not own, gets mirror page traces and the end-of-test screenshot from the driver. The device session now starts only when a project may lease `managed` devices.

### Patch Changes

- 202a580: Package `homepage` points at the package's page on the docs site (https://yusufyildirim.github.io/toets/), and every README links to it.
- 6a26314: The SDK, the React Native SDK (which react-native-web apps bundle) and the protocol's main entry ship ES5 syntax, so apps bundling them run on engines as old as Chrome 47 (Tizen 3) without transpiling `node_modules`. The protocol's Node-only entries keep modern syntax. On engines without `Node.isConnected` (Chrome 53 and older), `reportFocus()` now ignores detached elements instead of taking them as attached, and timer tracking no longer needs `Symbol.toPrimitive`.

## 0.4.0

### Minor Changes

- 65a27a1: Fix issues found integrating toets into a React Native TV app (react-native-tvos 0.88, Fabric, React 19, npm):
  
  - `@toets/protocol`: launch tokens allow one session at a time instead of one session ever. After the app closes its session (a page reload, a JS reload or restart), the same launch reconnects with its token until the host closes the session or calls the new `SdkHost.revokeToken()`.
  - `@toets/core`: when the app reloads, the core waits for it to reconnect (up to `timeouts.sdkConnectMs`) and attaches the new session; reads wait meanwhile. `focus.pressUntilFocused` and `navigateTo` accept a non-focusable target (a button's text label) once the element around it holds focus.
  - `@toets/driver-tvos`: recreate `Documents`, `Library/Caches`, `Library/Preferences` and `tmp` after `mobile: clearApp` (`launch({ clearData })`, `app.reset()`), so React Native debug builds can write the Metro bundle again. Start Appium with a private `APPIUM_HOME` that links the pinned XCUITest driver, wherever npm or yarn hoisted it.
  - `@toets/driver-android-tv`: new `reversePorts` option for extra host ports such as Metro's `8081`. Managed emulators that refuse a snapshot load in `-read-only` mode (`reuse: true`, reused workers) are restarted from the clean snapshot; an emulator that can not be reset is replaced.
  - `@toets/sdk`, `@toets/sdk-react-native`, `@toets/protocol`: `engines.node` is `>=18`, so apps pinned to older Node versions can install them.

## 0.3.0

### Minor Changes

- d1ed8c3: Text input. `locator.fill(text)` and `app.keyboard` (`type`, `erase`, `submit`) enter text like a user: system text fields through the platform's text entry (new `text.input` capability: CDP `insertText` on web, UiAutomator2 on Android TV, XCUITest on tvOS), app-drawn keyboards declared with `defineKeyboard()` in the new `keyboards` option, typed key by key with the remote. New matchers `toHaveValue` and `expect(app.keyboard).toBeOpen()`; `{ mask: true }` hides secrets in reports. Snapshots show `editable`, `secure` and `value` and collapse declared keyboards to one line; failure dumps name the open keyboard. Protocol 1.1: nodes carry `editable`, `value` and `secure` (masked). MCP: `fill`, `type`, `erase` and `submit` tools. New error codes `NO_KEYBOARD`, `AMBIGUOUS_KEYBOARD`, `CHAR_NOT_ON_KEYBOARD`, `TEXT_NOT_ENTERED`, `KEYBOARD_ACTION_MISSING`, `NOT_EDITABLE`, `SECURE_FIELD`, `DUPLICATE_KEYBOARD`. With the SDK on, a native element holding focus without a framework focus event (a react-native-tvos `TextInput` on tvOS) counts as focused. Android TV sends D-pad keys and `SELECT` from the D-pad input source, like a remote, so focus leaves a focused `EditText`. Fixes the W3C element key the Android TV and tvOS drivers read.

## 0.2.0

### Minor Changes

- a6ff1a2: Focus is observed, never modeled. New `app.focus.pressUntilFocused(key, target)` presses one direction until the target holds focus, works with virtualized lists, and fails fast with `FOCUS_STUCK`, `FOCUS_LOOP` or `FOCUS_UNREACHABLE`; MCP gets `press_until_focused`. JS focus engines report focus with `reportFocus(target)` from `@toets/sdk` on every platform.

  Breaking: `focus.graph` (protocol, SDK, capability), the SDK `focusedElement`/`focusNeighbors` options, `focusChanged()`, the React Native `nativeFocus` option, the web driver `focus` selectors and `TARGET_NOT_FOCUSABLE` are removed. `navigateTo` aims by geometry and learned moves only.

## 0.1.0

### Minor Changes

- 9fbc939: Initial release.
