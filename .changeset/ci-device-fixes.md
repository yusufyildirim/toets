---
'@toets/core': patch
'@toets/test': patch
'@toets/driver-tvos': patch
'@toets/driver-android-tv': patch
---

Fix cross-platform TV device edge cases uncovered while bringing up Android TV and tvOS CI:

- `@toets/core`: retry `UP`/`DOWN` once in `focus.navigateTo` and `focus.pressUntilFocused` when an editable text field consumes the first press on its caret.
- `@toets/test`: extend the first test's timeout during cold worker startup (emulator/simulator boot, WDA build) and restore the test's full timeout once the worker is ready.
- `@toets/driver-tvos`: recover stale WebDriverAgent build locks whose owner process exited; wait for the fullscreen keyboard to dismiss in `text.close()` (failing on timeout) and restore text cleanly when the keyboard opens empty or with a placeholder.
- `@toets/driver-android-tv`: fall back from `x86_64` to `x86` TV system images on non-arm64 hosts, pass `ANDROID_AVD_HOME` explicitly to `avdmanager` and `emulator`, and verify `service check activity` in `waitForBoot` so devices with a crashed `system_server` are not treated as ready.
