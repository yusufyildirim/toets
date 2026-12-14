---
'@toets/core': minor
'@toets/test': minor
'@toets/mock': minor
'@toets/mcp': minor
'@toets/driver-web': patch
---

Remote targets: `toets.services` sets where the SDK host and the mock server listen (`listen`) and the address the app reaches them at (`address`, put into `sdkUrl` and `mockUrl`). `sdk.port` and `mock.port` also take a function of the worker slot (`({ parallelIndex }) => 9400 + parallelIndex`) for port forwards set up ahead of a run. `createMockServer` takes a `host`.

`Driver.ownsPlaywrightPage`: `@toets/driver-web` sets it, and `@toets/test` keeps Playwright's own traces and screenshots for it. Any other driver, including a web driver of a browser Playwright does not own, gets mirror page traces and the end-of-test screenshot from the driver. The device session now starts only when a project may lease `managed` devices.
