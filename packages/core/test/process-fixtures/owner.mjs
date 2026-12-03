// A process that starts children, holds a device lock, a `command` lease and a device session
// through the built core, reports what it started, then waits to be killed. Used by
// process.test.ts to check what the process reaper cleans up after a hard kill.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { setInterval } from 'node:timers';
import {
  DevicePool,
  createCommandDeviceProvider,
  spawnProcess,
  startDeviceSession,
} from '../../dist/index.js';

const dir = process.argv[2];
const state = join(dir, 'state');

// A session whose global teardown never runs (a VS Code disconnect, a killed runner).
const session = await startDeviceSession({ stateDir: state });

// A process tree: a shell with a background grandchild.
const tree = spawnProcess('/bin/sh', [
  '-c',
  `sleep 300 & echo $! > ${join(dir, 'grandchild')}; wait`,
]);

// A device booted under `never`: its "emulator" is a kept process (it outlives us on purpose
// while kept), so only its stop command ends it.
const device = spawnProcess('/bin/sh', ['-c', 'sleep 300'], { keep: true });
const pool = new DevicePool({
  platform: 'android-tv',
  reuse: 'never',
  session: null,
  stateDir: state,
});
await pool.lock('android-tv:fake-1');
await pool.register({
  key: 'android-tv:fake-1',
  address: 'fake-1',
  profile: 'p',
  stop: {
    command: '/bin/sh',
    args: ['-c', `kill -TERM -- -${device.pid}; touch ${join(dir, 'device-stopped')}`],
  },
  process: device.group,
  meta: {},
});
await pool.markReady('android-tv:fake-1');

// A warm device of the session nobody holds: kept while the session is open.
const warm = spawnProcess('/bin/sh', ['-c', 'sleep 300'], { keep: true });
const sessionPool = new DevicePool({
  platform: 'tvos',
  reuse: 'session',
  session: session.id,
  stateDir: state,
});
await sessionPool.lock('tvos:warm-1');
await sessionPool.register({
  key: 'tvos:warm-1',
  address: 'warm-1',
  profile: 'p',
  stop: {
    command: '/bin/sh',
    args: ['-c', `kill -TERM -- -${warm.pid}; touch ${join(dir, 'warm-stopped')}`],
  },
  process: warm.group,
  meta: {},
});
await sessionPool.markReady('tvos:warm-1');
if ((await sessionPool.release('tvos:warm-1')) !== 'keep') throw new Error('expected keep');

// A lease from a broker; its release must run even though we never release it.
const provider = createCommandDeviceProvider({
  acquire: `echo '{"address":"leased-1","id":"lease-1"}'`,
  release: `echo "$TOETS_DEVICE_ID" > ${join(dir, 'released')}`,
});
await provider.acquire({ platform: 'android-tv' }, { workerIndex: 0, parallelIndex: 0 });

// The process reaper this process started (a child of its own, detached).
const reaper = Number(
  execFileSync('pgrep', ['-P', String(process.pid), '-f', 'reaper-main'], { encoding: 'utf8' }),
);
writeFileSync(
  join(dir, 'owner.json'),
  JSON.stringify({
    tree: tree.pid,
    device: device.pid,
    warm: warm.pid,
    session: session.id,
    reaper,
  }),
);
setInterval(() => {}, 1000);
