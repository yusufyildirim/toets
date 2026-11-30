# @toets/driver-tvos

## 0.4.0

### Patch Changes

- 80366a3: Fix cross-platform TV device edge cases uncovered while bringing up Android TV and tvOS CI:
  
  - `@toets/core`: retry `UP`/`DOWN` once in `focus.navigateTo` and `focus.pressUntilFocused` when an editable text field consumes the first press on its caret.
  - `@toets/test`: extend the first test's timeout during cold worker startup (emulator/simulator boot, WDA build) and restore the test's full timeout once the worker is ready.
  - `@toets/driver-tvos`: recover stale WebDriverAgent build locks whose owner process exited; wait for the fullscreen keyboard to dismiss in `text.close()` (failing on timeout) and restore text cleanly when the keyboard opens empty or with a placeholder.
  - `@toets/driver-android-tv`: fall back from `x86_64` to `x86` TV system images on non-arm64 hosts, pass `ANDROID_AVD_HOME` explicitly to `avdmanager` and `emulator`, and verify `service check activity` in `waitForBoot` so devices with a crashed `system_server` are not treated as ready.
- 65a27a1: Fix issues found integrating toets into a React Native TV app (react-native-tvos 0.88, Fabric, React 19, npm):
  
  - `@toets/protocol`: launch tokens allow one session at a time instead of one session ever. After the app closes its session (a page reload, a JS reload or restart), the same launch reconnects with its token until the host closes the session or calls the new `SdkHost.revokeToken()`.
  - `@toets/core`: when the app reloads, the core waits for it to reconnect (up to `timeouts.sdkConnectMs`) and attaches the new session; reads wait meanwhile. `focus.pressUntilFocused` and `navigateTo` accept a non-focusable target (a button's text label) once the element around it holds focus.
  - `@toets/driver-tvos`: recreate `Documents`, `Library/Caches`, `Library/Preferences` and `tmp` after `mobile: clearApp` (`launch({ clearData })`, `app.reset()`), so React Native debug builds can write the Metro bundle again. Start Appium with a private `APPIUM_HOME` that links the pinned XCUITest driver, wherever npm or yarn hoisted it.
  - `@toets/driver-android-tv`: new `reversePorts` option for extra host ports such as Metro's `8081`. Managed emulators that refuse a snapshot load in `-read-only` mode (`reuse: true`, reused workers) are restarted from the clean snapshot; an emulator that can not be reset is replaced.
  - `@toets/sdk`, `@toets/sdk-react-native`, `@toets/protocol`: `engines.node` is `>=18`, so apps pinned to older Node versions can install them.
- 7143d72: Fix `fill` on a tvOS email field failing with `TVOS_NO_TEXT_FIELD` on slow simulators: walking the previously-used-emails list to "Enter New..." no longer eats the keyboard-open window, and the keyboard is checked once more before giving up.
- Updated dependencies [80366a3]
- Updated dependencies [65a27a1]
  - @toets/core@0.4.0
  - @toets/protocol@0.4.0

## 0.3.0

### Minor Changes

- e75a122: Deep links. `app.launch({ deepLink })` starts the app from a link (new capability `deeplink.launch`: web, Android TV, tvOS), combined with `state`, `flags` and `clearData`; `app.openDeepLink(url)` delivers a link to the running app (`deeplink.open`: Android TV, tvOS). Tests use one canonical absolute URL; each driver's `deepLink` mapper (`DeepLinkMapper<T>`) translates it: a page path on web, a URI or an intent (`AndroidDeepLink`: action, categories, MIME type, typed extras) on Android TV and Fire TV, a URL on tvOS. Android starts the intent with `am start -p <package>` so the app's intent filters resolve it; tvOS opens the URL through XCTest and passes the launch payload in the app's user defaults; web loads the link's page with the payload in an init script. Step titles and failure dumps show the translation (`last launch`, `last deep link`). New error codes `DEEPLINK_INVALID`, `DEEPLINK_UNHANDLED`, `APP_NOT_LAUNCHED`. MCP: `launch` takes `deepLink`, new `open_deep_link` tool, `capabilities` reports deep link support.
- d1ed8c3: Text input. `locator.fill(text)` and `app.keyboard` (`type`, `erase`, `submit`) enter text like a user: system text fields through the platform's text entry (new `text.input` capability: CDP `insertText` on web, UiAutomator2 on Android TV, XCUITest on tvOS), app-drawn keyboards declared with `defineKeyboard()` in the new `keyboards` option, typed key by key with the remote. New matchers `toHaveValue` and `expect(app.keyboard).toBeOpen()`; `{ mask: true }` hides secrets in reports. Snapshots show `editable`, `secure` and `value` and collapse declared keyboards to one line; failure dumps name the open keyboard. Protocol 1.1: nodes carry `editable`, `value` and `secure` (masked). MCP: `fill`, `type`, `erase` and `submit` tools. New error codes `NO_KEYBOARD`, `AMBIGUOUS_KEYBOARD`, `CHAR_NOT_ON_KEYBOARD`, `TEXT_NOT_ENTERED`, `KEYBOARD_ACTION_MISSING`, `NOT_EDITABLE`, `SECURE_FIELD`, `DUPLICATE_KEYBOARD`. With the SDK on, a native element holding focus without a framework focus event (a react-native-tvos `TextInput` on tvOS) counts as focused. Android TV sends D-pad keys and `SELECT` from the D-pad input source, like a remote, so focus leaves a focused `EditText`. Fixes the W3C element key the Android TV and tvOS drivers read.
- dcd62ec: Breaking: remove `focusWaitMs`. The tvOS driver no longer waits for native focus before each press; apps with a JS focus engine paid the full wait on every press. tvOS still drops presses until a new screen holds focus: assert focus on it (`toBeFocused`) before pressing. `TvosSession` no longer needs `getActiveElement`.

### Patch Changes

- c4e4967: Bump `appium` to 4.0.1 (session and plugin lifecycle fixes).
- Updated dependencies [e75a122]
- Updated dependencies [d1ed8c3]
  - @toets/core@0.3.0
  - @toets/protocol@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [a6ff1a2]
  - @toets/core@0.2.0
  - @toets/protocol@0.2.0

## 0.1.0

### Minor Changes

- 9fbc939: Initial release.

### Patch Changes

- Updated dependencies [9fbc939]
  - @toets/core@0.1.0
  - @toets/protocol@0.1.0
