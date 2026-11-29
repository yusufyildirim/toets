---
'@toets/sdk-react-native': patch
'@toets/sdk': patch
'@toets/protocol': minor
'@toets/core': minor
'@toets/driver-tvos': patch
'@toets/driver-android-tv': minor
---

Fix issues found integrating toets into a React Native TV app (react-native-tvos 0.88, Fabric, React 19, npm):

- `@toets/protocol`: launch tokens allow one session at a time instead of one session ever. After the app closes its session (a page reload, a JS reload or restart), the same launch reconnects with its token until the host closes the session or calls the new `SdkHost.revokeToken()`.
- `@toets/core`: when the app reloads, the core waits for it to reconnect (up to `timeouts.sdkConnectMs`) and attaches the new session; reads wait meanwhile. `focus.pressUntilFocused` and `navigateTo` accept a non-focusable target (a button's text label) once the element around it holds focus.
- `@toets/driver-tvos`: recreate `Documents`, `Library/Caches`, `Library/Preferences` and `tmp` after `mobile: clearApp` (`launch({ clearData })`, `app.reset()`), so React Native debug builds can write the Metro bundle again. Start Appium with a private `APPIUM_HOME` that links the pinned XCUITest driver, wherever npm or yarn hoisted it.
- `@toets/driver-android-tv`: new `reversePorts` option for extra host ports such as Metro's `8081`. Managed emulators that refuse a snapshot load in `-read-only` mode (`reuse: true`, reused workers) are restarted from the clean snapshot; an emulator that can not be reset is replaced.
- `@toets/sdk`, `@toets/sdk-react-native`, `@toets/protocol`: `engines.node` is `>=18`, so apps pinned to older Node versions can install them.
