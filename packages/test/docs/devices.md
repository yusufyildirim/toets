# Devices

Device platforms need a device per worker. A project picks how it gets one with `devices`; web needs none.

```ts
import { platforms } from '@toets/test';

platforms.androidTV({ devices: 'managed', model: 'tv_1080p', osVersion: '34' });
platforms.androidTV({
  devices: { mode: 'external', addresses: ['emulator-5554', 'emulator-5556'] },
});
platforms.tvOS({
  devices: {
    mode: 'command',
    acquire: './scripts/lease-sim.sh',
    release: './scripts/release-sim.sh',
  },
});
```

| Mode       | Who provides the device                                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| `managed`  | The driver creates and boots emulators or simulators, and keeps them warm as `reuse` allows. Default when supported.    |
| `external` | Already running devices, from `addresses` or `TOETS_DEVICES=emulator-5554,emulator-5556`. Worker slot n uses address n. |
| `command`  | Your shell commands lease and release devices (device farms, lease brokers).                                            |

## The command contract

- `acquire` gets `TOETS_PLATFORM`, `TOETS_WORKER_INDEX`, `TOETS_PARALLEL_INDEX` and `TOETS_DEVICE_SPEC` (JSON), and prints JSON on its last stdout line: `{ "address": "emulator-5554", "id"?: "...", "meta"?: { ... }, "environment"?: { ... } }`. `environment` holds variables the device must be driven with (e.g. a lease broker's `ANDROID_ADB_SERVER_PORT` or `SIMLOCK_IOS_DEVICE_SET`); it lands in `meta.environment` and drivers apply it. An address may be a URL (a DevTools endpoint); the run log shows it without user info and query, so a token there stays out of logs. Put secrets in `meta` (e.g. `meta.headers`) where the driver supports it.
- `release` gets the same variables plus `TOETS_DEVICE_ID`, `TOETS_DEVICE_ADDRESS` and `TOETS_DEVICE_META`. It runs at least once per lease, also when the worker is killed (toets's process reaper runs it then), and may run twice when the worker dies while it runs: make it idempotent.
- Both run in their own process group: a timeout or a stopped run stops the command with everything it started.
- Timeouts: `acquireTimeoutMs` (default 10 minutes, boots are slow) and `releaseTimeoutMs` (2 minutes).

## Principles

- **One device per worker, held for the worker's life.** The lease is released when the worker exits, including after failures.
- **`TOETS_PARALLEL_INDEX` is the stable slot** (`0..workers-1`), kept when Playwright replaces a crashed worker. Use it, not the worker index, to pick an exclusive device.
- **Fewer devices than workers fails fast** with `NOT_ENOUGH_DEVICES` instead of sharing a device between workers.

## Warm devices

Booting a device and installing the app is most of a native run's startup. `managed` devices can stay warm, so the next run (or the next UI mode rerun) skips both. The reuse policy says how long:

| `reuse`   | Devices stay up                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `never`   | Not at all. Each worker boots its own device and stops it when it exits. Default on CI (`CI` set).                                      |
| `session` | Until the toets session ends: one CLI run, or a whole UI mode, watch mode or VS Code session. Reruns in it adopt them. Default locally. |
| `always`  | Until you stop them. Every later run on the machine adopts them, and a `session` run that borrows one leaves it up.                     |

```ts
import { platforms } from '@toets/test';

platforms.tvOS({ devices: { mode: 'managed', reuse: 'always' } });
```

`TOETS_REUSE=never|session|always` overrides the config, e.g. `TOETS_REUSE=never npx playwright test` for one clean run. Any other value fails with `INVALID_DEVICE_REUSE`.

- **The session** is a global setup `defineConfig` adds before your own: it starts when Playwright runs global setup and ends with its global teardown, stopping the session's devices (all at once, about 20 s at most each). A worker still running when it ends (UI mode closed mid-run) stops its device when it lets go. Without `defineConfig`, or in the MCP server, there is no session and `session` acts as `never`.
- **Never shared.** Every device has a lease lock held by the worker using it. A warm device is adopted only when no one holds it and it belongs to your session, to a session that ended without stopping it, or to `always`. Two checkouts or two UI modes on one machine never take each other's devices, and a `never` run leaves `always` devices alone.
- **Only a match is adopted**: the same Android AVD, window mode (`--headed`) and emulator arguments, or the same tvOS simulator (model, OS, name prefix, device set). Under `session` and `always`, Android stops warm emulators of the same AVD booted with other settings instead of running them side by side.
- **The app install is skipped** when the build is the one toets installed on that device last time and the device still has that install: a content hash of the `.apk`, or of every file and symbolic link in the `.app`, plus what the device reports about the installed app. Any change to the build or another install in between reinstalls, and so does a device toets stopped or booted afresh.
- **Leftovers are undone.** A worker that dies mid-test can leave device state behind: network turned off, a screen recording, `adb reverse` ports, a tvOS launch payload. toets notes each one per device before making it and undoes what is left when the next worker starts on that device.
- **Killed sessions are cleaned up.** A session that ends without its teardown (a crash, a killed UI mode) has its devices stopped by the process reaper of the workers that used them (see [Stopping a run](#stopping-a-run)). When the reaper itself was killed too (a machine reboot, `kill -9` of the whole process tree), the devices stay running and the next session that uses devices adopts them or stops them when it ends; one that does not stop stays registered, and the next session tries again. A web-only run never waits on any of this.
- **State** (registry, locks, sessions, install records) lives in `TOETS_STATE_DIR`, default `~/Library/Caches/toets/state` on macOS and `$XDG_CACHE_HOME/toets/state` (`~/.cache/toets/state`) elsewhere. It is per user, because devices are per machine. Deleting it is safe while nothing runs.

## Stopping a run

Every way of stopping a run ends in seconds and leaves nothing running that toets started: UI mode Stop, closing the UI mode window, Ctrl+C, a VS Code disconnect, a timed-out teardown, and a hard kill of a worker or the runner.

- **Starting stops at once.** A worker still starting (booting a device, building WebDriverAgent, starting Appium, opening the session) aborts all of it, stops what already started and reports the test as interrupted. A step that is cut short throws `RUN_STOPPED`, which you only see when nothing stopped the run on purpose.
- **Teardown is bounded.** A worker's teardown takes 20 s at most, less when the project `timeout` is shorter, and each step in it (ending the session, stopping Appium, the log stream, a stop command) has its own limit. A device that does not answer is left to the next step. Part of the budget is kept for releasing the device, so a hung session never keeps it. Once the budget is spent, what is left is killed rather than waited for, and a start that was stopped gets the same budget to stop what it brought up.
- **Half-booted devices never stay.** A device counts as warm only once it finished booting; one cut short is stopped by whoever finds it next, whatever the reuse policy.
- **Videos follow Playwright.** A stopped test is not a failure, but `retain-on-failure` keeps its video like Playwright does. Saving the video of a stopped or timed-out test may take 8 s, or a quarter of the test `timeout` when that is shorter; past that it is discarded with a `warning` annotation. A video that is not kept (a passing test under `retain-on-failure`) is discarded without being saved. The failure dump of a timed-out test is bounded the same way (10 s at most), since the device may be what stopped answering.
- **Hard kills are cleaned up.** Each worker starts a small process reaper that outlives it. When the worker dies however it dies, the reaper stops the processes it started (Appium, log streams, screen recorders, `xcodebuild`, emulators that are not kept warm), runs `command` releases, releases its devices as the reuse policy says, and ends the device session if the run never got to its global teardown. Set `TOETS_DEBUG=1` to have it log to `<TOETS_STATE_DIR>/logs/reaper-<pid>.log`.
- **Only what toets started is signalled.** A process is signalled while its worker still supervises it, or once the process table shows it is still the very process toets started (its pid and start time): a pid the system reused for something else is never touched. Shared host daemons are never signalled: the adb server and CoreSimulatorService keep running.

### Trap: warm devices keep device state

Settings a test changed on the device, other apps and their data carry over to the next run on a warm device. When a run behaves differently from a fresh one, rerun with `TOETS_REUSE=never`. `always` devices run until you stop them: `adb -s emulator-5554 emu kill`, `xcrun simctl shutdown <udid>`. toets forgets devices that are gone.

## TV trap: emulators need KVM, simulators need macOS

Android TV emulators need hardware acceleration (KVM on Linux CI). tvOS simulators run only on macOS. Plan CI runners per platform and keep device projects separate so they can run on different machines.
