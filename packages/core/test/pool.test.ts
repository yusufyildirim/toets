import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DeviceJournal,
  DevicePool,
  artifactFingerprint,
  endDeviceSession,
  installAppIfChanged,
  resolveDeviceReuse,
  startDeviceSession,
  tryLock,
  type DeviceStopCommand,
  type NewWarmDevice,
} from '../src/index.js';

let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'toets-pool-'));
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

const device = (port: number, profile = 'avd;no-window'): NewWarmDevice => ({
  key: `android-tv:${port}`,
  address: `emulator-${port}`,
  profile,
  stop: { command: 'adb', args: ['-s', `emulator-${port}`, 'emu', 'kill'] },
  meta: { port },
});

const pool = (reuse: 'never' | 'session' | 'always', session: string | null) =>
  new DevicePool({ platform: 'android-tv', reuse, session, stateDir });

/** A pid that no longer exists. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => child.once('close', r));
  return child.pid!;
}

const alive = async () => true;

describe('resolveDeviceReuse', () => {
  it('prefers TOETS_REUSE, then the config, then never on CI and session elsewhere', () => {
    expect(resolveDeviceReuse('never', { TOETS_REUSE: 'always' })).toBe('always');
    expect(resolveDeviceReuse('always', {})).toBe('always');
    expect(resolveDeviceReuse(undefined, { CI: 'true' })).toBe('never');
    expect(resolveDeviceReuse(undefined, {})).toBe('session');
    expect(() => resolveDeviceReuse(undefined, { TOETS_REUSE: 'forever' })).toThrow(
      expect.objectContaining({ code: 'INVALID_DEVICE_REUSE' }),
    );
  });
});

describe('DevicePool', () => {
  it('adopts a released device of the same session and profile, once at a time', async () => {
    const a = pool('session', 's1');
    expect(await a.lock('android-tv:5554')).toBe(true);
    await a.register(device(5554));
    expect(await a.release('android-tv:5554')).toBe('keep');

    const b = pool('session', 's1');
    const other = pool('session', 's1');
    expect(await b.adopt('avd;window', alive)).toBeNull();
    const adopted = await b.adopt('avd;no-window', alive);
    expect(adopted).toMatchObject({ address: 'emulator-5554', session: 's1', reuse: 'session' });
    // Held by b: nobody else can adopt it.
    expect(await other.adopt('avd;no-window', alive)).toBeNull();
  });

  it('never adopts under never, and asks the caller to stop released devices', async () => {
    const keep = pool('always', 's1');
    await keep.lock('android-tv:5554');
    await keep.register(device(5554));
    await keep.release('android-tv:5554');

    const fresh = pool('never', 's1');
    expect(await fresh.adopt('avd;no-window', alive)).toBeNull();
    await fresh.lock('android-tv:5556');
    await fresh.register(device(5556));
    expect(await fresh.release('android-tv:5556')).toBe('stop');
  });

  it('acts as never under session without a session', async () => {
    expect(pool('session', null).keepsDevices).toBe(false);
    expect(pool('session', 's1').keepsDevices).toBe(true);
    expect(pool('always', null).keepsDevices).toBe(true);
  });

  it("leaves another live session's devices alone and adopts orphans of dead ones", async () => {
    const live = await startDeviceSession({ stateDir });
    const mine = pool('session', live.id);
    await mine.lock('android-tv:5554');
    await mine.register(device(5554));
    await mine.release('android-tv:5554');

    const other = pool('session', 'other');
    expect(await other.adopt('avd;no-window', alive)).toBeNull();

    // The owning session's process is gone: its device is an orphan anyone may adopt.
    await writeFile(
      join(stateDir, 'sessions', `${live.id}.json`),
      JSON.stringify({ pid: await deadPid() }),
    );
    expect(await other.adopt('avd;no-window', alive)).toMatchObject({ session: 'other' });
  });

  it('drops devices that are no longer alive', async () => {
    const a = pool('session', 's1');
    await a.lock('android-tv:5554');
    await a.register(device(5554));
    await a.release('android-tv:5554');
    expect(await a.adopt('avd;no-window', async () => false)).toBeNull();
    expect(await a.list()).toEqual([]);
  });

  it('takes over the lease lock of a dead process', async () => {
    const lock = join(stateDir, 'locks', 'x');
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'owner'), String(await deadPid()));
    expect(await tryLock(lock)).toBe(true);
    expect(await tryLock(lock)).toBe(false);
  });
});

describe('device sessions', () => {
  it('stops its own and orphaned devices at the end, keeping always and held ones', async () => {
    const session = await startDeviceSession({ stateDir });
    const stopped: DeviceStopCommand[] = [];
    const runStop = async (stop: DeviceStopCommand) => void stopped.push(stop);

    const mine = pool('session', session.id);
    for (const port of [5554, 5556]) {
      await mine.lock(`android-tv:${port}`);
      await mine.register(device(port));
    }
    await mine.release('android-tv:5554');
    // 5556 is still held by a live worker (this process).

    const kept = pool('always', session.id);
    await kept.lock('android-tv:5558');
    await kept.register(device(5558));
    await kept.release('android-tv:5558');

    const orphan = pool('session', 'gone');
    await orphan.lock('android-tv:5560');
    await orphan.register(device(5560));
    await orphan.release('android-tv:5560');

    const otherLive = await startDeviceSession({ stateDir });
    const theirs = pool('session', otherLive.id);
    await theirs.lock('android-tv:5562');
    await theirs.register(device(5562));
    await theirs.release('android-tv:5562');

    await endDeviceSession(session.id, { stateDir, runStop });
    expect(stopped.map((s) => s.args[1]).sort()).toEqual(['emulator-5554', 'emulator-5560']);
    const left = (await mine.list()).map((d) => d.address).sort();
    expect(left).toEqual(['emulator-5556', 'emulator-5558', 'emulator-5562']);
  });
});

describe('installAppIfChanged', () => {
  it('skips an unchanged build the device still has and reinstalls on any change', async () => {
    const apk = join(stateDir, 'app.apk');
    await writeFile(apk, 'build 1');
    let installed: string | null = null;
    let installs = 0;
    const opts = {
      device: 'android-tv:emulator-5554',
      appId: 'com.example',
      artifact: apk,
      stateDir,
      identity: async () => installed,
      install: async () => {
        installs++;
        installed = `install-${installs}`;
      },
    };
    expect(await installAppIfChanged(opts)).toBe(true);
    expect(await installAppIfChanged(opts)).toBe(false);
    // Someone else installed in between.
    installed = 'other';
    expect(await installAppIfChanged(opts)).toBe(true);
    // A new build.
    await writeFile(apk, 'build 2');
    expect(await installAppIfChanged(opts)).toBe(true);
    // A fresh device without the app.
    installed = null;
    expect(await installAppIfChanged(opts)).toBe(true);
    expect(await installAppIfChanged({ ...opts, force: true })).toBe(true);
    expect(installs).toBe(5);
  });

  it('fingerprints app bundles by their files', async () => {
    const app = join(stateDir, 'App.app');
    await mkdir(join(app, 'sub'), { recursive: true });
    await writeFile(join(app, 'Info.plist'), 'a');
    await writeFile(join(app, 'sub', 'main'), 'b');
    const first = await artifactFingerprint(app);
    expect(await artifactFingerprint(app)).toBe(first);
    const later = new Date(Date.now() + 5000);
    await utimes(join(app, 'sub', 'main'), later, later);
    expect(await artifactFingerprint(app)).not.toBe(first);
  });
});

describe('DeviceJournal', () => {
  it('keeps entries across instances until cleared', async () => {
    const a = new DeviceJournal('android-tv:emulator-5554', stateDir);
    await a.mark('network-off');
    await a.mark('reverse', [8081]);
    const b = new DeviceJournal('android-tv:emulator-5554', stateDir);
    expect(await b.pending()).toEqual({ 'network-off': true, reverse: [8081] });
    await b.clear('network-off');
    await b.clear('reverse');
    expect(await new DeviceJournal('android-tv:emulator-5554', stateDir).pending()).toEqual({});
  });
});
