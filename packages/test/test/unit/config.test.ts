import { defineKeyboard, Key } from '@toets/core';
import { http, HttpResponse } from '@toets/mock';
import { describe, expect, it } from 'vitest';
import { defineConfig, platforms, type ToetsProjectConfig } from '../../src/config.js';
import { requiredCapabilities, requires, requiresSkipReason } from '../../src/requires.js';
import { serialGroupOf } from '../../src/serial.js';

const toetsOf = (project: { use?: unknown } | undefined) =>
  (project?.use as { toets: ToetsProjectConfig }).toets;

describe('platforms', () => {
  it('builds a project named after the platform with the default driver', () => {
    const project = platforms.androidTV({ retries: 1, use: { trace: 'on' } });
    expect(project.name).toBe('android-tv');
    expect(project.retries).toBe(1);
    expect(project.use).toMatchObject({ trace: 'on' });
    expect(toetsOf(project)).toEqual({
      platform: 'android-tv',
      driver: '@toets/driver-android-tv',
      driverOptions: {},
      app: {},
      device: {},
      devices: undefined,
      options: {},
    });
  });

  it('keeps project overrides', () => {
    const project = platforms.tvOS({
      name: 'apple-tv-4k',
      driver: './my-driver.js',
      model: 'Apple TV 4K',
      osVersion: '18',
      devices: { mode: 'external', addresses: ['UDID-1'] },
    });
    expect(project.name).toBe('apple-tv-4k');
    expect(toetsOf(project)).toMatchObject({
      platform: 'tvos',
      driver: './my-driver.js',
      device: { model: 'Apple TV 4K', osVersion: '18' },
      devices: { mode: 'external', addresses: ['UDID-1'] },
    });
  });

  it('passes every key that is neither Playwright nor toets to the driver', () => {
    const project = platforms.androidTV({
      name: 'fire-tv',
      retries: 2,
      timeout: 60_000,
      model: 'tv_1080p',
      remote: 'fire-tv',
      logcat: 'all',
      managed: { emulatorArgs: ['-gpu', 'host'] },
      app: { activity: '.Main' },
      toets: { sdk: true },
    });
    expect(project).toMatchObject({ name: 'fire-tv', retries: 2, timeout: 60_000 });
    expect(project).not.toHaveProperty('remote');
    expect(toetsOf(project)).toMatchObject({
      driverOptions: {
        remote: 'fire-tv',
        logcat: 'all',
        managed: { emulatorArgs: ['-gpu', 'host'] },
      },
      device: { model: 'tv_1080p' },
      app: { activity: '.Main' },
      options: { sdk: true },
    });
    expect(Object.keys(toetsOf(project).driverOptions)).toEqual(['remote', 'logcat', 'managed']);
  });

  it('types a custom driver through its options type', () => {
    interface MyOptions {
      readonly speed: number;
    }
    const project = platforms.web<MyOptions>({ driver: './my-driver.js', speed: 2 });
    expect(toetsOf(project).driverOptions).toEqual({ speed: 2 });
    // @ts-expect-error unknown driver option
    platforms.web({ notAnOption: true });
  });
});

describe('defineConfig', () => {
  it('merges per-platform app entries and shared options into projects', () => {
    const config = defineConfig({
      app: { web: { url: 'http://localhost:3000' }, tvOS: { bundleId: 'com.example.tv' } },
      toets: {
        sdk: true,
        keyOverrides: { FAST_FORWARD: { as: Key.RIGHT, holdMs: 800 } },
        timeouts: { actionMs: 3000 },
      },
      projects: [
        platforms.web({ app: { url: 'http://localhost:4000' } }),
        platforms.tvOS({ toets: { timeouts: { sdkConnectMs: 30_000 }, sdk: false } }),
        { name: 'plain' },
      ],
    });
    const [web, tvos, plain] = config.projects ?? [];
    expect(toetsOf(web).app).toEqual({ url: 'http://localhost:4000' });
    expect(toetsOf(web).options.sdk).toBe(true);
    expect(toetsOf(tvos).app).toEqual({ bundleId: 'com.example.tv' });
    expect(toetsOf(tvos).options).toMatchObject({
      sdk: false,
      keyOverrides: { FAST_FORWARD: { as: Key.RIGHT, holdMs: 800 } },
      timeouts: { actionMs: 3000, sdkConnectMs: 30_000 },
    });
    expect(plain).toEqual({ name: 'plain' });
  });

  it('runs the toets device session before the global setup of the config', () => {
    const session = expect.stringMatching(/[\\/]session\.(ts|js)$/);
    expect(defineConfig({}).globalSetup).toEqual([session]);
    expect(defineConfig({ globalSetup: './setup.ts' }).globalSetup).toEqual([
      session,
      './setup.ts',
    ]);
    expect(defineConfig({ globalSetup: ['./a.ts', './b.ts'] }).globalSetup).toEqual([
      session,
      './a.ts',
      './b.ts',
    ]);
  });

  it('accepts a reuse policy for managed devices', () => {
    const [tvos] = defineConfig({
      projects: [platforms.tvOS({ devices: { mode: 'managed', reuse: 'always' } })],
    }).projects!;
    expect(toetsOf(tvos).devices).toEqual({ mode: 'managed', reuse: 'always' });
  });

  it('merges mock settings key by key into projects', () => {
    const handlers = [http.get('https://api.example.com/config', () => HttpResponse.json({}))];
    const [web, tvos] = defineConfig({
      toets: { mock: { handlers, onUnhandledRequest: 'reject' } },
      projects: [platforms.web({ toets: { mock: { port: 4100 } } }), platforms.tvOS()],
    }).projects!;
    expect(toetsOf(web).options.mock).toEqual({
      handlers,
      onUnhandledRequest: 'reject',
      port: 4100,
    });
    expect(toetsOf(tvos).options.mock).toEqual({ handlers, onUnhandledRequest: 'reject' });
  });

  it("takes Playwright's screenshot option on device projects, not on web", () => {
    const config = defineConfig({
      use: { screenshot: 'only-on-failure' },
      projects: [
        platforms.web(),
        platforms.androidTV(),
        platforms.tvOS({ use: { screenshot: { mode: 'on', fullPage: true } } }),
      ],
    });
    const [web, android, tvos] = config.projects ?? [];
    expect(web?.use?.screenshot).toBeUndefined();
    expect(toetsOf(web).screenshot).toBeUndefined();
    // Off in the object form: a plain `'off'` from a file's `test.use` still turns it off.
    expect(android?.use?.screenshot).toEqual({ mode: 'off' });
    expect(toetsOf(android).screenshot).toBe('only-on-failure');
    expect(tvos?.use?.screenshot).toEqual({ mode: 'off' });
    expect(toetsOf(tvos).screenshot).toEqual({ mode: 'on', fullPage: true });
    // Unset: nothing to take, Playwright's stays off on devices.
    const unset = defineConfig({ projects: [platforms.tvOS()] }).projects?.[0];
    expect(unset?.use?.screenshot).toEqual({ mode: 'off' });
    expect(toetsOf(unset)).not.toHaveProperty('screenshot');
  });

  it('defaults toets projects to host-independent snapshot paths', () => {
    const template =
      '{snapshotDir}/{testFileDir}/{testFileName}-snapshots/{arg}{-projectName}{ext}';
    const [web, plain] = defineConfig({ projects: [platforms.web(), { name: 'plain' }] }).projects!;
    expect(web?.snapshotPathTemplate).toBe(template);
    expect(web?.snapshotPathTemplate).not.toContain('snapshotSuffix');
    expect(plain?.snapshotPathTemplate).toBeUndefined();
  });

  it('keeps a configured snapshot path template, the project one first', () => {
    const [web, tvos] = defineConfig({
      snapshotPathTemplate: '{testDir}/__snapshots__/{arg}{ext}',
      projects: [platforms.web(), platforms.tvOS({ snapshotPathTemplate: '{arg}-tv{ext}' })],
    }).projects!;
    expect(web?.snapshotPathTemplate).toBe('{testDir}/__snapshots__/{arg}{ext}');
    expect(tvos?.snapshotPathTemplate).toBe('{arg}-tv{ext}');
  });

  it('appends the parity reporter after the configured reporters', () => {
    const config = defineConfig({ reporter: [['html', { open: 'never' }]] });
    const reporters = config.reporter as [string, unknown][];
    expect(reporters[0]).toEqual(['html', { open: 'never' }]);
    expect(reporters[1]?.[0]).toMatch(/reporter\.(ts|js)$/);
    expect(reporters[1]?.[1]).toEqual({});
  });

  it('adds console and HTML reporters when none is configured', () => {
    const reporters = defineConfig({ parityReport: { summary: false } }).reporter as [
      string,
      unknown,
    ][];
    expect(reporters).toHaveLength(3);
    expect(['list', 'dot']).toContain(reporters[0]?.[0]);
    expect(reporters[1]).toEqual(['html', { open: 'never' }]);
    expect(reporters[2]?.[1]).toEqual({ summary: false });
  });

  it('leaves reporters alone when the parity report is off', () => {
    expect(defineConfig({ parityReport: false }).reporter).toBeUndefined();
    expect(defineConfig({ parityReport: false, reporter: 'dot' }).reporter).toBe('dot');
  });
});

describe('keyboards', () => {
  const search = defineKeyboard({ name: 'search', root: { testId: 'osk' } });
  const pin = defineKeyboard({ name: 'pin', root: { testId: 'pin_pad' } });

  it('sets the keyboards fixture option at the top level and per project', () => {
    const config = defineConfig({
      keyboards: [search],
      projects: [platforms.web(), platforms.tvOS({ keyboards: [pin] })],
    });
    expect(config.use).toMatchObject({ keyboards: [search] });
    expect(config.projects?.[0]?.use).not.toHaveProperty('keyboards');
    expect(config.projects?.[1]?.use).toMatchObject({ keyboards: [pin] });
    expect(toetsOf(config.projects?.[1]).driverOptions).toEqual({});
  });
});

describe('requires', () => {
  it('is an annotation the fixture reads back', () => {
    const details = requires('key.color', 'media.state');
    expect(details).toEqual({
      annotation: { type: 'requires', description: 'key.color, media.state' },
    });
    expect(
      requiredCapabilities([
        { type: 'requires', description: 'key.color, media.state' },
        { type: 'requires', description: 'media.state' },
        { type: 'skip' },
      ]),
    ).toEqual(['key.color', 'media.state']);
  });

  it('names the toets option a skipped capability needs', () => {
    const on = { sdk: true, mock: true };
    const off = { sdk: false, mock: false };
    expect(requiresSkipReason(['key.color'], 'tvos', off)).toBe(
      'requires key.color: not available on tvos',
    );
    expect(requiresSkipReason(['media.state'], 'web', off)).toBe(
      'requires media.state: not available on web (toets.sdk off)',
    );
    expect(requiresSkipReason(['app.state', 'network.mock'], 'web', off)).toBe(
      'requires app.state, network.mock: not available on web (toets.sdk, toets.mock off)',
    );
    expect(requiresSkipReason(['media.state'], 'web', on)).toBe(
      'requires media.state: not available on web',
    );
  });
});

describe('serialGroupOf', () => {
  it('identifies the serial describe by its location', () => {
    const location = { file: '/a.spec.ts', line: 3, column: 6 };
    expect(serialGroupOf({ file: '/a.spec.ts', annotations: [{ type: 'serial', location }] })).toBe(
      '/a.spec.ts:3:6',
    );
    expect(serialGroupOf({ file: '/a.spec.ts', annotations: [{ type: 'serial' }] })).toBe(
      '/a.spec.ts:file',
    );
    expect(serialGroupOf({ file: '/a.spec.ts', annotations: [] })).toBeNull();
  });
});
