# Simulators

Each worker drives one tvOS simulator, held exclusively for the run. Where it comes from is the project's device mode.

## `managed` (default)

toets creates one Apple TV simulator per worker, named `toets-<model>-<os>-w<slot>`, boots it and reuses it on later runs. Whether a booted simulator stays up is the reuse policy's call (see Warm devices in `@toets/test`): locally (`reuse: 'session'`) it stays booted for the whole run or UI mode session and the next worker adopts it, skipping the boot and, when the `.app` is unchanged, the install; on CI (`never`) each worker shuts its simulator down; `always` keeps it booted until you shut it down.

- **Slots**: a worker first adopts a warm simulator of the same model, OS and device set in any slot. Else it takes `w<parallel index>`, or the next free slot (up to `w15`) when another worker, session or checkout holds that simulator. A simulator is never shared; with all slots held, `TVOS_NO_FREE_SIMULATOR`.
- **Restart under `never`**: a warm simulator an ended session left booted is shut down and booted fresh, so CI-style runs always start cold. Simulators kept under `always` are left alone: `never` takes the next slot.
- **Someone else's simulator**: a matching simulator that is booted but was not booted by toets (you opened it) is used as it is and never shut down. One that is booting or shutting down outside toets is skipped.
- **Shutting down** happens when the worker releases the simulator (`never`, or a session that is over) or when the session ends. A simulator whose boot failed or was stopped is shut down at once. `simctl shutdown` gets 15 s; a simulator that does not stop by then stays registered and the session end tries again.

- `model`: an exact simulator device type, default `Apple TV 4K (3rd generation) (at 1080p)`. The 1080p variant renders at 1920x1080, the same as its point size, so screenshots and videos are 4x smaller than 4K.
- `osVersion`: a tvOS version prefix (`18` matches `18.4`). Default: the newest installed tvOS runtime.

- `namePrefix`: default `toets`. The provider only creates, reuses and shuts down simulators whose names start with it, and it must start with `toets`, so other simulators on the machine (an iOS fleet, a lease broker's devices) are never touched. Two checkouts running at once take different slots; give them different prefixes (`toets-ci`, `toets-local`) to keep their simulators apart for good.

A missing runtime fails with `TVOS_RUNTIME_MISSING` and the install command.

The XCUITest driver wants a simulator window: a session on a simulator booted without one restarts it with the window visible (opening the Simulator app), which costs one extra boot per run. toets lets it, because the alternative (headless mode) quits the Simulator app, and with it the windows of every other simulator on the machine. For the same reason Playwright's `headless` (and `--headed`) has no effect on tvOS: the window always shows.

toets never deletes simulators. Remove them with `xcrun simctl delete <udid>`; `xcrun simctl list devices | grep toets-` lists them.

## `external` and `command`

You hand toets simulator UDIDs (a fixed list, or a lease broker command that prints JSON). The driver checks the device exists and runs tvOS, boots it if needed and waits for boot to finish. Errors name the UDID and the device set searched.

## Device sets

Simulators can live outside Xcode's default set, for example in a lease broker's own set. Tell toets where:

- driver option `deviceSet: '/path/to/set'`, or
- lease metadata `meta.deviceSet`, or `meta.environment.SIMLOCK_IOS_DEVICE_SET` (simlock leases).

Everything toets runs then targets that set (`simctl --set`, XCUITest's `simulatorDevicesSetPath`). The default prebuilt WebDriverAgent mode is what makes this work: `xcodebuild -destination id=<udid>` cannot see simulators in other sets.

## Trap

Never share one simulator between workers or with a human: focus is global to the device, so two drivers on one simulator steal each other's focus.

A simulator keeps the app and its data under every reuse policy: toets never erases it, and installing a changed `.app` keeps the data, so a run can start with data an earlier run left, `never` runs included. Tests that need a clean start launch with `clearData` ([app data](../../test/docs/app-fixture.md#tv-trap-app-data-carries-over-within-a-worker)).
