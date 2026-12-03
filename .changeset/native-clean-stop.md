---
'@toets/test': patch
'@toets/core': patch
'@toets/driver-android-tv': patch
'@toets/driver-tvos': patch
'@toets/driver-web': patch
---

Stopping a native run is clean and fast, however it is stopped: UI mode Stop, a closed window, Ctrl+C, a VS Code disconnect, a teardown timeout or a hard kill. A worker still starting aborts the device boot, WebDriverAgent build, Appium start, session and every host tool they run; a failed start step stops the others at once; teardown fits Playwright's budget, with part of it kept for releasing the device; a process reaper stops what a killed worker started, runs `command` releases and ends its device session. Only processes provably started by toets are ever signalled (a reused pid is never touched), and a clean exit releases each lease exactly once. Half-booted devices are never kept warm, a clean Android snapshot cut short is made again, a video that will not be kept is discarded without being saved, and saving the video or failure dump of a stopped or timed-out test is bounded by its timeout.

For driver authors, `@toets/core` adds `spawnProcess` and `runProcess`, `stopProcessGroups`, a `Teardown` (with `boundedStep`) that both native drivers stop through, `startLocalAppiumServer` shared by the Appium drivers, and `Driver.stop({ signal })`. `WarmDevice.pid` is replaced by `process` (the device's process group with its start time).
