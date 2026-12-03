import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DevicePool, type DeviceLease, type DeviceReuse } from '@toets/core';
import { describe, expect, it } from 'vitest';
import {
  createManagedDeviceProvider,
  deviceSetFromLease,
  pickRuntime,
  prepareSimulator,
  versionMatches,
} from '../src/devices.js';
import {
  ATV_1080P,
  ATV_4K,
  DEVICE_TYPES_JSON,
  FakeRunner,
  TVOS_RUNTIME,
  devicesJson,
  runtimesJson,
} from './helpers.js';

interface FakeSim {
  udid: string;
  name: string;
  state: string;
  runtime: string;
}

/**
 * A scripted simctl over a set of simulators whose state changes as commands run: `create`
 * adds a shut down one, `bootstatus` boots it, `shutdown` shuts it down (148 for an unknown
 * simulator, 149 when it is not booted).
 */
function managedRunner(
  devices: Record<string, { udid: string; name: string; state: string }[]> = {},
) {
  const sims: FakeSim[] = Object.entries(devices).flatMap(([runtime, list]) =>
    list.map((d) => ({ ...d, runtime })),
  );
  const find = (args: readonly string[], command: string) =>
    sims.find((d) => d.udid === args[args.indexOf(command) + 1]);
  let created = 0;
  const runner = new FakeRunner()
    .on('list devicetypes', { stdout: DEVICE_TYPES_JSON })
    .on('list runtimes', {
      stdout: runtimesJson([
        { version: '18.4' },
        { version: '27.2' },
        {
          version: '26.3',
          platform: 'iOS',
          identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-3',
        },
      ]),
    })
    .on('list devices', () => {
      const grouped: Record<string, { udid: string; name: string; state: string }[]> = {};
      for (const d of sims) (grouped[d.runtime] ??= []).push({ ...d });
      return { stdout: devicesJson(grouped) };
    })
    .on(' create ', (args) => {
      const i = args.indexOf('create');
      const udid = created++ ? `NEW-UDID-${created}` : 'NEW-UDID';
      sims.push({ udid, name: args[i + 1]!, state: 'Shutdown', runtime: args[i + 3]! });
      return { stdout: `${udid}\n` };
    })
    .on(' bootstatus ', (args) => {
      const sim = find(args, 'bootstatus');
      if (!sim) return { exitCode: 148 };
      sim.state = 'Booted';
      return {};
    })
    .on(' shutdown ', (args) => {
      const sim = find(args, 'shutdown');
      if (!sim) return { exitCode: 148 };
      if (sim.state === 'Shutdown') return { exitCode: 149 };
      sim.state = 'Shutdown';
      return {};
    });
  return Object.assign(runner, { sims });
}

const W0 = 'toets-apple-tv-4k-3rd-generation-at-1080p-27.2-w0';
const W1 = 'toets-apple-tv-4k-3rd-generation-at-1080p-27.2-w1';
const at = (parallelIndex: number) => ({ workerIndex: parallelIndex, parallelIndex });
const TVOS = { platform: 'tvos' } as const;

/**
 * Pools sharing one registry, like worker processes on one machine. Sessions `s1` and `s2` are
 * open (owned by this process) until `kill`ed.
 */
function pools() {
  const stateDir = mkdtempSync(join(tmpdir(), 'toets-state-'));
  mkdirSync(join(stateDir, 'sessions'), { recursive: true });
  for (const id of ['s1', 's2']) {
    writeFileSync(
      join(stateDir, 'sessions', `${id}.json`),
      JSON.stringify({ pid: process.pid, startedAt: 0 }),
    );
  }
  const make = (reuse: DeviceReuse, session: string | null = 's1') =>
    new DevicePool({ platform: 'tvos', reuse, session, stateDir });
  /** The run of session `id` is killed: its devices are orphans. */
  const kill = (id: string) =>
    writeFileSync(
      join(stateDir, 'sessions', `${id}.json`),
      JSON.stringify({ pid: 2_147_483_000, startedAt: 0 }),
    );
  return Object.assign(make, { kill });
}

describe('managed device provider', () => {
  it('creates and boots one simulator per worker on the newest tvOS runtime', async () => {
    const runner = managedRunner();
    const provider = createManagedDeviceProvider({}, { runner, pool: pools()('never') });
    const lease = await provider.acquire(TVOS, at(2));

    const name = 'toets-apple-tv-4k-3rd-generation-at-1080p-27.2-w2';
    expect(runner.lines()).toContain(`xcrun simctl create ${name} ${ATV_1080P} ${TVOS_RUNTIME}`);
    expect(runner.lines()).toContain('xcrun simctl bootstatus NEW-UDID -b');
    expect(lease).toMatchObject({
      id: 'tvos:NEW-UDID',
      platform: 'tvos',
      address: 'NEW-UDID',
      meta: {
        name,
        model: 'Apple TV 4K (3rd generation) (at 1080p)',
        osVersion: '27.2',
        runtimeId: TVOS_RUNTIME,
      },
    });
  });

  it('reuses an existing simulator and leaves one it did not boot running', async () => {
    const runner = managedRunner({ [TVOS_RUNTIME]: [{ udid: 'OLD', name: W0, state: 'Booted' }] });
    const provider = createManagedDeviceProvider({}, { runner, pool: pools()('never') });
    const lease = await provider.acquire(TVOS, at(0));
    await lease.release();
    await provider.dispose();

    expect(lease.address).toBe('OLD');
    expect(runner.lines().some((l) => l.includes('simctl create'))).toBe(false);
    expect(runner.lines().some((l) => l.includes('simctl shutdown'))).toBe(false);
  });

  it('skips a simulator that is booting or shutting down without toets', async () => {
    const runner = managedRunner({
      [TVOS_RUNTIME]: [{ udid: 'USER', name: W0, state: 'Booting' }],
    });
    const lease = await createManagedDeviceProvider({}, { runner, pool: pools()('never') }).acquire(
      TVOS,
      at(0),
    );
    expect(lease).toMatchObject({ address: 'NEW-UDID', meta: { name: W1 } });
    expect(runner.lines().some((l) => l.includes('USER'))).toBe(false);
  });

  it('decides on the simulator state read after locking, not before', async () => {
    // Listed as booted, but shut down (by the worker that released it) by the time it is ours.
    const runner = managedRunner({ [TVOS_RUNTIME]: [{ udid: 'SIM', name: W0, state: 'Booted' }] });
    let lists = 0;
    runner.first('list devices', () => {
      if (lists++ === 1) runner.sims[0]!.state = 'Shutdown';
      return undefined;
    });
    const pool = pools()('never');
    const provider = createManagedDeviceProvider({}, { runner, pool });
    const lease = await provider.acquire(TVOS, at(0));
    // Booted by toets, so registered and shut down when done: not taken for someone else's.
    expect(lease).toMatchObject({ address: 'SIM', meta: { adopted: false } });
    expect(runner.lines()).toContain('xcrun simctl bootstatus SIM -b');
    expect(await pool.list()).toMatchObject([{ key: 'tvos:SIM' }]);
    await provider.dispose();
    expect(runner.sims[0]!.state).toBe('Shutdown');
    expect(await pool.list()).toEqual([]);
  });

  it('shuts down simulators it booted when released under never', async () => {
    const runner = managedRunner();
    const provider = createManagedDeviceProvider({}, { runner, pool: pools()('never') });
    await provider.acquire(TVOS, at(0));
    await provider.dispose();
    expect(runner.lines()).toContain('xcrun simctl shutdown NEW-UDID');
  });

  it('keeps simulators booted under session and the next worker adopts them', async () => {
    const pool = pools();
    const runner = managedRunner();
    const first = createManagedDeviceProvider({}, { runner, pool: pool('session') });
    await first.acquire(TVOS, at(0));
    await first.dispose();
    expect(runner.lines().some((l) => l.includes('shutdown'))).toBe(false);
    expect(await pool('session').list()).toMatchObject([
      {
        key: 'tvos:NEW-UDID',
        session: 's1',
        stop: {
          command: 'xcrun',
          args: ['simctl', 'shutdown', 'NEW-UDID'],
          goneExitCodes: [148, 149],
        },
      },
    ]);

    const before = runner.calls.length;
    const next = createManagedDeviceProvider({}, { runner, pool: pool('session') });
    const lease = await next.acquire(TVOS, at(1));
    expect(lease).toMatchObject({ address: 'NEW-UDID', meta: { adopted: true, name: W0 } });
    expect(
      runner
        .lines()
        .slice(before)
        .some((l) => l.includes('bootstatus')),
    ).toBe(false);
  });

  it('adopts a warm simulator in another slot before booting its own', async () => {
    const pool = pools();
    const runner = managedRunner({ [TVOS_RUNTIME]: [{ udid: 'W0', name: W0, state: 'Shutdown' }] });
    const first = createManagedDeviceProvider({}, { runner, pool: pool('session') });
    // Worker 1 warmed w1 (w0 was held then).
    expect((await first.acquire(TVOS, at(1))).meta).toMatchObject({ name: W1 });
    await first.dispose();

    const before = runner.calls.length;
    const lease = await createManagedDeviceProvider({}, { runner, pool: pool('session') }).acquire(
      TVOS,
      at(0),
    );
    expect(lease.meta).toMatchObject({ name: W1, adopted: true });
    expect(
      runner
        .lines()
        .slice(before)
        .some((l) => l.includes('bootstatus')),
    ).toBe(false);
  });

  it('leaves simulators kept under always alone under never', async () => {
    const pool = pools();
    const runner = managedRunner();
    const kept = createManagedDeviceProvider({}, { runner, pool: pool('always') });
    await kept.acquire(TVOS, at(0));
    await kept.dispose();

    const fresh = createManagedDeviceProvider({}, { runner, pool: pool('never') });
    const lease = await fresh.acquire(TVOS, at(0));
    expect(lease.meta).toMatchObject({ name: W1, adopted: false });
    await fresh.dispose();
    expect(runner.lines()).not.toContain('xcrun simctl shutdown NEW-UDID');
    expect(runner.sims.find((d) => d.udid === 'NEW-UDID')?.state).toBe('Booted');
  });

  it('restarts an orphaned warm simulator under never', async () => {
    const pool = pools();
    const runner = managedRunner();
    const orphan = createManagedDeviceProvider({}, { runner, pool: pool('session', 's2') });
    await orphan.acquire(TVOS, at(0));
    await orphan.dispose();
    pool.kill('s2');

    const before = runner.calls.length;
    const lease = await createManagedDeviceProvider({}, { runner, pool: pool('never') }).acquire(
      TVOS,
      at(0),
    );
    expect(lease).toMatchObject({ address: 'NEW-UDID', meta: { adopted: false } });
    expect(runner.lines().slice(before)).toEqual(
      expect.arrayContaining([
        'xcrun simctl shutdown NEW-UDID',
        'xcrun simctl bootstatus NEW-UDID -b',
      ]),
    );
  });

  it('takes the next slot when another worker or live session holds the simulator', async () => {
    const pool = pools();
    const runner = managedRunner({
      [TVOS_RUNTIME]: [
        { udid: 'A', name: W0, state: 'Booted' },
        { udid: 'B', name: W1, state: 'Shutdown' },
      ],
    });
    const holder = createManagedDeviceProvider({}, { runner, pool: pool('session') });
    await holder.acquire(TVOS, at(0));
    const other = createManagedDeviceProvider({}, { runner, pool: pool('session', 's2') });
    const lease = await other.acquire(TVOS, at(0));
    expect(lease.address).toBe('B');
  });

  it('fails with TVOS_NO_FREE_SIMULATOR when every slot is held', async () => {
    const pool = pools();
    const names = Array.from({ length: 16 }, (_, i) => `${W0.slice(0, -1)}${i}`);
    const runner = managedRunner({
      [TVOS_RUNTIME]: names.map((name, i) => ({ udid: `S${i}`, name, state: 'Shutdown' })),
    });
    const others = pool('session', 's2');
    for (let i = 0; i < 16; i++) expect(await others.lock(`tvos:S${i}`)).toBe(true);
    await expect(
      createManagedDeviceProvider({}, { runner, pool: pool('session') }).acquire(TVOS, at(0)),
    ).rejects.toMatchObject({ code: 'TVOS_NO_FREE_SIMULATOR', hint: expect.any(String) });
    expect(runner.lines().some((l) => l.includes('create'))).toBe(false);
  });

  it('honors model, osVersion and a custom device set', async () => {
    const runner = managedRunner();
    const provider = createManagedDeviceProvider(
      { deviceSet: '/sets/toets', namePrefix: 'toets-ci' },
      { runner, pool: pools()('never') },
    );
    const lease = await provider.acquire(
      { platform: 'tvos', model: 'Apple TV 4K (3rd generation)', osVersion: '18' },
      { workerIndex: 1, parallelIndex: 1 },
    );
    expect(runner.lines()).toContain(
      `xcrun simctl --set /sets/toets create toets-ci-apple-tv-4k-3rd-generation-18.4-w1 ${ATV_4K} com.apple.CoreSimulator.SimRuntime.tvOS-18-4`,
    );
    expect(lease.meta.deviceSet).toBe('/sets/toets');
  });

  it('only names simulators toets-*', () => {
    expect(() => createManagedDeviceProvider({ namePrefix: 'ci' })).toThrow(
      expect.objectContaining({ code: 'TVOS_CONFIG', hint: expect.stringContaining('toets-ci') }),
    );
    expect(() => createManagedDeviceProvider({ namePrefix: 'toetsx' })).toThrow();
    expect(() => createManagedDeviceProvider({ namePrefix: 'toets' })).not.toThrow();
  });

  it('explains a missing runtime or model', async () => {
    const provider = createManagedDeviceProvider(
      {},
      { runner: managedRunner(), pool: pools()('never') },
    );
    await expect(
      provider.acquire({ platform: 'tvos', osVersion: '19' }, { workerIndex: 0, parallelIndex: 0 }),
    ).rejects.toMatchObject({
      code: 'TVOS_RUNTIME_MISSING',
      message: expect.stringContaining('installed: 27.2, 18.4'),
      hint: expect.stringContaining('xcodebuild -downloadPlatform tvOS'),
    });
    await expect(
      provider.acquire(
        { platform: 'tvos', model: 'Apple TV 9' },
        { workerIndex: 0, parallelIndex: 0 },
      ),
    ).rejects.toMatchObject({
      code: 'TVOS_DEVICE_TYPE_MISSING',
      hint: expect.stringContaining('Apple TV 4K (3rd generation) (at 1080p)'),
    });
  });

  it('reports a failed boot with a timeout hint and shuts the half-booted simulator down', async () => {
    const runner = managedRunner();
    runner.first('xcrun simctl bootstatus', () => {
      runner.sims[0]!.state = 'Booting';
      return { exitCode: 1, stderr: 'boom' };
    });
    const pool = pools()('session');
    const provider = createManagedDeviceProvider({ bootTimeoutMs: 5 }, { runner, pool });
    await expect(provider.acquire(TVOS, at(0))).rejects.toMatchObject({
      code: 'TVOS_BOOT_FAILED',
      hint: expect.stringContaining('5ms'),
    });
    expect(runner.calls.find((c) => c.args.includes('bootstatus'))?.opts).toEqual({ timeoutMs: 5 });
    expect(runner.lines()).toContain('xcrun simctl shutdown NEW-UDID');
    expect(runner.sims[0]!.state).toBe('Shutdown');
    expect(await pool.list()).toEqual([]);
    expect(pool.holds('tvos:NEW-UDID')).toBe(false);
  });

  it('gives a slot back when reading its state fails after locking it', async () => {
    const runner = managedRunner({ [TVOS_RUNTIME]: [{ udid: 'SIM', name: W0, state: 'Booted' }] });
    let lists = 0;
    runner.first('list devices', () =>
      lists++ === 1 ? { exitCode: 1, stderr: 'CoreSimulatorService crashed' } : undefined,
    );
    const pool = pools()('never');
    const provider = createManagedDeviceProvider({}, { runner, pool });
    await expect(provider.acquire(TVOS, at(0))).rejects.toMatchObject({
      code: 'TVOS_SIMCTL_FAILED',
    });
    expect(pool.holds('tvos:SIM')).toBe(false);
    expect(await pool.lock('tvos:SIM')).toBe(true);
  });

  it('stops every simctl call of an acquire when it is aborted', async () => {
    const runner = managedRunner();
    const abort = new AbortController();
    abort.abort();
    const provider = createManagedDeviceProvider({}, { runner, pool: pools()('never') });
    await provider.acquire(TVOS, { ...at(0), signal: abort.signal }).catch(() => {});
    expect(runner.calls.length).toBeGreaterThan(0);
    for (const call of runner.calls) expect(call.opts?.signal?.aborted).toBe(true);
  });
});

describe('prepareSimulator', () => {
  const devices = devicesJson({
    [TVOS_RUNTIME]: [{ udid: 'TV-1', name: 'Apple TV', state: 'Shutdown' }],
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
      { udid: 'PHONE', name: 'iPhone 17', state: 'Booted' },
    ],
  });

  it('boots a shut down tvOS simulator and describes it', async () => {
    const runner = new FakeRunner().on('xcrun simctl --set /set list devices', { stdout: devices });
    const sim = await prepareSimulator('tv-1', { deviceSet: '/set', runner });
    expect(sim).toEqual({
      udid: 'TV-1',
      name: 'Apple TV',
      runtimeId: TVOS_RUNTIME,
      osVersion: '27.2',
      deviceSet: '/set',
    });
    expect(runner.lines()).toContain('xcrun simctl --set /set bootstatus TV-1 -b');
  });

  it('rejects unknown and non-tvOS simulators', async () => {
    const runner = new FakeRunner().on('xcrun simctl list devices', { stdout: devices });
    await expect(prepareSimulator('NOPE', { runner })).rejects.toMatchObject({
      code: 'TVOS_SIMULATOR_NOT_FOUND',
    });
    await expect(prepareSimulator('PHONE', { runner })).rejects.toMatchObject({
      code: 'TVOS_NOT_A_TVOS_SIMULATOR',
    });
  });

  it('surfaces simctl failures', async () => {
    const runner = new FakeRunner().on('xcrun simctl list devices', {
      exitCode: 72,
      stderr: 'xcrun: error: unable to find utility "simctl"',
    });
    await expect(prepareSimulator('TV-1', { runner })).rejects.toMatchObject({
      code: 'TVOS_SIMCTL_FAILED',
      message: expect.stringContaining('unable to find utility'),
    });
  });
});

describe('helpers', () => {
  const lease = (meta: Record<string, unknown>): DeviceLease => ({
    id: 'x',
    platform: 'tvos',
    address: 'udid',
    meta,
    release: async () => {},
  });

  it('reads the device set from lease meta or a simlock environment', () => {
    expect(deviceSetFromLease(undefined)).toBeUndefined();
    expect(deviceSetFromLease(lease({}))).toBeUndefined();
    expect(deviceSetFromLease(lease({ deviceSet: '/a' }))).toBe('/a');
    expect(deviceSetFromLease(lease({ environment: { SIMLOCK_IOS_DEVICE_SET: '/b' } }))).toBe('/b');
  });

  it('matches version prefixes by segment', () => {
    expect(versionMatches('18.4', '18')).toBe(true);
    expect(versionMatches('18.4.1', '18.4')).toBe(true);
    expect(versionMatches('18.40', '18.4')).toBe(false);
    expect(versionMatches('1.8', '18')).toBe(false);
  });

  it('ignores unavailable runtimes', () => {
    const runtimes = JSON.parse(
      runtimesJson([{ version: '27.2', isAvailable: false }, { version: '18.4' }]),
    ).runtimes;
    const mapped = runtimes.map(
      (r: { identifier: string; name: string; version: string; isAvailable: boolean }) => ({
        ...r,
        platform: 'tvOS',
        supportedDeviceTypeIds: undefined,
      }),
    );
    expect(pickRuntime(mapped).version).toBe('18.4');
  });
});
