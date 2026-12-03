---
'@toets/test': patch
'@toets/core': patch
'@toets/driver-android-tv': patch
'@toets/driver-tvos': patch
---

Stopping a native run is clean and fast, however it is stopped: UI mode Stop, a closed window, Ctrl+C, a VS Code disconnect, a teardown timeout or a hard kill. A worker still starting aborts the device boot, WebDriverAgent build, Appium start and session; a failed start step stops the others at once; teardown fits Playwright's budget; a process reaper stops what a killed worker started, runs `command` releases and ends its device session. Half-booted devices are never kept warm, a clean Android snapshot cut short is made again, and a video that will not be kept is discarded without being saved. Drivers start processes through the new `spawnProcess` and `runProcess` of `@toets/core`.
