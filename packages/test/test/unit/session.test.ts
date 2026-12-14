import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FullConfig } from '@playwright/test';
import { DevicePool } from '@toets/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { platforms } from '../../src/config.js';
import toetsSession from '../../src/session.js';

const configWith = (...projects: ReturnType<typeof platforms.web>[]) =>
  ({ projects: projects.map((p) => ({ use: p.use })) }) as unknown as FullConfig;

describe('the toets device session (global setup)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is not opened for web-only configs', async () => {
    vi.stubEnv('TOETS_SESSION', undefined);
    expect(await toetsSession(configWith(platforms.web()))).toBeUndefined();
    expect(process.env.TOETS_SESSION).toBeUndefined();
  });

  it('is not opened when no project leases managed devices', async () => {
    vi.stubEnv('TOETS_SESSION', undefined);
    const external = platforms.tvOS({ devices: { mode: 'external', addresses: ['UDID'] } });
    const cdp = platforms.web({ devices: { mode: 'external', addresses: ['ws://tv:9222'] } });
    expect(await toetsSession(configWith(external, cdp))).toBeUndefined();
    expect(process.env.TOETS_SESSION).toBeUndefined();
  });

  it('is opened for a web project that selects managed devices', async () => {
    vi.stubEnv('TOETS_STATE_DIR', mkdtempSync(join(tmpdir(), 'toets-session-')));
    vi.stubEnv('TOETS_SESSION', undefined);
    const teardown = await toetsSession(configWith(platforms.web({ devices: 'managed' })));
    expect(process.env.TOETS_SESSION).toBeTruthy();
    await teardown!();
  });

  it('publishes its id to workers and stops its devices when it ends', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'toets-session-'));
    vi.stubEnv('TOETS_STATE_DIR', stateDir);
    vi.stubEnv('TOETS_SESSION', undefined);
    const teardown = await toetsSession(configWith(platforms.web(), platforms.tvOS()));
    const id = process.env.TOETS_SESSION;
    expect(id).toBeTruthy();

    // A worker keeps a simulator warm for the session; `true` stands in for `simctl shutdown`.
    const pool = new DevicePool({ platform: 'tvos', reuse: 'session', stateDir });
    expect(pool.session).toBe(id);
    await pool.lock('tvos:UDID');
    await pool.register({
      key: 'tvos:UDID',
      address: 'UDID',
      profile: 'p',
      stop: { command: 'true', args: [] },
      meta: {},
    });
    await pool.markReady('tvos:UDID');
    expect(await pool.release('tvos:UDID')).toBe('keep');

    await teardown!();
    expect(process.env.TOETS_SESSION).toBeUndefined();
    expect(await pool.list()).toEqual([]);
  });
});
