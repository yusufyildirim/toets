import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ToetsError } from '@toets/core';
import { FakeMockServer, FakeSdkHost } from '@toets/core/testing';
import { http, HttpResponse } from '@toets/mock';
import { describe, expect, it, vi } from 'vitest';
import {
  platforms,
  type ToetsProjectConfig,
  type PlatformProjectOptions,
} from '../../src/config.js';
import { acquireWorker, failureDumpBudget, workerStopBudget } from '../../src/fixtures.js';
import { ToetsWorker } from '../../src/worker.js';
import { registry } from '../e2e/fake-app.js';

const e2eDir = join(dirname(new URL(import.meta.url).pathname), '..', 'e2e');

const configOf = (
  platform: 'web' | 'tvOS' | 'androidTV',
  opts: PlatformProjectOptions = {},
): ToetsProjectConfig => (platforms[platform](opts).use as { toets: ToetsProjectConfig }).toets;

async function toetsError(promise: Promise<unknown>): Promise<ToetsError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ToetsError);
  return error as ToetsError;
}

describe('ToetsWorker', () => {
  const ctx = () => ({
    workerIndex: 0,
    parallelIndex: 0,
    configDir: e2eDir,
    artifactsDir: join(mkdtempSync(join(tmpdir(), 'toets-worker-')), 'w0'),
    log: () => {},
  });

  it('starts driver, mock and SDK host, and stops them', async () => {
    const config = configOf('web', {
      driver: './fake-web-driver.ts',
      toets: {
        mock: { createServer: async () => (registry.mock = new FakeMockServer()) },
        sdk: {
          createHost: async () => {
            if (!registry.driver) throw new Error('driver must exist before the SDK host');
            return (registry.host = new FakeSdkHost(registry.driver));
          },
        },
      },
    });
    const worker = await ToetsWorker.start(config, ctx());
    expect(worker.driver).toBe(registry.driver);
    expect(registry.driver?.started).toBe(true);
    expect(worker.runtime.declaredCapabilities.has('network.mock')).toBe(true);
    expect(worker.runtime.declaredCapabilities.has('sync.idle')).toBe(true);
    await worker.stop(() => {});
    expect(registry.driver?.stopped).toBe(true);
    expect(registry.mock?.closed).toBe(true);
  });

  it('runs the real mock server and SDK host by default', async () => {
    const config = configOf('web', {
      driver: './fake-web-driver.ts',
      toets: { mock: true, sdk: true },
    });
    const worker = await ToetsWorker.start(config, ctx());
    const { mock, sdkHost } = worker.runtime;
    try {
      expect(sdkHost?.url).toMatch(/^ws:\/\/localhost:\d+$/);
      expect(sdkHost?.issueToken()).toEqual(expect.any(String));
      expect(mock?.url).toMatch(/^http:\/\/localhost:\d+$/);
      mock?.use(http.get('https://api.example.com/v1/ping', () => HttpResponse.json({ ok: true })));
      const res = await fetch(`${mock?.url}/v1/ping`, {
        headers: { 'x-toets-original-origin': 'https://api.example.com' },
      });
      expect(await res.json()).toEqual({ ok: true });
      expect(mock?.requests({ url: '/v1/ping' })).toHaveLength(1);
      expect(mock?.toHar?.()).toMatchObject({ log: { version: '1.2' } });
    } finally {
      await worker.stop(() => {});
    }
    await expect(fetch(`${mock?.url}/v1/ping`)).rejects.toThrow();
  });

  it('passes the mock settings from config to the real mock server', async () => {
    const origin = { 'x-toets-original-origin': 'https://api.example.com' };
    const config = configOf('web', {
      driver: './fake-web-driver.ts',
      toets: {
        mock: {
          handlers: [http.get('https://api.example.com/v1/config', () => HttpResponse.json(1))],
          onUnhandledRequest: 'reject',
        },
      },
    });
    const worker = await ToetsWorker.start(config, ctx());
    const { mock } = worker.runtime;
    try {
      mock?.use(http.get('https://api.example.com/v1/config', () => HttpResponse.json(2)));
      const overridden = await fetch(`${mock?.url}/v1/config`, { headers: origin });
      expect(await overridden.json()).toBe(2);
      mock?.resetHandlers();
      const baseline = await fetch(`${mock?.url}/v1/config`, { headers: origin });
      expect(await baseline.json()).toBe(1);
      const unhandled = await fetch(`${mock?.url}/v1/other`, { headers: origin });
      expect(unhandled.status).toBe(502);
    } finally {
      await worker.stop(() => {});
    }
  });

  it('rejects baseline handlers that are not MSW handlers', async () => {
    const config = configOf('web', {
      driver: './fake-web-driver.ts',
      toets: { mock: { handlers: [{} as never] } },
    });
    const error = await toetsError(ToetsWorker.start(config, ctx()));
    expect(error.code).toBe('MOCK_INVALID_HANDLER');
  });

  it('checks that the driver drives the project platform', async () => {
    const error = await toetsError(
      ToetsWorker.start(configOf('tvOS', { driver: './fake-web-driver.ts' }), ctx()),
    );
    expect(error.code).toBe('INVALID_DRIVER');
    expect(error.message).toContain('drives web, but the project is tvos');
  });

  it('tears down what it started when a later step fails', async () => {
    const config = configOf('web', {
      driver: './fake-web-driver.ts',
      toets: {
        mock: { createServer: async () => (registry.mock = new FakeMockServer()) },
        sdk: { createHost: () => Promise.reject(new Error('port in use')) },
      },
    });
    await expect(ToetsWorker.start(config, ctx())).rejects.toThrow('port in use');
    expect(registry.driver?.stopped).toBe(true);
    expect(registry.mock?.closed).toBe(true);
  });
});

describe('failureDumpBudget', () => {
  it('bounds the dump of a timed-out test by its timeout, and only that one', () => {
    expect(failureDumpBudget({ status: 'failed', timeout: 30_000 })).toBe(Infinity);
    expect(failureDumpBudget({ status: 'timedOut', timeout: 0 })).toBe(10_000);
    expect(failureDumpBudget({ status: 'timedOut', timeout: 60_000 })).toBe(10_000);
    expect(failureDumpBudget({ status: 'timedOut', timeout: 8_000 })).toBe(2_000);
  });
});

describe('workerStopBudget', () => {
  it('fits worker teardown into the project timeout, 20 s at most', () => {
    expect(workerStopBudget(0)).toBe(20_000);
    expect(workerStopBudget(30_000)).toBe(20_000);
    expect(workerStopBudget(15_000)).toBe(10_000);
    expect(workerStopBudget(3_000)).toBe(1_000);
  });
});

describe('acquireWorker', () => {
  it('extends the test timeout during cold start and restores elapsed + originalTimeout', async () => {
    vi.useFakeTimers();
    try {
      const timeouts: number[] = [];
      const worker = {} as ToetsWorker;
      const handle = {
        ready: false,
        get: async () => {
          await new Promise((r) => setTimeout(r, 45_000));
          handle.ready = true;
          return worker;
        },
      };
      const pending = acquireWorker(handle, {
        timeout: 90_000,
        setTimeout: (ms) => timeouts.push(ms),
      });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await pending).toBe(worker);
      expect(timeouts).toEqual([20 * 60_000, 45_000 + 90_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not touch the timeout once the worker is ready', async () => {
    const setTimeoutSpy = vi.fn();
    const worker = {} as ToetsWorker;
    const result = await acquireWorker(
      { ready: true, get: async () => worker },
      { timeout: 90_000, setTimeout: setTimeoutSpy },
    );
    expect(result).toBe(worker);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });
});
