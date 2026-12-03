import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { endSessionDevice, releaseOrphanedLock } from '../src/pool/pool.js';
import { processReaper, type ReaperTask } from '../src/process/reaper.js';
import {
  DeviceJournal,
  DevicePool,
  artifactFingerprint,
  endDeviceSession,
  installAppIfChanged,
  resolveDeviceReuse,
  runStopCommand,
  startDeviceSession,
  tryLock,
  withFileLock,
  type DeviceReuse,
  type DeviceStopCommand,
  type NewWarmDevice,
} from '../src/index.js';

let stateDir: string;
/** What this process handed to its process reaper: recorded, never queued for real. */
let reaped: MockInstance<(task: ReaperTask) => { done(): void }>;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'toets-pool-'));
  reaped = vi.spyOn(processReaper(), 'track').mockReturnValue({ done() {} });
});
afterEach(async () => {
  reaped.mockRestore();
  await rm(stateDir, { recursive: true, force: true });
});

const device = (port: number, extra: Partial<NewWarmDevice> = {}): NewWarmDevice => ({
  key: `android-tv:emulator-${port}`,
  address: `emulator-${port}`,
  profile: 'avd;no-window',
  stop: { command: 'adb', args: ['-s', `emulator-${port}`, 'emu', 'kill'] },
  meta: { port },
  ...extra,
});

const pool = (reuse: DeviceReuse, session: string | null, runStop?: () => Promise<boolean>) =>
  new DevicePool({
    platform: 'android-tv',
    reuse,
    session,
    stateDir,
    ...(runStop ? { runStop } : {}),
  });

/** Boots (registers) a device under `p` and releases it, as a worker that is done with it. */
async function warm(p: DevicePool, port: number, extra: Partial<NewWarmDevice> = {}) {
  expect(await p.lock(`android-tv:emulator-${port}`)).toBe(true);
  await p.register(device(port, extra));
  await p.markReady(`android-tv:emulator-${port}`);
  return p.release(`android-tv:emulator-${port}`);
}

/** A pid that no longer exists. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => child.once('close', r));
  return child.pid!;
}

/** Points a session at a process that is gone, as a run killed before its teardown. */
async function killSession(id: string) {
  await writeFile(
    join(stateDir, 'sessions', `${id}.json`),
    JSON.stringify({ pid: await deadPid(), startedAt: 0 }),
  );
}

const alive = async () => true;
const recorder = () => {
  const stopped: string[] = [];
  const runStop = async (stop: DeviceStopCommand) => {
    stopped.push(stop.args[1]!);
    return true;
  };
  return { stopped, runStop };
};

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

describe('tryLock', () => {
  const lockFile = () => join(stateDir, 'locks', 'x.lock');
  const writeOwner = async (pid: number, token = 'old') => {
    await mkdir(join(stateDir, 'locks'), { recursive: true });
    await writeFile(lockFile(), JSON.stringify({ pid, token }));
  };

  it('takes a free lock once, until it is released', async () => {
    const a = await tryLock(lockFile());
    expect(a).toBeDefined();
    expect(await tryLock(lockFile())).toBeUndefined();
    await a!.release();
    await a!.release();
    expect(await tryLock(lockFile())).toBeDefined();
  });

  it('takes over the lock of a dead process, for exactly one contender', async () => {
    for (let round = 0; round < 20; round++) {
      await writeOwner(await deadPid(), `dead-${round}`);
      const holds = await Promise.all(Array.from({ length: 6 }, () => tryLock(lockFile())));
      expect(holds.filter(Boolean)).toHaveLength(1);
      await holds.find(Boolean)!.release();
    }
  });

  it('gives a free lock to exactly one of many contenders', async () => {
    for (let round = 0; round < 20; round++) {
      const holds = await Promise.all(Array.from({ length: 6 }, () => tryLock(lockFile())));
      expect(holds.filter(Boolean)).toHaveLength(1);
      await holds.find(Boolean)!.release();
    }
  });

  it('never lets two holders overlap while locks are taken, released and taken over', async () => {
    let inside = 0;
    let overlaps = 0;
    let entries = 0;
    await writeOwner(await deadPid());
    const worker = async () => {
      for (let i = 0; i < 40; i++) {
        const hold = await tryLock(lockFile());
        if (!hold) {
          await new Promise((r) => setImmediate(r));
          continue;
        }
        entries++;
        if (++inside > 1) overlaps++;
        await new Promise((r) => setImmediate(r));
        inside--;
        await hold.release();
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    expect(entries).toBeGreaterThan(0);
    expect(overlaps).toBe(0);
  });

  it('never removes a lock somebody else holds when releasing', async () => {
    const stale = await tryLock(lockFile(), { staleMs: 0 });
    await new Promise((r) => setTimeout(r, 5));
    // Its hold is older than staleMs: a contender takes it over.
    const next = await tryLock(lockFile(), { staleMs: 0 });
    expect(next).toBeDefined();
    await stale!.release();
    expect(JSON.parse(await readFile(lockFile(), 'utf8'))).toMatchObject({ token: next!.token });
    await next!.release();
    expect(existsSync(lockFile())).toBe(false);
  });

  it('recovers from a takeover abandoned halfway by a dead process', async () => {
    const pid = await deadPid();
    await writeOwner(pid, 'old');
    const guard = `${lockFile()}.release-${createHash('sha256').update('old').digest('hex').slice(0, 20)}`;
    await writeFile(guard, JSON.stringify({ pid, token: 'breaker' }));
    expect(await tryLock(lockFile())).toBeDefined();
  });

  it('treats a lock directory of an older toets as abandoned once it is old', async () => {
    await mkdir(lockFile(), { recursive: true });
    expect(await tryLock(lockFile())).toBeUndefined();
    const old = new Date(Date.now() - 60_000);
    await utimes(lockFile(), old, old);
    expect(await tryLock(lockFile())).toBeDefined();
  });

  it('withFileLock explains a timeout', async () => {
    const held = await tryLock(lockFile());
    await expect(
      withFileLock(lockFile(), async () => 1, { timeoutMs: 20, pollMs: 5 }),
    ).rejects.toMatchObject({ code: 'DEVICE_LOCK_TIMEOUT', hint: expect.any(String) });
    await held!.release();
    expect(await withFileLock(lockFile(), async () => 1)).toBe(1);
  });
});

describe('DevicePool', () => {
  it('adopts a released device of the same session and profile, once at a time', async () => {
    const s = await startDeviceSession({ stateDir });
    expect(await warm(pool('session', s.id), 5554)).toBe('keep');

    const b = pool('session', s.id);
    const other = pool('session', s.id);
    expect(await b.adopt('avd;window', alive)).toBeNull();
    const adopted = await b.adopt('avd;no-window', alive);
    expect(adopted).toMatchObject({ address: 'emulator-5554', session: s.id, reuse: 'session' });
    // Held by b: nobody else can adopt it.
    expect(await other.adopt('avd;no-window', alive)).toBeNull();
  });

  it('never adopts under never, and asks the caller to stop released devices', async () => {
    await warm(pool('always', null), 5554);
    const fresh = pool('never', 's1');
    expect(await fresh.adopt('avd;no-window', alive)).toBeNull();
    expect(await warm(fresh, 5556)).toBe('stop');
    // `never` leaves devices kept under `always` alone.
    expect(await fresh.mayTake((await fresh.get('android-tv:emulator-5554'))!)).toBe(false);
  });

  it('acts as never under session without a session, next to always and orphaned devices', async () => {
    await warm(pool('always', null), 5554);
    await warm(pool('session', 'gone'), 5556);
    const p = pool('session', null);
    expect(p.reuse).toBe('never');
    expect(p.keepsDevices).toBe(false);
    expect(await p.adopt('avd;no-window', alive)).toBeNull();
    expect(await p.mayTake((await p.get('android-tv:emulator-5554'))!)).toBe(false);
    expect(await warm(p, 5558)).toBe('stop');
    expect(pool('always', null).keepsDevices).toBe(true);
  });

  it('keeps a device kept under always when a session run borrows it', async () => {
    await warm(pool('always', null), 5554);
    const s = await startDeviceSession({ stateDir });
    const borrower = pool('session', s.id);
    expect(await borrower.adopt('avd;no-window', alive)).toMatchObject({
      reuse: 'always',
      session: s.id,
    });
    expect(await borrower.release('android-tv:emulator-5554')).toBe('keep');

    const { stopped, runStop } = recorder();
    // The borrowing session ends ...
    await endDeviceSession(s.id, { stateDir, runStop });
    // ... and leaves the device up.
    expect(stopped).toEqual([]);
    expect(await borrower.list()).toMatchObject([{ reuse: 'always' }]);
  });

  it("leaves another live session's devices alone and adopts orphans of dead ones", async () => {
    const live = await startDeviceSession({ stateDir });
    await warm(pool('session', live.id), 5554);

    const mine = await startDeviceSession({ stateDir });
    const other = pool('session', mine.id);
    expect(await other.adopt('avd;no-window', alive)).toBeNull();

    // The owning session's process is gone: its device is an orphan anyone may adopt.
    await killSession(live.id);
    expect(await other.adopt('avd;no-window', alive)).toMatchObject({ session: mine.id });
  });

  it('never keeps or adopts a device that did not finish booting', async () => {
    const s = await startDeviceSession({ stateDir });
    const booting = pool('session', s.id);
    await booting.lock('android-tv:emulator-5554');
    expect(await booting.register(device(5554))).toMatchObject({ ready: false });
    expect(await booting.release('android-tv:emulator-5554')).toBe('stop');
    // Its worker died before stopping it: the next one stops it instead of adopting it.
    await booting.unlock('android-tv:emulator-5554');
    const { stopped, runStop } = recorder();
    const next = pool('session', s.id, () => runStop(device(5554).stop));
    expect(await next.adopt('avd;no-window', alive)).toBeNull();
    expect(stopped).toEqual(['emulator-5554']);

    const ready = pool('session', s.id);
    await ready.lock('android-tv:emulator-5556');
    await ready.register(device(5556));
    await ready.markReady('android-tv:emulator-5556');
    expect(await ready.release('android-tv:emulator-5556')).toBe('keep');
  });

  it('stops and drops devices that are no longer alive while adopting', async () => {
    const s = await startDeviceSession({ stateDir });
    await warm(pool('session', s.id), 5554);
    const { stopped, runStop } = recorder();
    const a = pool('session', s.id, () => runStop(device(5554).stop));
    expect(await a.adopt('avd;no-window', async () => false)).toBeNull();
    expect(stopped).toEqual(['emulator-5554']);
    expect(await a.list()).toEqual([]);
  });

  it('keeps a dead-looking device it could not stop in the registry, unlocked', async () => {
    const s = await startDeviceSession({ stateDir });
    await warm(pool('session', s.id), 5554);
    const a = pool('session', s.id, async () => false);
    expect(await a.adopt('avd;no-window', async () => false)).toBeNull();
    expect(await a.list()).toHaveLength(1);
    expect(a.holds('android-tv:emulator-5554')).toBe(false);
  });

  it('stops released devices once their session is over (UI mode closed mid-run)', async () => {
    const s = await startDeviceSession({ stateDir });
    const worker = pool('session', s.id);
    await worker.lock('android-tv:emulator-5554');
    await worker.register(device(5554));
    const { stopped, runStop } = recorder();
    // Teardown runs while the worker still holds its device: it can not stop it ...
    await endDeviceSession(s.id, { stateDir, runStop });
    expect(stopped).toEqual([]);
    // ... so the worker does when it lets go.
    expect(await worker.release('android-tv:emulator-5554')).toBe('stop');
  });

  it('drops install records on register and forget, and the journal when stops reset', async () => {
    const p = pool('never', null);
    const key = 'android-tv:emulator-5554';
    const journal = new DeviceJournal(key, stateDir);
    const record = join(stateDir, 'installs', 'android-tv_emulator-5554', 'com.example.json');
    const install = async () => {
      await mkdir(join(record, '..'), { recursive: true });
      await writeFile(record, '{}');
    };
    await install();
    await journal.mark('network-off');
    await p.lock(key);
    await p.register(device(5554, { resetsOnStop: true }));
    expect(existsSync(record)).toBe(false);
    expect(await new DeviceJournal(key, stateDir).pending()).toEqual({});

    await install();
    await new DeviceJournal(key, stateDir).mark('network-off');
    await p.forget(key);
    expect(existsSync(record)).toBe(false);
    expect(await new DeviceJournal(key, stateDir).pending()).toEqual({});

    // A device whose changes survive a stop (a simulator) keeps its journal.
    await p.lock('tvos:UDID');
    await p.register({ ...device(1), key: 'tvos:UDID' });
    await new DeviceJournal('tvos:UDID', stateDir).mark('launch-payload:app');
    await p.forget('tvos:UDID');
    expect(await new DeviceJournal('tvos:UDID', stateDir).pending()).toEqual({
      'launch-payload:app': true,
    });
  });
});

describe('device sessions', () => {
  it('stops its own and orphaned devices at the end, keeping always and held ones', async () => {
    const session = await startDeviceSession({ stateDir });
    const { stopped, runStop } = recorder();

    const mine = pool('session', session.id);
    await warm(mine, 5554);
    // 5556 is still held by a live worker (this process).
    await mine.lock('android-tv:emulator-5556');
    await mine.register(device(5556));

    await warm(pool('always', session.id), 5558);

    const gone = await startDeviceSession({ stateDir });
    await warm(pool('session', gone.id), 5560);
    await killSession(gone.id);
    // A never worker killed outside any session.
    const killed = pool('never', null);
    await killed.lock('android-tv:emulator-5564');
    await killed.register(device(5564));
    await killed.unlock('android-tv:emulator-5564');

    const otherLive = await startDeviceSession({ stateDir });
    await warm(pool('session', otherLive.id), 5562);

    await endDeviceSession(session.id, { stateDir, runStop, stopOrphansNow: true });
    expect(stopped.sort()).toEqual(['emulator-5554', 'emulator-5560', 'emulator-5564']);
    const left = (await mine.list()).map((d) => d.address).sort();
    expect(left).toEqual(['emulator-5556', 'emulator-5558', 'emulator-5562']);
    expect(existsSync(join(stateDir, 'sessions', `${session.id}.json`))).toBe(false);
  });

  it('decides on the record as it is once locked, not as it was listed', async () => {
    const ending = await startDeviceSession({ stateDir });
    const dead = await startDeviceSession({ stateDir });
    await warm(pool('session', dead.id), 5554);
    await killSession(dead.id);
    // Listed as an orphan, then adopted (and released) by another live session before the
    // ending session gets to lock it.
    const live = await startDeviceSession({ stateDir });
    const adopter = pool('session', live.id);
    expect(await adopter.adopt('avd;no-window', alive)).not.toBeNull();
    expect(await adopter.release('android-tv:emulator-5554')).toBe('keep');

    const { stopped, runStop } = recorder();
    await endSessionDevice(stateDir, ending.id, 'android-tv:emulator-5554', runStop, () => {});
    expect(stopped).toEqual([]);
    expect(await adopter.list()).toHaveLength(1);
  });

  it('keeps devices it could not stop for the next session', async () => {
    const s = await startDeviceSession({ stateDir });
    await warm(pool('session', s.id), 5554);
    await warm(pool('session', s.id), 5556, {
      process: { pid: await deadPid(), startedAt: Date.now() },
    });
    const logs: string[] = [];
    await endDeviceSession(s.id, {
      stateDir,
      runStop: async () => false,
      log: (m) => logs.push(m),
    });
    // 5556's process is gone, so is the device; 5554 has nothing else to go by.
    expect((await pool('never', null).list()).map((d) => d.address)).toEqual(['emulator-5554']);
    expect(logs.join('\n')).toContain('could not stop android-tv device emulator-5554');
  });

  it('never waits for orphans: they are left to the process reaper (web-only runs end at once)', async () => {
    const gone = await startDeviceSession({ stateDir });
    await warm(pool('session', gone.id), 5554);
    await killSession(gone.id);
    const web = await startDeviceSession({ stateDir });
    let hung = false;
    const runStop = async () => {
      hung = true;
      return new Promise<boolean>(() => {});
    };
    await endDeviceSession(web.id, { stateDir, runStop });
    // The orphan is stopped by this process's reaper once it exits, never on the session's clock.
    expect(hung).toBe(false);
    expect(existsSync(join(stateDir, 'sessions', `${web.id}.json`))).toBe(false);
    const handed = reaped.mock.calls.map(([task]) => task);
    const key = 'android-tv:emulator-5554';
    expect(handed).toContainEqual({ kind: 'end-session-device', stateDir, id: web.id, key });
    // What the reaper does with it: the orphan is stopped and forgotten.
    const { stopped, runStop: stop } = recorder();
    await endSessionDevice(stateDir, web.id, key, stop, () => {});
    expect(stopped).toEqual(['emulator-5554']);
    expect(await pool('never', null).list()).toEqual([]);
  });

  it('never signals a recorded device process whose pid now belongs to another process', async () => {
    const s = await startDeviceSession({ stateDir });
    // A live process with the recorded pid, started long after the device was: pid reuse.
    const other = spawn('/bin/sh', ['-c', 'sleep 30'], { stdio: 'ignore', detached: true });
    try {
      await warm(pool('session', s.id), 5554, {
        process: { pid: other.pid!, startedAt: Date.now() - 3_600_000 },
      });
      await endDeviceSession(s.id, { stateDir, runStop: async () => false });
      // Not ours: never signalled, and the device it named is gone, so it is forgotten.
      expect(other.exitCode).toBeNull();
      expect(other.signalCode).toBeNull();
      expect(await pool('never', null).list()).toEqual([]);
    } finally {
      other.kill('SIGKILL');
    }
  });

  it('kills a recorded device process group when its stop command fails', async () => {
    const s = await startDeviceSession({ stateDir });
    const host = spawn('/bin/sh', ['-c', 'sleep 30'], { stdio: 'ignore', detached: true });
    const startedAt = Date.now();
    const exited = new Promise((r) => host.once('exit', (_code, signal) => r(signal)));
    await warm(pool('session', s.id), 5554, { process: { pid: host.pid!, startedAt } });
    await endDeviceSession(s.id, { stateDir, runStop: async () => false });
    expect(await exited).toBe('SIGKILL');
    expect(await pool('never', null).list()).toEqual([]);
  });

  it('releases the lock of a dead worker as its policy says (the process reaper)', async () => {
    const s = await startDeviceSession({ stateDir });
    const { stopped, runStop } = recorder();
    const dead = await deadPid();
    const orphanLock = async (key: string) =>
      writeFile(
        join(stateDir, 'locks', `${key.replace(/[^\w.-]/g, '_')}.lock`),
        JSON.stringify({ pid: dead, token: `dead-${key}` }),
      );
    // Kept: ready, its session is open.
    const kept = pool('session', s.id);
    await kept.lock('android-tv:emulator-5554');
    await kept.register(device(5554));
    await kept.markReady('android-tv:emulator-5554');
    // Stopped: `never`.
    const never = pool('never', null);
    await never.lock('android-tv:emulator-5556');
    await never.register(device(5556));
    await never.markReady('android-tv:emulator-5556');
    // Stopped: its worker died while booting it, even though its session keeps devices.
    const booting = pool('session', s.id);
    await booting.lock('android-tv:emulator-5558');
    await booting.register(device(5558));
    for (const p of [kept, never, booting])
      for (const port of [5554, 5556, 5558]) await p.unlock(`android-tv:emulator-${port}`);
    for (const port of [5554, 5556, 5558]) await orphanLock(`android-tv:emulator-${port}`);
    // Held by a live worker: left alone.
    const live = pool('never', null);
    await live.lock('android-tv:emulator-5560');
    await live.register(device(5560));

    for (const port of [5554, 5556, 5558, 5560]) {
      await releaseOrphanedLock(stateDir, `android-tv:emulator-${port}`, runStop);
    }
    expect(stopped.sort()).toEqual(['emulator-5556', 'emulator-5558']);
    expect((await live.list()).map((d) => d.address).sort()).toEqual([
      'emulator-5554',
      'emulator-5560',
    ]);
    // The kept device's lock is free for the next worker.
    expect(await pool('session', s.id).adopt('avd;no-window', alive)).toMatchObject({
      address: 'emulator-5554',
    });
  });

  it('runs stops at once', async () => {
    const s = await startDeviceSession({ stateDir });
    for (const port of [5554, 5556, 5558]) await warm(pool('session', s.id), port);
    let running = 0;
    let peak = 0;
    const runStop = async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 20));
      running--;
      return true;
    };
    await endDeviceSession(s.id, { stateDir, runStop });
    expect(peak).toBe(3);
  });
});

describe('runStopCommand', () => {
  const node = (code: string, extra: Partial<DeviceStopCommand> = {}): DeviceStopCommand => ({
    command: process.execPath,
    args: ['-e', code],
    ...extra,
  });

  it('reports whether the device stopped', async () => {
    expect(await runStopCommand(node('process.exit(0)'))).toBe(true);
    expect(await runStopCommand(node('process.exit(1)'))).toBe(false);
    expect(await runStopCommand(node('process.exit(149)', { goneExitCodes: [148, 149] }))).toBe(
      true,
    );
    expect(await runStopCommand({ command: join(stateDir, 'missing'), args: [] })).toBe(false);
  });

  it('passes its environment and gives up after the time limit', async () => {
    expect(
      await runStopCommand(
        node('process.exit(process.env.X === "1" ? 0 : 1)', { env: { X: '1' } }),
      ),
    ).toBe(true);
    const t0 = Date.now();
    expect(await runStopCommand(node('setTimeout(() => {}, 10000)'), 100)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5000);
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

  it('keeps no record of an install it can not identify', async () => {
    const apk = join(stateDir, 'app.apk');
    await writeFile(apk, 'build 1');
    let identity: string | null = 'first';
    const opts = {
      device: 'android-tv:emulator-5554',
      appId: 'com.example',
      artifact: apk,
      stateDir,
      identity: async () => identity,
      install: async () => {},
    };
    await installAppIfChanged(opts);
    await writeFile(apk, 'build 2');
    identity = null;
    await installAppIfChanged(opts);
    // Back to build 1, and the device reports the identity build 1 had: still a reinstall.
    await writeFile(apk, 'build 1');
    identity = 'first';
    expect(await installAppIfChanged(opts)).toBe(true);
  });
});

describe('artifactFingerprint', () => {
  async function bundle() {
    const app = join(stateDir, 'App.app');
    await mkdir(join(app, 'sub'), { recursive: true });
    await writeFile(join(app, 'Info.plist'), 'a');
    await writeFile(join(app, 'sub', 'main'), 'bbbb');
    return app;
  }

  it('changes with content, not timestamps', async () => {
    const app = await bundle();
    const first = await artifactFingerprint(app);
    const later = new Date(Date.now() + 5000);
    await utimes(join(app, 'sub', 'main'), later, later);
    expect(await artifactFingerprint(app)).toBe(first);

    // A same-length edit with the modification time put back (normalized-mtime builds).
    const before = await stat(join(app, 'sub', 'main'));
    await writeFile(join(app, 'sub', 'main'), 'cccc');
    await utimes(join(app, 'sub', 'main'), before.atime, before.mtime);
    expect(await artifactFingerprint(app)).not.toBe(first);
  });

  it('records symbolic links and follows those that leave the bundle', async () => {
    const app = await bundle();
    const outside = join(stateDir, 'Frameworks');
    await mkdir(outside);
    await writeFile(join(outside, 'lib'), '1');
    await symlink(outside, join(app, 'Frameworks'));
    await symlink('sub/main', join(app, 'main'));
    const first = await artifactFingerprint(app);

    await writeFile(join(outside, 'lib'), '2');
    const second = await artifactFingerprint(app);
    expect(second).not.toBe(first);

    await unlink(join(app, 'main'));
    await symlink('Info.plist', join(app, 'main'));
    expect(await artifactFingerprint(app)).not.toBe(second);
  });

  it('fingerprints files by content', async () => {
    const apk = join(stateDir, 'a.apk');
    await writeFile(apk, 'x');
    const first = await artifactFingerprint(apk);
    await writeFile(join(stateDir, 'b.apk'), 'x');
    expect(await artifactFingerprint(join(stateDir, 'b.apk'))).toBe(first);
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

  it('loses no update when marks and clears overlap', async () => {
    const journal = new DeviceJournal('tvos:UDID', stateDir);
    await journal.mark('z');
    await Promise.all([
      journal.mark('a'),
      journal.mark('b'),
      journal.clear('z'),
      journal.mark('c'),
    ]);
    expect(await new DeviceJournal('tvos:UDID', stateDir).pending()).toEqual({
      a: true,
      b: true,
      c: true,
    });
  });
});
