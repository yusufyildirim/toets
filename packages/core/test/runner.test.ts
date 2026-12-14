import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DevicePool,
  ToetsError,
  Key,
  type DeviceProviderContext,
  type DriverModule,
} from '../src/index.js';
import {
  describeKeyOverride,
  importUserModule,
  loadDriverModule,
  mergeRuntimeConfig,
  RunningTarget,
  selectDeviceProvider,
  type TargetContext,
} from '../src/runner/index.js';
import { redactAddress } from '../src/runner/target.js';
import { atAddress, serviceHostname } from '../src/runtime/app.js';
import { FakeMockServer, FakeSdkHost } from '../src/testing/index.js';
import { created } from './runner-fixtures/fake-driver.js';

const fixtures = fileURLToPath(new URL('./runner-fixtures', import.meta.url));

async function toetsError(promise: Promise<unknown>): Promise<ToetsError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ToetsError);
  return error as ToetsError;
}

const fakeModule = (platform: DriverModule['platform'], withProvider = false): DriverModule => ({
  platform,
  createDriver: () => Promise.reject(new Error('unused')),
  ...(withProvider
    ? {
        createDeviceProvider: () => ({
          acquire: () => Promise.reject(new Error('unused')),
          dispose: () => Promise.resolve(),
        }),
      }
    : {}),
});

const ctx = (over: Partial<TargetContext> = {}): TargetContext => ({
  workerIndex: 0,
  parallelIndex: 0,
  configDir: fixtures,
  artifactsDir: join(mkdtempSync(join(tmpdir(), 'toets-runner-')), 'w0'),
  log: () => {},
  ...over,
});

describe('importUserModule', () => {
  it('names the missing package and how to install it', async () => {
    const error = await toetsError(importUserModule('@toets/driver-nope', fixtures, 'web driver'));
    expect(error.code).toBe('MODULE_NOT_FOUND');
    expect(error.message).toContain('Cannot find @toets/driver-nope (web driver).');
    expect(error.hint).toContain('npm install -D @toets/driver-nope');
  });

  it('resolves paths from the config directory', async () => {
    const error = await toetsError(importUserModule('./missing.js', fixtures, 'web driver'));
    expect(error.hint).toContain(`config directory (${fixtures})`);
  });
});

describe('loadDriverModule', () => {
  it('loads a driver module by path or takes the module itself', async () => {
    expect((await loadDriverModule('./fake-driver.ts', fixtures, 'web')).platform).toBe('web');
    const module = fakeModule('tvos');
    expect(await loadDriverModule(module, fixtures)).toBe(module);
  });

  it('rejects modules for another platform', async () => {
    const error = await toetsError(loadDriverModule('./fake-driver.ts', fixtures, 'tvos'));
    expect(error.code).toBe('INVALID_DRIVER');
    expect(error.message).toContain('drives web, but the project is tvos');
  });

  it('rejects modules without a DriverModule default export', async () => {
    const error = await toetsError(loadDriverModule('./not-a-driver.ts', fixtures));
    expect(error.code).toBe('INVALID_DRIVER');
  });
});

describe('selectDeviceProvider', () => {
  it('uses the driver provider by default and needs none for web', () => {
    expect(selectDeviceProvider(undefined, fakeModule('web'))).toBeUndefined();
    expect(selectDeviceProvider(undefined, fakeModule('tvos', true))).toBeDefined();
  });

  it('hands managed providers a device pool with the reuse policy in effect', () => {
    const seen: (DeviceProviderContext | undefined)[] = [];
    const module: DriverModule = {
      ...fakeModule('android-tv'),
      createDeviceProvider: (_options, ctx) => {
        seen.push(ctx);
        return { acquire: () => Promise.reject(new Error('unused')), dispose: async () => {} };
      },
    };
    vi.stubEnv('CI', '');
    vi.stubEnv('TOETS_REUSE', '');
    vi.stubEnv('TOETS_SESSION', 'run-1');
    selectDeviceProvider(undefined, module, {}, { headless: false });
    selectDeviceProvider({ mode: 'managed', reuse: 'always' }, module);
    vi.stubEnv('TOETS_REUSE', 'never');
    selectDeviceProvider({ mode: 'managed', reuse: 'always' }, module);
    // Without a session (no defineConfig, the MCP server) `session` acts as `never`.
    vi.stubEnv('TOETS_REUSE', '');
    vi.stubEnv('TOETS_SESSION', '');
    selectDeviceProvider(undefined, module);
    vi.unstubAllEnvs();
    expect(
      seen.map((c) => [c?.pool?.platform, c?.pool?.reuse, c?.pool?.session, c?.headless]),
    ).toEqual([
      ['android-tv', 'session', 'run-1', false],
      ['android-tv', 'always', 'run-1', undefined],
      ['android-tv', 'never', 'run-1', undefined],
      ['android-tv', 'never', null, undefined],
    ]);
  });

  it('fails when managed devices are requested from a driver without a provider', () => {
    expect(() => selectDeviceProvider('managed', fakeModule('tvos'))).toThrow(
      expect.objectContaining({ code: 'NO_MANAGED_DEVICES' }),
    );
  });

  it('builds external and command providers', async () => {
    const external = selectDeviceProvider(
      { mode: 'external', addresses: ['UDID-1'] },
      fakeModule('tvos', true),
    );
    const lease = await external?.acquire(
      { platform: 'tvos' },
      { workerIndex: 3, parallelIndex: 0 },
    );
    expect(lease?.address).toBe('UDID-1');

    const command = selectDeviceProvider(
      { mode: 'command', acquire: `echo '{"address":"emulator-'$TOETS_PARALLEL_INDEX'"}'` },
      fakeModule('android-tv'),
    );
    const leased = await command?.acquire(
      { platform: 'android-tv' },
      { workerIndex: 5, parallelIndex: 2 },
    );
    expect(leased?.address).toBe('emulator-2');
    await leased?.release();
  });
});

describe('mergeRuntimeConfig', () => {
  it('merges option groups key by key', () => {
    expect(
      mergeRuntimeConfig(
        { sdk: true, timeouts: { actionMs: 1 }, keyOverrides: { PLAY: { as: 'PLAY_PAUSE' } } },
        {
          mock: true,
          timeouts: { sdkConnectMs: 2 },
          keyOverrides: { PAUSE: { as: 'PLAY_PAUSE' } },
        },
      ),
    ).toEqual({
      sdk: true,
      mock: true,
      timeouts: { actionMs: 1, sdkConnectMs: 2 },
      keyOverrides: { PLAY: { as: 'PLAY_PAUSE' }, PAUSE: { as: 'PLAY_PAUSE' } },
      services: {},
      idle: {},
      remote: {},
    });
  });

  it('merges services key by key', () => {
    expect(
      mergeRuntimeConfig({ services: { listen: '0.0.0.0' } }, { services: { address: 'h' } })
        .services,
    ).toEqual({ listen: '0.0.0.0', address: 'h' });
  });
});

describe('mergeRuntimeConfig sdk and mock settings', () => {
  const handlers = ['baseline'];

  it('merges settings key by key', () => {
    expect(
      mergeRuntimeConfig(
        { mock: { handlers, port: 1 } },
        { mock: { onUnhandledRequest: 'reject' } },
      ).mock,
    ).toEqual({ handlers, port: 1, onUnhandledRequest: 'reject' });
  });

  it('keeps the shared settings for `true` and turns off for `false`', () => {
    expect(mergeRuntimeConfig({ mock: { handlers } }, { mock: true }).mock).toEqual({ handlers });
    expect(mergeRuntimeConfig({ mock: { handlers } }, { mock: false }).mock).toBe(false);
    expect(mergeRuntimeConfig({ sdk: { port: 3 } }, {}).sdk).toEqual({ port: 3 });
    expect(mergeRuntimeConfig({}, { sdk: true }).sdk).toBe(true);
    expect('mock' in mergeRuntimeConfig({}, {})).toBe(false);
  });
});

describe('RunningTarget', () => {
  it("passes the runner's headless setting to the device provider and the driver", async () => {
    const seen: { provider?: unknown; driver?: unknown } = {};
    const module: DriverModule = {
      platform: 'android-tv',
      createDriver: async (_options, driverCtx) => {
        seen.driver = driverCtx.headless;
        throw new Error('stop here');
      },
      createDeviceProvider: (_options, providerCtx) => {
        seen.provider = providerCtx;
        return {
          acquire: async (spec) => ({
            id: 'd',
            platform: spec.platform,
            address: 'emulator-5554',
            meta: {},
            release: async () => {},
          }),
          dispose: async () => {},
        };
      },
    };
    await expect(RunningTarget.start({ driver: module, headless: false }, ctx())).rejects.toThrow(
      'stop here',
    );
    expect(seen).toEqual({
      provider: { headless: false, pool: expect.any(DevicePool) },
      driver: false,
    });
  });

  it('passes the mock settings to the server factory', async () => {
    const seen: unknown[] = [];
    const target = await RunningTarget.start(
      {
        driver: './fake-driver.ts',
        options: {
          mock: { handlers: ['baseline'], onUnhandledRequest: 'reject' },
        },
      },
      ctx({
        createMockServer: async (opts) => {
          seen.push(opts);
          return new FakeMockServer();
        },
      }),
    );
    await target.stop(() => {});
    expect(seen).toEqual([{ handlers: ['baseline'], onUnhandledRequest: 'reject' }]);
  });

  it('listens where `services` says, on per-worker ports, and hands the app its address', async () => {
    const seen: unknown[] = [];
    const target = await RunningTarget.start(
      {
        driver: './fake-driver.ts',
        options: {
          services: { listen: '0.0.0.0', address: '192.168.1.20' },
          mock: { port: ({ parallelIndex }) => 9500 + parallelIndex },
          sdk: {
            port: ({ parallelIndex }) => 9400 + parallelIndex,
            createHost: async (opts) => {
              seen.push(opts);
              return new FakeSdkHost(created.driver!);
            },
          },
        },
      },
      ctx({
        parallelIndex: 2,
        createMockServer: async (opts) => {
          seen.push(opts);
          return new FakeMockServer();
        },
      }),
    );
    try {
      expect(seen).toEqual([
        { port: 9502, host: '0.0.0.0' },
        { port: 9402, host: '0.0.0.0' },
      ]);
      await target.runtime.app.launch();
      expect(created.driver?.launches[0]?.payload).toMatchObject({
        sdkUrl: 'ws://192.168.1.20:9323',
        mockUrl: 'http://192.168.1.20:9400',
      });
    } finally {
      await target.stop(() => {});
    }
  });

  it('rejects a port that is no port number', async () => {
    const error = await toetsError(
      RunningTarget.start(
        { driver: './fake-driver.ts', options: { sdk: { port: () => 70_000 } } },
        ctx(),
      ),
    );
    expect(error.code).toBe('INVALID_PORT');
    expect(created.driver?.stopped).toBe(true);
  });

  it('starts driver, mock and SDK host, and stops them', async () => {
    let mock: FakeMockServer | undefined;
    let host: FakeSdkHost | undefined;
    const target = await RunningTarget.start(
      {
        driver: './fake-driver.ts',
        options: {
          mock: true,
          sdk: {
            createHost: async () => {
              if (!created.driver) throw new Error('driver must exist before the SDK host');
              return (host = new FakeSdkHost(created.driver));
            },
          },
          keyOverrides: { PLAY: { as: 'PLAY_PAUSE' } },
        },
      },
      ctx({ createMockServer: async () => (mock = new FakeMockServer()) }),
    );
    expect(target.driver).toBe(created.driver);
    expect(created.driver?.started).toBe(true);
    expect(target.runtime.mock).toBe(mock);
    expect(target.runtime.sdkHost).toBe(host);
    expect(target.runtime.keyOverrides).toEqual({ PLAY: { as: 'PLAY_PAUSE' } });
    expect(target.runtime.declaredCapabilities.has('network.mock')).toBe(true);
    expect(target.runtime.declaredCapabilities.has('sync.idle')).toBe(true);
    await target.stop(() => {});
    expect(created.driver?.stopped).toBe(true);
    expect(mock?.closed).toBe(true);
    expect(host?.closedHost).toBe(true);
  });

  it('stops within an odd or fractional time limit', async () => {
    for (const timeoutMs of [9_999, 4_999.5]) {
      const target = await RunningTarget.start({ driver: './fake-driver.ts' }, ctx());
      await target.stop(() => {}, { timeoutMs });
      expect(created.driver?.stopped).toBe(true);
    }
  });

  it('runs the real SDK host by default', async () => {
    const target = await RunningTarget.start(
      { driver: './fake-driver.ts', options: { sdk: true } },
      ctx(),
    );
    try {
      expect(target.runtime.sdkHost?.url).toMatch(/^ws:\/\/localhost:\d+$/);
      expect(target.runtime.sdkHost?.issueToken()).toEqual(expect.any(String));
    } finally {
      await target.stop(() => {});
    }
  });

  it('explains mocking without a mock server factory', async () => {
    const error = await toetsError(
      RunningTarget.start({ driver: './fake-driver.ts', options: { mock: true } }, ctx()),
    );
    expect(error.code).toBe('MOCK_UNAVAILABLE');
    expect(created.driver?.stopped).toBe(true);
  });

  it('tears down what it started when a later step fails', async () => {
    let mock: FakeMockServer | undefined;
    await expect(
      RunningTarget.start(
        {
          driver: './fake-driver.ts',
          options: {
            mock: { createServer: async () => (mock = new FakeMockServer()) },
            sdk: { createHost: () => Promise.reject(new Error('port in use')) },
          },
        },
        ctx(),
      ),
    ).rejects.toThrow('port in use');
    expect(created.driver?.stopped).toBe(true);
    expect(mock?.closed).toBe(true);
  });
});

describe('atAddress', () => {
  it('replaces the host and keeps the form of the URL', () => {
    expect(atAddress('ws://localhost:9323', undefined)).toBe('ws://localhost:9323');
    expect(atAddress('ws://localhost:9323', '10.0.0.2')).toBe('ws://10.0.0.2:9323');
    expect(atAddress('http://localhost:9400', 'tv.example')).toBe('http://tv.example:9400');
    expect(atAddress('http://localhost:9400/', 'fe80::1')).toBe('http://[fe80::1]:9400/');
    expect(atAddress('http://localhost:9400/api', '[::1]')).toBe('http://[::1]:9400/api');
  });

  it('keeps a query and a fragment, and strips only a slash it added', () => {
    expect(atAddress('ws://localhost:9323?x=1', '10.0.0.1')).toBe('ws://10.0.0.1:9323?x=1');
    expect(atAddress('ws://localhost:9323#ab', '10.0.0.1')).toBe('ws://10.0.0.1:9323#ab');
    expect(atAddress('ws://localhost:9323/?x=1', '10.0.0.1')).toBe('ws://10.0.0.1:9323/?x=1');
  });

  it('refuses an address that is no host instead of keeping localhost', () => {
    for (const bad of [
      '192.168.1.20:9400',
      'http://192.168.1.20',
      'tv.local/app',
      '[::1]:9400',
      '[::1]:80',
      '[fe80::1]:80',
      '[::1]:',
      '',
    ]) {
      expect(() => atAddress('ws://localhost:9323', bad || ' ')).toThrow(
        expect.objectContaining({ code: 'INVALID_SERVICE_ADDRESS' }),
      );
      expect(() => serviceHostname(bad)).toThrow(
        expect.objectContaining({ code: 'INVALID_SERVICE_ADDRESS' }),
      );
    }
  });

  it('fails the target before it leases a device or starts a driver', async () => {
    delete created.driver;
    const error = await toetsError(
      RunningTarget.start(
        {
          driver: './fake-driver.ts',
          options: { services: { address: '192.168.1.20:9400' } },
        },
        ctx(),
      ),
    );
    expect(error.code).toBe('INVALID_SERVICE_ADDRESS');
    expect(error.hint).toContain('sdk.port');
    expect(created.driver).toBeUndefined();
  });
});

describe('redactAddress', () => {
  it('drops user info, query and fragment of a URL address', () => {
    expect(redactAddress('ws://user:pw@tv-1:9222/devtools/page/1?token=s3cret#x')).toBe(
      'ws://***@tv-1:9222/devtools/page/1?***',
    );
    expect(redactAddress('https://browsers.example/cdp?token=s3cret')).toBe(
      'https://browsers.example/cdp?***',
    );
    expect(redactAddress('http://tv-1:9222')).toBe('http://tv-1:9222');
  });

  it('logs serials, UDIDs and host:port as they are', () => {
    for (const address of ['emulator-5554', 'localhost:5555', '192.168.1.20:5555', 'UDID-1']) {
      expect(redactAddress(address)).toBe(address);
    }
  });

  it('is what the runner logs for a leased device', async () => {
    const lines: string[] = [];
    const target = await RunningTarget.start(
      {
        driver: './fake-driver.ts',
        devices: { mode: 'external', addresses: ['ws://tv-1:9222/devtools/page/1?token=s3cret'] },
      },
      ctx({ log: (m) => lines.push(m) }),
    );
    await target.stop(() => {});
    expect(lines).toContain('leased web device ws://tv-1:9222/devtools/page/1?***');
    expect(lines.join('\n')).not.toContain('s3cret');
  });
});

describe('formatting helpers', () => {
  it('describes key overrides like the remote step titles', () => {
    expect(describeKeyOverride({ as: Key.RIGHT, holdMs: 800 })).toBe('hold RIGHT 800ms');
    expect(describeKeyOverride({ as: Key.SELECT })).toBe('press SELECT');
  });
});
