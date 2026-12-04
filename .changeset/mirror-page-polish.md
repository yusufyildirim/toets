---
'@toets/test': minor
'@toets/core': minor
'@toets/driver-android-tv': patch
'@toets/driver-tvos': patch
---

Native traces: every toets assertion now has its own snapshot of the device screen, passed or failed, reusing the tree it read (no device round trip when the screen is unchanged). The mirror page's calls no longer show as `Evaluate` and `Set viewport size` steps under actions: they are in Playwright's hidden API call groups, in the trace viewer, UI mode and reports. `--debug=cli` no longer hangs a traced device test: toets resumes and leaves out the mirror page with a `warning`.

Playwright's `screenshot` option now comes from the device on Android TV and tvOS, with or without a trace: `defineConfig` hands it to toets and turns Playwright's off on device projects, and a failed test's screenshot is the screen it failed on, whatever failed it. A file's `test.use({ screenshot: 'off' })` turns it off. Web keeps Playwright's own.

Coordinates: a UI tree's viewport keeps the SDK's `pixelRatio`, and Android TV trees report `pixelRatio: 1` (pixel bounds), so the mirror page, element screenshots and masks scale correctly when the viewport is smaller than the screen. All three share one scale: without a `pixelRatio`, the screenshot over the viewport when that is uniform, else 1 (a ratio that is no positive number is ignored). Drivers can implement `lastTree()` so the core reuses their latest read.
