import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DevicePool, type DeviceReuse, type DeviceStopCommand } from '@toets/core';
import { describe, expect, it, vi } from 'vitest';
import androidTv from '../src/index.js';
import {
  avdName,
  CLEAN_SNAPSHOT,
  CLEAN_SNAPSHOT_MARKER,
  ManagedDeviceProvider,
  type ManagedProviderOptions,
} from '../src/devices/managed.js';
import { bootedDevice, FakeRunner } from './fake-runner.js';

const AVD = 'toets_tv_1080p_api33_android-tv';

/** An AVD whose clean snapshot was saved completely. */
function readyAvd(avdHome: string): void {
  mkdirSync(join(avdHome, `${AVD}.avd`, 'snapshots', CLEAN_SNAPSHOT), { recursive: true });
  writeFileSync(join(avdHome, `${AVD}.avd`, CLEAN_SNAPSHOT_MARKER), '');
  writeFileSync(join(avdHome, `${AVD}.ini`), '');
}

function setup(
  opts: ManagedProviderOptions = {},
  extra: {
    running?: string[];
    busyPorts?: number[];
    reuse?: DeviceReuse;
    session?: string | null;
    stateDir?: string;
  } = {},
) {
  const sdkRoot = mkdtempSync(join(tmpdir(), 'toets-sdk-'));
  for (const api of ['31', '33'])
    mkdirSync(join(sdkRoot, 'system-images', `android-${api}`, 'android-tv', 'arm64-v8a'), {
      recursive: true,
    });
  const avdHome = mkdtempSync(join(tmpdir(), 'toets-avd-'));
  const runner = bootedDevice(new FakeRunner());
  const running = [...(extra.running ?? [])];
  runner
    .on(
      'adb devices',
      () => `List of devices attached\n${running.map((s) => `${s}\tdevice`).join('\n')}\n`,
    )
    .on('avdmanager create avd', (args) => {
      const name = args[args.indexOf('--name') + 1]!;
      writeFileSync(join(avdHome, `${name}.ini`), '');
      mkdirSync(join(avdHome, `${name}.avd`), { recursive: true });
      return '';
    })
    .on('emu avd snapshot save', () => {
      mkdirSync(join(avdHome, `${AVD}.avd`, 'snapshots', CLEAN_SNAPSHOT), { recursive: true });
      return 'OK\n';
    })
    .on('emu avd snapshot load', 'OK\n')
    .on('emu kill', (args) => {
      const port = args[1]!.replace('emulator-', '');
      for (const p of runner.processes) if (p.call.args.includes(port)) p.exit(0);
      return 'OK\n';
    });
  const busy = new Set(extra.busyPorts ?? []);
  const stateDir = extra.stateDir ?? mkdtempSync(join(tmpdir(), 'toets-state-'));
  // Session `s1` is open (owned by this process).
  mkdirSync(join(stateDir, 'sessions'), { recursive: true });
  writeFileSync(
    join(stateDir, 'sessions', 's1.json'),
    JSON.stringify({ pid: process.pid, startedAt: 0 }),
  );
  // Stop commands of dead devices go through the fake too.
  const runStop = async (stop: DeviceStopCommand) =>
    (await runner.run(stop.command, stop.args)).exitCode === 0;
  const pool = (
    reuse: DeviceReuse = extra.reuse ?? 'never',
    session = extra.session === undefined ? 's1' : extra.session,
  ) => new DevicePool({ platform: 'android-tv', reuse, session, stateDir, runStop });
  const provider = new ManagedDeviceProvider({ abi: 'arm64-v8a', avdHome, ...opts }, sdkRoot, {
    runner,
    env: {},
    pool: pool(),
    isPortFree: async (p) => !busy.has(p),
    settleMs: 0,
  });
  /** Another worker process on the same machine (same registry, other locks). */
  const another = (o: ManagedProviderOptions = opts, reuse?: DeviceReuse) =>
    new ManagedDeviceProvider({ abi: 'arm64-v8a', avdHome, ...o }, sdkRoot, {
      runner,
      env: {},
      pool: pool(reuse),
      isPortFree: async (p) => !busy.has(p),
      settleMs: 0,
    });
  const emulatorSpawns = () =>
    runner.calls.filter((c) => c.kind === 'spawn').map((c) => c.args.join(' '));
  return { provider, another, runner, avdHome, sdkRoot, running, emulatorSpawns, stateDir, pool };
}

const spec = { platform: 'android-tv' as const, model: 'tv_1080p', osVersion: '33' };

/** Waits until the provider got as far as `reached` says, however slow the machine is. */
async function until(reached: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!reached()) throw new Error('not reached yet');
    },
    { timeout: 10_000, interval: 1 },
  );
}

/** Whether the provider polled `adb` for `command` (`sys.boot_completed`: the emulator boots). */
const polled = (t: { runner: { lines(kind: 'run'): string[] } }, command: string) => () =>
  t.runner.lines('run').some((l) => l.includes(command));

describe('ManagedDeviceProvider', () => {
  it('creates the AVD and its clean snapshot once, then boots read-only instances from it', async () => {
    const t = setup();
    const lease = await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });

    const create = t.runner.calls.find((c) => c.file.endsWith('avdmanager'))!;
    expect(create.args).toEqual([
      'create',
      'avd',
      '--name',
      AVD,
      '--package',
      'system-images;android-33;android-tv;arm64-v8a',
      '--device',
      'tv_1080p',
      '--force',
    ]);
    expect(create.opts).toMatchObject({ input: 'no\n' });

    expect(t.emulatorSpawns()).toEqual([
      `-avd ${AVD} -port 5554 -no-boot-anim -no-audio -no-window -no-snapshot-load`,
      `-avd ${AVD} -port 5554 -no-boot-anim -no-audio -no-window -read-only -snapshot ${CLEAN_SNAPSHOT} -no-snapshot-save`,
    ]);
    expect(t.runner.lines('run')).toContain(
      `adb -s emulator-5554 emu avd snapshot save ${CLEAN_SNAPSHOT}`,
    );
    expect(t.runner.processes[0]?.call.args).toContain('-no-snapshot-load');

    expect(lease).toMatchObject({
      id: `${AVD}@emulator-5554`,
      platform: 'android-tv',
      address: 'emulator-5554',
      meta: { avd: AVD, port: 5554, api: '33', snapshot: CLEAN_SNAPSHOT },
    });

    const second = await t.provider.acquire(spec, { workerIndex: 1, parallelIndex: 1 });
    expect(second.address).toBe('emulator-5556');
    expect(t.runner.calls.filter((c) => c.file.endsWith('avdmanager'))).toHaveLength(1);
    expect(t.emulatorSpawns()).toHaveLength(3);
  });

  it('skips ports used by other emulators or processes', async () => {
    const t = setup({}, { running: ['emulator-5554'], busyPorts: [5557] });
    const lease = await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    expect(lease.address).toBe('emulator-5558');
  });

  it('stops released emulators under never and boots a fresh one for the next worker', async () => {
    const t = setup();
    const lease = await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    // Dies with the worker: never kept.
    expect(t.runner.processes.at(-1)!.kept).toBe(false);
    await lease.release();
    await lease.release();
    expect(t.runner.lines('run').filter((l) => l.endsWith('emu kill'))).toHaveLength(2);
    expect(await t.pool().list()).toEqual([]);
    const again = await t.provider.acquire(spec, { workerIndex: 3, parallelIndex: 0 });
    expect(again.meta).toMatchObject({ adopted: false });
    expect(t.emulatorSpawns()).toHaveLength(3);
  });

  it('kills the emulators it booted on dispose under never', async () => {
    const t = setup();
    await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    await t.provider.dispose();
    expect(t.runner.lines('run').at(-1)).toBe('adb -s emulator-5554 emu kill');
    await expect(t.runner.processes[1]!.exited).resolves.toBe(0);
  });

  it('keeps emulators warm under session and the next worker adopts them as they are', async () => {
    const t = setup({}, { reuse: 'session' });
    const first = await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    const boot = t.runner.calls.filter((c) => c.kind === 'spawn').at(-1)!;
    // Kept once registered, output in a file: it outlives the worker.
    expect(t.runner.processes.at(-1)!.kept).toBe(true);
    expect((boot.opts as { logFile?: string }).logFile).toContain('toets-emulator-5554.log');
    t.running.push(first.address);
    t.runner.on('emu avd name', `${AVD}\nOK\n`);
    const kills = () => t.runner.lines('run').filter((l) => l.endsWith('emu kill')).length;
    // One kill: the cold boot that saved the clean snapshot.
    expect(kills()).toBe(1);
    await t.provider.dispose();
    expect(kills()).toBe(1);
    expect(await t.pool().list()).toMatchObject([
      {
        key: 'android-tv:emulator-5554',
        address: 'emulator-5554',
        reuse: 'session',
        session: 's1',
        resetsOnStop: true,
      },
    ]);

    const next = t.another();
    const lease = await next.acquire(spec, { workerIndex: 1, parallelIndex: 0 });
    expect(lease).toMatchObject({ address: 'emulator-5554', meta: { adopted: true } });
    expect(t.emulatorSpawns()).toHaveLength(2);
    // No snapshot load: read-only instances refuse it and would restart.
    expect(t.runner.lines('run').some((l) => l.includes('snapshot load'))).toBe(false);
  });

  it('never hands one warm emulator to two workers', async () => {
    const t = setup({}, { reuse: 'session' });
    const first = await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    t.running.push(first.address);
    t.runner.on('emu avd name', `${AVD}\nOK\n`);
    await first.release();

    const [a, b] = await Promise.all([
      t.another().acquire(spec, { workerIndex: 1, parallelIndex: 0 }),
      t.another().acquire(spec, { workerIndex: 2, parallelIndex: 1 }),
    ]);
    expect(new Set([a.address, b.address]).size).toBe(2);
    expect([a.meta.adopted, b.meta.adopted].sort()).toEqual([false, true]);
  });

  it('drops warm emulators that are gone and boots instead', async () => {
    const t = setup({}, { reuse: 'session' });
    await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    await t.provider.dispose();
    // Not listed by adb any more (closed by hand).
    const lease = await t.another().acquire(spec, { workerIndex: 1, parallelIndex: 0 });
    expect(lease.meta).toMatchObject({ adopted: false });
    expect(t.emulatorSpawns()).toHaveLength(3);
  });

  it('replaces warm emulators booted with another window mode', async () => {
    const t = setup({}, { reuse: 'session' });
    const headless = await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    t.running.push(headless.address);
    t.runner.on('emu avd name', `${AVD}\nOK\n`).on('emu kill', (args) => {
      t.running.splice(t.running.indexOf(args[1]!), 1);
      return 'OK\n';
    });
    await t.provider.dispose();

    const headed = t.another({ headless: false });
    const lease = await headed.acquire(spec, { workerIndex: 1, parallelIndex: 0 });
    expect(lease.meta).toMatchObject({ adopted: false });
    expect(t.runner.lines('run')).toContain('adb -s emulator-5554 emu kill');
    expect(t.emulatorSpawns().at(-1)).not.toContain('-no-window');
    expect(await t.pool().list()).toMatchObject([{ address: lease.address }]);
  });

  it('releases the port when the emulator can not be started', async () => {
    const t = setup();
    readyAvd(t.avdHome);
    const spawn = t.runner.spawn.bind(t.runner);
    t.runner.spawn = () => {
      throw new Error('EMFILE: too many open files');
    };
    await expect(t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 })).rejects.toThrow(
      'EMFILE',
    );
    t.runner.spawn = spawn;
    const lease = await t.another().acquire(spec, { workerIndex: 1, parallelIndex: 0 });
    expect(lease.address).toBe('emulator-5554');
  });

  it('leaves emulators kept under always alone when the window mode changes', async () => {
    const t = setup({}, { reuse: 'always' });
    const headless = await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    t.running.push(headless.address);
    t.runner.on('emu avd name', `${AVD}\nOK\n`);
    await t.provider.dispose();
    const kills = () => t.runner.lines('run').filter((l) => l.endsWith('emu kill')).length;
    const before = kills();

    const headed = t.another({ headless: false }, 'session');
    const lease = await headed.acquire(spec, { workerIndex: 1, parallelIndex: 0 });
    expect(lease.address).toBe('emulator-5556');
    expect(kills()).toBe(before);
    expect((await t.pool().list()).map((d) => [d.address, d.reuse]).sort()).toEqual([
      ['emulator-5554', 'always'],
      ['emulator-5556', 'session'],
    ]);
  });

  it('acts as never under session when there is no session', async () => {
    const t = setup({}, { reuse: 'session', session: null });
    const provider = new ManagedDeviceProvider(
      { abi: 'arm64-v8a', avdHome: t.avdHome },
      t.sdkRoot,
      {
        runner: t.runner,
        env: {},
        pool: new DevicePool({
          platform: 'android-tv',
          reuse: 'session',
          session: null,
          stateDir: t.stateDir,
        }),
        isPortFree: async () => true,
        settleMs: 0,
      },
    );
    await provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    await provider.dispose();
    expect(t.runner.lines('run').at(-1)).toBe('adb -s emulator-5554 emu kill');
  });

  it('boots with the window, arguments and pool from the driver module', async () => {
    const pool = new DevicePool({ platform: 'android-tv', reuse: 'always', session: null });
    const provider = androidTv.createDeviceProvider?.(
      { managed: { emulatorArgs: ['-gpu', 'swiftshader_indirect'] } },
      { headless: false, pool },
    );
    expect(provider).toBeInstanceOf(ManagedDeviceProvider);
    const internals = provider as unknown as {
      options: ManagedProviderOptions;
      pool: DevicePool;
    };
    expect(internals.options).toEqual({
      emulatorArgs: ['-gpu', 'swiftshader_indirect'],
      headless: false,
    });
    expect(internals.pool).toBe(pool);
  });

  it('explains a missing system image', async () => {
    const t = setup();
    const err = await t.provider
      .acquire({ ...spec, osVersion: '34' }, { workerIndex: 0, parallelIndex: 0 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'ANDROID_SYSTEM_IMAGE_MISSING' });
    expect((err as Error & { hint: string }).hint).toContain(
      'sdkmanager "system-images;android-34;android-tv;arm64-v8a"',
    );
    expect((err as Error & { hint: string }).hint).toContain('31, 33');
  });

  it('picks the newest installed image when no API level is given', () => {
    const t = setup();
    expect(t.provider.resolveImage({ platform: 'android-tv' })).toMatchObject({
      api: '33',
      model: 'tv_1080p',
    });
  });

  it('resolves an explicit x86 image', () => {
    const sdkRoot = mkdtempSync(join(tmpdir(), 'toets-sdk-x86-'));
    mkdirSync(join(sdkRoot, 'system-images', 'android-33', 'android-tv', 'x86'), {
      recursive: true,
    });
    const provider = new ManagedDeviceProvider({ abi: 'x86' }, sdkRoot, { env: {} });
    expect(provider.resolveImage(spec)).toMatchObject({
      api: '33',
      abi: 'x86',
      pkg: 'system-images;android-33;android-tv;x86',
    });
  });

  it('falls back from x86_64 to x86 on x64 hosts and suggests x86 when missing', () => {
    const sdkRoot = mkdtempSync(join(tmpdir(), 'toets-sdk-x64-'));
    mkdirSync(join(sdkRoot, 'system-images', 'android-33', 'android-tv', 'x86'), {
      recursive: true,
    });
    const provider = new ManagedDeviceProvider({}, sdkRoot, { env: {}, hostArch: 'x64' });
    expect(provider.resolveImage(spec)).toMatchObject({
      api: '33',
      abi: 'x86',
      pkg: 'system-images;android-33;android-tv;x86',
    });
    expect(() => provider.resolveImage({ ...spec, osVersion: '34' })).toThrow(
      /No android-tv system image for API 34 \(x86_64 \/ x86\)/,
    );
    try {
      provider.resolveImage({ ...spec, osVersion: '34' });
    } catch (err) {
      expect((err as Error & { hint: string }).hint).toContain(
        'sdkmanager "system-images;android-34;android-tv;x86"',
      );
    }
  });

  it('passes ANDROID_AVD_HOME to both avdmanager and emulator', async () => {
    const t = setup();
    await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    const create = t.runner.calls.find(
      (c) => c.kind === 'run' && c.file.endsWith('avdmanager') && c.args[0] === 'create',
    );
    const emulator = t.runner.calls.find((c) => c.kind === 'spawn' && c.file.endsWith('emulator'));
    expect((create?.opts as { env?: NodeJS.ProcessEnv } | undefined)?.env?.ANDROID_AVD_HOME).toBe(
      t.avdHome,
    );
    expect((emulator?.opts as { env?: NodeJS.ProcessEnv } | undefined)?.env?.ANDROID_AVD_HOME).toBe(
      t.avdHome,
    );
  });

  it('fails clearly when the emulator dies while booting', async () => {
    const t = setup();
    readyAvd(t.avdHome);
    t.runner.on('get-state', { exitCode: 1, stderr: 'offline' });
    const pending = t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    await until(() => t.runner.processes.length > 0);
    t.runner.processes[0]!.exit(1);
    await expect(pending).rejects.toMatchObject({ code: 'ANDROID_EMULATOR_FAILED' });
  });

  it('makes a clean snapshot again when the last one was cut short', async () => {
    const t = setup();
    // A snapshot directory without the marker: saving it was interrupted.
    mkdirSync(join(t.avdHome, `${AVD}.avd`, 'snapshots', CLEAN_SNAPSHOT, 'partial'), {
      recursive: true,
    });
    writeFileSync(join(t.avdHome, `${AVD}.ini`), '');
    await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    expect(t.emulatorSpawns()[0]).toContain('-no-snapshot-load');
    expect(existsSync(join(t.avdHome, `${AVD}.avd`, 'snapshots', CLEAN_SNAPSHOT, 'partial'))).toBe(
      false,
    );
    expect(existsSync(join(t.avdHome, `${AVD}.avd`, CLEAN_SNAPSHOT_MARKER))).toBe(true);
  });

  it('registers the snapshot emulator as not ready while it makes the snapshot', async () => {
    const t = setup();
    let during: unknown;
    // Read the pool before the snapshot "finishes": a list still pending then may only see the
    // registry after the emulator was marked ready or removed.
    t.runner.on('emu avd snapshot save', async () => {
      during = await t.pool().list();
      mkdirSync(join(t.avdHome, `${AVD}.avd`, 'snapshots', CLEAN_SNAPSHOT), { recursive: true });
      return 'OK\n';
    });
    await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    expect(during).toMatchObject([
      { address: 'emulator-5554', ready: false, meta: { purpose: CLEAN_SNAPSHOT } },
    ]);
  });

  it('stops a booting emulator at once when the start is aborted', async () => {
    const t = setup();
    readyAvd(t.avdHome);
    t.runner.on('getprop sys.boot_completed', '0\n');
    const abort = new AbortController();
    const pending = t.provider.acquire(spec, {
      workerIndex: 0,
      parallelIndex: 0,
      signal: abort.signal,
    });
    await until(polled(t, 'sys.boot_completed'));
    const started = Date.now();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'RUN_STOPPED' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(t.runner.lines('run')).toContain('adb -s emulator-5554 emu kill');
    await expect(t.runner.processes[0]!.exited).resolves.toBe(0);
    expect(await t.pool().list()).toEqual([]);
    // The port is free again.
    t.runner.on('getprop sys.boot_completed', '1\n');
    const lease = await t.another().acquire(spec, { workerIndex: 1, parallelIndex: 0 });
    expect(lease.address).toBe('emulator-5554');
  });

  it('stops the snapshot emulator and keeps no partial snapshot when aborted while settling', async () => {
    const t = setup({}, {});
    const slow = new ManagedDeviceProvider({ abi: 'arm64-v8a', avdHome: t.avdHome }, t.sdkRoot, {
      runner: t.runner,
      env: {},
      pool: t.pool(),
      isPortFree: async () => true,
      settleMs: 60_000,
    });
    const abort = new AbortController();
    const pending = slow.acquire(spec, { workerIndex: 0, parallelIndex: 0, signal: abort.signal });
    // Booted (the last boot check ran): settling now.
    await until(polled(t, 'service check activity'));
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'RUN_STOPPED' });
    expect(t.runner.lines('run')).toContain('adb -s emulator-5554 emu kill');
    expect(t.runner.lines('run').some((l) => l.includes('snapshot save'))).toBe(false);
    expect(existsSync(join(t.avdHome, `${AVD}.avd`, CLEAN_SNAPSHOT_MARKER))).toBe(false);
    expect(await t.pool().list()).toEqual([]);
  });

  it('kills an emulator at once when `emu kill` fails (a boot stopped before adb saw it)', async () => {
    const t = setup();
    readyAvd(t.avdHome);
    t.runner.on('getprop sys.boot_completed', '0\n');
    t.runner.on('emu kill', { exitCode: 1, stderr: "error: device 'emulator-5554' not found" });
    const abort = new AbortController();
    const pending = t.provider.acquire(spec, {
      workerIndex: 0,
      parallelIndex: 0,
      signal: abort.signal,
    });
    await until(polled(t, 'sys.boot_completed'));
    const started = Date.now();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: 'RUN_STOPPED' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(t.runner.processes[0]!.signals).toEqual(['SIGKILL']);
    expect(await t.pool().list()).toEqual([]);
  });

  it('keeps a booting emulator tied to the worker until it is registered, then lets it outlive it', async () => {
    const t = setup({}, { reuse: 'session' });
    readyAvd(t.avdHome);
    let keptBeforeRegistered: boolean | undefined;
    t.runner.on('get-state', () => {
      keptBeforeRegistered ??= t.runner.processes[0]!.kept;
      return 'device\n';
    });
    await t.provider.acquire(spec, { workerIndex: 0, parallelIndex: 0 });
    expect(keptBeforeRegistered).toBe(true);
    expect((await t.pool().list())[0]).toMatchObject({
      process: t.runner.processes[0]!.group,
      ready: true,
    });
  });

  it('reports avdmanager failures', async () => {
    const t = setup();
    t.runner.on('avdmanager create avd', {
      exitCode: 1,
      stderr: 'Error: Invalid --device tv_9000',
    });
    await expect(
      t.provider.acquire({ ...spec, model: 'tv_9000' }, { workerIndex: 0, parallelIndex: 0 }),
    ).rejects.toMatchObject({
      code: 'ANDROID_AVD_FAILED',
    });
  });
});

describe('avdName', () => {
  it('is a valid AVD name', () => {
    expect(avdName('Television (1080p)', '33', 'google-tv')).toBe(
      'toets_Television__1080p__api33_google-tv',
    );
  });
});
