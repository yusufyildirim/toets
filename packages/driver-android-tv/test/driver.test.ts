import {
  Key,
  type ToetsError,
  type DriverCreateContext,
  type ElementRef,
  type ElementSnapshot,
} from '@toets/core';
import { encodeLaunchPayloadParam } from '@toets/protocol';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppiumServer } from '../src/appium.js';
import {
  createAndroidTvDriver,
  DEFAULT_UIA2_SETTINGS,
  payloadPorts,
  type AndroidTvDriver,
  type AppiumSession,
} from '../src/driver.js';
import type { AndroidTvDriverOptions } from '../src/options.js';
import { bootedDevice, FakeRunner } from './fake-runner.js';

const homeXml = readFileSync(join(import.meta.dirname, 'fixtures', 'home.xml'), 'utf8');

class FakeSession implements AppiumSession {
  readonly executed: [string, unknown[]][] = [];
  settings: Record<string, unknown> = {};
  deleted = 0;
  source = homeXml;

  async getPageSource() {
    return this.source;
  }
  async takeScreenshot() {
    const png = new PNG({ width: 1920, height: 1080 });
    for (let i = 0; i < png.data.length; i += 4) {
      const x = (i / 4) % 1920;
      png.data[i] = x < 824 ? 255 : 0; // red left of card_0's right edge
      png.data[i + 3] = 255;
    }
    return PNG.sync.write(png).toString('base64');
  }
  async execute(script: string, ...args: unknown[]) {
    this.executed.push([script, args]);
    return null;
  }
  async updateSettings(settings: Record<string, unknown>) {
    this.settings = { ...this.settings, ...settings };
  }
  async deleteSession() {
    this.deleted++;
  }
  async findElement(using: string, value: string) {
    this.executed.push(['findElement', [using, value]]);
    return { 'element-6066-11e4-a52e-4f735466cecf': 'el-1' };
  }
  async elementClear(id: string) {
    this.executed.push(['elementClear', [id]]);
  }
  async elementSendKeys(id: string, text: string) {
    this.executed.push(['elementSendKeys', [id, text]]);
  }
}

function setup(
  options: AndroidTvDriverOptions = {},
  app: Record<string, unknown> = {},
  extra: { configDir?: string; meta?: Record<string, unknown>; stateDir?: string } = {},
) {
  const sdkRoot = mkdtempSync(join(tmpdir(), 'toets-sdk-'));
  mkdirSync(join(sdkRoot, 'platform-tools'));
  const artifactsDir = mkdtempSync(join(tmpdir(), 'toets-art-'));
  const runner = bootedDevice(new FakeRunner())
    .on('pm path', 'package:/data/app/base.apk\n')
    .on('pm list packages -U', 'package:tv.toets.fixture uid:10096\n')
    .on('LEANBACK_LAUNCHER', 'priority=0\ntv.toets.fixture/.MainActivity\n')
    .on('am start', 'Status: ok\nComplete\n')
    .on('pm clear', 'Success\n')
    .on('app_process', 'repeats=12\n')
    .on(' install ', 'Success\n');
  const session = new FakeSession();
  const servers: { stopped: number; env: NodeJS.ProcessEnv | undefined }[] = [];
  const caps: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const ctx: DriverCreateContext = {
    app: { package: 'tv.toets.fixture', ...app },
    device: {
      id: 'd',
      platform: 'android-tv',
      address: 'emulator-5554',
      meta: extra.meta ?? {},
      release: async () => {},
    },
    ...(extra.configDir === undefined ? {} : { configDir: extra.configDir }),
    workerIndex: 0,
    artifactsDir,
    log: (m) => logs.push(m),
  };
  const stateDir = extra.stateDir ?? mkdtempSync(join(tmpdir(), 'toets-state-'));
  const driver = createAndroidTvDriver({ sdkRoot, ...options }, ctx, {
    runner,
    stateDir,
    env: { ANDROID_ADB_SERVER_PORT: '5038' },
    startServer: async (opts) => {
      const s = { stopped: 0, env: opts.env };
      servers.push(s);
      const server: AppiumServer = {
        hostname: '127.0.0.1',
        port: 4723,
        stop: async () => {
          s.stopped++;
        },
      };
      return server;
    },
    createSession: async (_server, capabilities) => {
      caps.push(capabilities);
      return session;
    },
  });
  return { driver, runner, session, servers, caps, logs, sdkRoot, stateDir };
}

const adbShell = (runner: FakeRunner) =>
  runner.calls.filter((c) => c.args[2] === 'shell').map((c) => c.args.slice(3).join(' '));

describe('AndroidTvDriver', () => {
  let t: ReturnType<typeof setup>;
  let driver: AndroidTvDriver;

  beforeEach(async () => {
    t = setup();
    driver = t.driver;
    await driver.start();
  });

  it('declares honest capabilities', () => {
    expect([...driver.capabilities].sort()).toEqual(
      [
        'deeplink.launch',
        'deeplink.open',
        'key.back',
        'key.channel',
        'key.color',
        'key.home',
        'key.info',
        'key.longpress',
        'key.media.discrete',
        'key.media.toggle',
        'key.media.seek',
        'key.media.track',
        'key.menu',
        'key.numeric',
        'logs',
        'platform.events',
        'screenshot.element',
        'text.input',
        'video',
      ].sort(),
    );
    expect(driver.platform).toBe('android-tv');
  });

  it('starts a UiAutomator2 session that never launches the app itself', () => {
    expect(t.caps[0]).toMatchObject({
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:udid': 'emulator-5554',
      'appium:noReset': true,
      'appium:autoLaunch': false,
      'appium:adbPort': 5038,
    });
    expect(typeof t.caps[0]?.['appium:systemPort']).toBe('number');
    expect(t.session.settings).toEqual(DEFAULT_UIA2_SETTINGS);
    expect(t.servers[0]?.env?.ANDROID_HOME).toBe(t.sdkRoot);
    // logcat streams in the background
    expect(t.runner.lines('spawn')[0]).toContain('logcat -v epoch -v uid');
  });

  it('enters text into the focused field through UiAutomator2', async () => {
    const field = { testId: 'search' } as ElementSnapshot;
    await driver.text.replace(field, 'ma ü');
    await driver.text.replace(field, '');
    await driver.text.insert('x', null);
    await driver.text.deleteBackward(2, null);
    await driver.text.submit(null);
    await driver.text.close();
    expect(t.session.executed).toEqual([
      ['findElement', ['-android uiautomator', 'new UiSelector().focused(true)']],
      ['elementClear', ['el-1']],
      ['elementSendKeys', ['el-1', 'ma ü']],
      ['findElement', ['-android uiautomator', 'new UiSelector().focused(true)']],
      ['elementClear', ['el-1']],
      ['mobile: type', [{ text: 'x' }]],
      ['mobile: pressKey', [{ keycode: 67 }]],
      ['mobile: pressKey', [{ keycode: 67 }]],
      ['mobile: performEditorAction', [{ action: 'done' }]],
      ['mobile: hideKeyboard', []],
    ]);
  });

  it('launches with the payload as the __toets string extra after reversing its ports', async () => {
    await driver.launch({
      payload: {
        v: 1,
        sdkUrl: 'ws://localhost:9323',
        token: 't',
        mockUrl: 'http://127.0.0.1:8080',
      },
      clearData: true,
    });
    const lines = t.runner.lines('run');
    const from = lines.findIndex((l) => l.includes('am force-stop'));
    expect(lines.slice(from)).toEqual([
      'adb -s emulator-5554 shell am force-stop tv.toets.fixture',
      'adb -s emulator-5554 shell pm clear tv.toets.fixture',
      'adb -s emulator-5554 reverse tcp:9323 tcp:9323',
      'adb -s emulator-5554 reverse tcp:8080 tcp:8080',
      `adb -s emulator-5554 shell am start -W -n tv.toets.fixture/.MainActivity -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER --es __toets ${encodeLaunchPayloadParam({ v: 1, sdkUrl: 'ws://localhost:9323', token: 't', mockUrl: 'http://127.0.0.1:8080' })}`,
    ]);

    // Ports are reversed once per driver and removed on stop.
    await driver.launch({ payload: { v: 1, mockUrl: 'http://localhost:8080' } });
    expect(t.runner.lines().filter((l) => l.includes('reverse tcp:8080'))).toHaveLength(1);
    await driver.stop();
    expect(t.runner.lines()).toContain('adb -s emulator-5554 reverse --remove tcp:8080');
    expect(t.runner.lines()).toContain('adb -s emulator-5554 reverse --remove tcp:9323');
  });

  it('reverses extra host ports such as Metro before the first launch', async () => {
    // React Native does not recognize Android TV emulator images as emulators: debug builds
    // load their bundle from localhost:8081, which reaches Metro only through adb reverse.
    const m = setup({ reversePorts: [8081] });
    await m.driver.start();
    await m.driver.launch({ payload: { v: 1, sdkUrl: 'ws://localhost:9323', token: 't' } });
    await m.driver.launch({ payload: { v: 1, sdkUrl: 'ws://localhost:9323', token: 't' } });
    const reversed = m.runner.lines('run').filter((l) => / reverse tcp:/.test(l));
    expect(reversed).toEqual([
      'adb -s emulator-5554 reverse tcp:8081 tcp:8081',
      'adb -s emulator-5554 reverse tcp:9323 tcp:9323',
    ]);
    await m.driver.stop();
    expect(m.runner.lines()).toContain('adb -s emulator-5554 reverse --remove tcp:8081');
  });

  it('emits network and lifecycle events', async () => {
    t.runner.on(
      'am start',
      'Warning: Activity not started, its current task has been brought to the front\nStatus: ok\nComplete\n',
    );
    const from = adbShell(t.runner).length;
    await driver.emit('network-lost');
    await driver.emit('network-restored');
    await driver.emit('suspend');
    await driver.emit('resume');
    expect(adbShell(t.runner).slice(from)).toEqual([
      'svc wifi disable',
      'svc data disable',
      'svc wifi enable',
      'svc data enable',
      'input keyevent 3',
      'am start -W -n tv.toets.fixture/.MainActivity -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER',
    ]);
  });

  it('uses a configured activity', async () => {
    const custom = setup({}, { activity: '.Other' });
    await custom.driver.start();
    await custom.driver.launch({ payload: { v: 1 } });
    expect(adbShell(custom.runner).find((l) => l.startsWith('am start'))).toBe(
      `am start -W -n tv.toets.fixture/.Other -a android.intent.action.MAIN --es __toets ${encodeLaunchPayloadParam({ v: 1 })}`,
    );
  });

  it('terminates with force-stop and resets with pm clear', async () => {
    await driver.terminate();
    await driver.reset();
    expect(adbShell(t.runner).slice(-2)).toEqual([
      'am force-stop tv.toets.fixture',
      'pm clear tv.toets.fixture',
    ]);
  });

  it('answers query, focused and tree from one page source each', async () => {
    let fetches = 0;
    t.session.getPageSource = async () => {
      fetches++;
      return homeXml;
    };
    expect((await driver.focused())?.testId).toBe('card_0');
    expect((await driver.query([{ kind: 'testId', value: 'card_3' }]))[0]?.text).toBe('Item 3');
    expect((await driver.tree()).viewport).toEqual({ width: 1920, height: 1080, pixelRatio: 1 });
    expect(fetches).toBe(3);
  });

  it('presses keys through UiAutomator2, D-pad keys from the D-pad source, and holds them through the key-hold helper', async () => {
    await driver.press(Key.SELECT);
    await driver.press(Key.RED);
    expect(t.session.executed).toEqual([
      ['mobile: pressKey', [{ keycode: 23, source: 0x201 }]],
      ['mobile: pressKey', [{ keycode: 183 }]],
    ]);

    await driver.press(Key.RIGHT, { holdMs: 1500 });
    await driver.press(Key.RIGHT, { holdMs: 800 });
    const lines = t.runner.lines('run');
    expect(lines.filter((l) => l.includes('push')).length).toBe(1);
    expect(lines.filter((l) => l.includes('app_process'))).toEqual([
      'adb -s emulator-5554 shell CLASSPATH=/data/local/tmp/toets-key-hold.jar app_process / tv.toets.helper.KeyHold 22 1500 513',
      'adb -s emulator-5554 shell CLASSPATH=/data/local/tmp/toets-key-hold.jar app_process / tv.toets.helper.KeyHold 22 800 513',
    ]);
  });

  it('refuses keys the configured remote does not have', async () => {
    const fire = setup({ remote: 'fire-tv' });
    await fire.driver.start();
    expect(fire.driver.capabilities.has('key.color')).toBe(false);
    const err = await fire.driver.press(Key.RED).catch((e: unknown) => e);
    expect((err as ToetsError).code).toBe('ANDROID_KEY_UNSUPPORTED');
    await fire.driver.press(Key.PLAY_PAUSE);
    expect(fire.session.executed).toEqual([['mobile: pressKey', [{ keycode: 85 }]]]);
  });

  it('takes viewport screenshots and crops element screenshots to bounds', async () => {
    const full = PNG.sync.read(Buffer.from(await driver.screenshot()));
    expect([full.width, full.height]).toEqual([1920, 1080]);

    const [card] = await driver.query([{ kind: 'testId', value: 'card_0' }]);
    const el = PNG.sync.read(Buffer.from(await driver.screenshot({ element: card!.ref })));
    expect([el.width, el.height]).toEqual([400, 224]);
    expect(el.data[0]).toBe(255);

    const err = await driver
      .screenshot({ element: 'r.0.7|x|y' as ElementRef })
      .catch((e: unknown) => e);
    expect((err as ToetsError).code).toBe('ANDROID_ELEMENT_DETACHED');
    const [hidden] = await driver.query([{ kind: 'testId', value: 'card_9' }]);
    await expect(driver.screenshot({ element: hidden!.ref })).rejects.toThrow(/no visible area/);
  });

  it('drains app logs from logcat', async () => {
    const logcat = t.runner.processes[0]!;
    logcat.emit('  1795371169.124 10096  1382  1382 I ToetsFixture: hello');
    logcat.emit('  1795371169.125 1000  363  363 E system: unrelated');
    const logs = await driver.drainLogs();
    expect(logs).toEqual([
      { level: 'info', message: 'ToetsFixture: hello', timestamp: 1795371169124, source: 'app' },
    ]);
    expect(await driver.drainLogs()).toEqual([]);
  });

  it('records the screen with the `recording` options', async () => {
    const custom = setup({ recording: { bitRate: 8_000_000 } });
    await custom.driver.start();
    await custom.driver.startRecording();
    const spawned = custom.runner.lines('spawn').filter((l) => l.includes('screenrecord'));
    expect(spawned).toEqual([
      expect.stringMatching(/ shell screenrecord --bit-rate 8000000 --time-limit 180 /),
    ]);
    const recorder = custom.runner.processes.find((p) => p.call.args.includes('screenrecord'));
    custom.runner.on('pkill', () => {
      recorder?.exit(0);
      return '';
    });
    await custom.driver.stop();
  });

  it('returns the WebdriverIO session as the escape hatch', () => {
    expect(driver.escapeHatch()).toBe(t.session);
  });

  it('stops everything once and is safe to call twice', async () => {
    await driver.stop();
    await driver.stop();
    expect(t.session.deleted).toBe(1);
    expect(t.servers[0]?.stopped).toBe(1);
    expect(t.runner.processes[0]?.signals).toEqual(['SIGTERM']);
    await expect(driver.press(Key.UP)).rejects.toMatchObject({ code: 'ANDROID_NOT_STARTED' });
  });
});

describe('AndroidTvDriver on a warm device', () => {
  const dumpsys = (codePath: string) =>
    `Packages:\n  Package [tv.toets.fixture] (abc):\n    codePath=${codePath}\n    lastUpdateTime=2026-12-03 10:00:00\n`;

  it('skips the install when the same build is still installed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'toets-apk-'));
    const apk = join(dir, 'app.apk');
    writeFileSync(apk, 'build 1');
    let codePath = '/data/app/~~one==/tv.toets.fixture-1';
    const installs = (r: FakeRunner) =>
      r.lines('run').filter((l) => l.includes(' install ')).length;

    const first = setup({}, { apk });
    first.runner.on('dumpsys package', () => dumpsys(codePath));
    await first.driver.start();
    await first.driver.stop();
    expect(installs(first.runner)).toBe(1);

    const second = setup({}, { apk }, { stateDir: first.stateDir });
    second.runner.on('dumpsys package', () => dumpsys(codePath));
    await second.driver.start();
    expect(installs(second.runner)).toBe(0);
    expect(second.logs.some((l) => l.includes('skipping the install'))).toBe(true);

    // Someone else installed another build in between: reinstall.
    codePath = '/data/app/~~two==/tv.toets.fixture-2';
    const third = setup({}, { apk }, { stateDir: first.stateDir });
    third.runner.on('dumpsys package', () => dumpsys(codePath));
    await third.driver.start();
    expect(installs(third.runner)).toBe(1);
  });

  it('undoes what a stopped worker left on the device', async () => {
    const first = setup({ reversePorts: [8081] });
    await first.driver.start();
    await first.driver.launch({ payload: { v: 1, token: 't', sdkUrl: 'ws://localhost:9400' } });
    await first.driver.emit('network-lost');
    await first.driver.startRecording();
    // The worker dies here: no stop(), nothing undone.

    const next = setup({}, {}, { stateDir: first.stateDir });
    await next.driver.start();
    const lines = next.runner.lines('run');
    for (const expected of [
      'adb -s emulator-5554 shell svc wifi enable',
      'adb -s emulator-5554 shell svc data enable',
      'adb -s emulator-5554 shell pkill -KILL -x screenrecord',
      'adb -s emulator-5554 reverse --remove tcp:8081',
      'adb -s emulator-5554 reverse --remove tcp:9400',
    ]) {
      expect(lines).toContain(expected);
    }

    // Undone once: a later driver has nothing to undo.
    const later = setup({}, {}, { stateDir: first.stateDir });
    await later.driver.start();
    expect(later.runner.lines('run').some((l) => l.includes('svc wifi'))).toBe(false);
  });

  it('leaves nothing to undo after a clean stop', async () => {
    const first = setup({ reversePorts: [8081] });
    await first.driver.start();
    await first.driver.launch({ payload: { v: 1, token: 't' } });
    await first.driver.emit('network-lost');
    await first.driver.emit('network-restored');
    await first.driver.stop();
    const next = setup({}, {}, { stateDir: first.stateDir });
    await next.driver.start();
    expect(next.runner.lines('run').some((l) => /svc|reverse|pkill/.test(l))).toBe(false);
  });

  it('keeps port reverses it could not remove for the next driver', async () => {
    const first = setup({ reversePorts: [8081, 8082] });
    await first.driver.start();
    await first.driver.launch({ payload: { v: 1, token: 't' } });
    first.runner.on('reverse --remove tcp:8082', { exitCode: 1, stderr: 'error: device offline' });
    first.runner.on('reverse --remove tcp:8081', {
      exitCode: 1,
      stderr: "error: listener 'tcp:8081' not found",
    });
    await first.driver.stop();

    const next = setup({}, {}, { stateDir: first.stateDir });
    await next.driver.start();
    expect(next.runner.lines('run').filter((l) => l.includes('reverse --remove'))).toEqual([
      'adb -s emulator-5554 reverse --remove tcp:8082',
    ]);
    const later = setup({}, {}, { stateDir: first.stateDir });
    await later.driver.start();
    expect(later.runner.lines('run').some((l) => l.includes('reverse'))).toBe(false);
  });
});

describe('AndroidTvDriver start failures', () => {
  it('installs the configured APK before checking the package', async () => {
    const t = setup({}, { apk: '/tmp/app.apk' });
    await t.driver.start();
    const lines = t.runner.lines('run');
    expect(lines.findIndex((l) => l.includes('install -r -t -g /tmp/app.apk'))).toBeLessThan(
      lines.findIndex((l) => l.includes('pm path')),
    );
  });

  it('resolves a relative APK path against the config directory', async () => {
    const t = setup({}, { apk: './build/app.apk' }, { configDir: '/work/tv' });
    await t.driver.start();
    expect(
      t.runner.lines('run').some((l) => l.includes('install -r -t -g /work/tv/build/app.apk')),
    ).toBe(true);
  });

  it('drives the device with the lease environment', async () => {
    const t = setup({}, {}, { meta: { environment: { ANDROID_ADB_SERVER_PORT: '6100' } } });
    await t.driver.start();
    expect(t.servers[0]?.env?.ANDROID_ADB_SERVER_PORT).toBe('6100');
    expect(t.caps[0]?.['appium:adbPort']).toBe(6100);
  });

  it('explains a missing app', async () => {
    const t = setup();
    t.runner.on('pm path', { exitCode: 1 });
    await expect(t.driver.start()).rejects.toMatchObject({ code: 'ANDROID_APP_NOT_INSTALLED' });
    // Appium started alongside the device checks and is stopped again.
    expect(t.servers.map((s) => s.stopped)).toEqual([1]);
  });

  it('wraps session errors and cleans up the server', async () => {
    const t = setup();
    const failing = createAndroidTvDriver(
      { sdkRoot: t.sdkRoot },
      {
        app: { package: 'tv.toets.fixture' },
        workerIndex: 0,
        artifactsDir: tmpdir(),
        log: () => {},
      },
      {
        runner: t.runner,
        env: { ANDROID_SERIAL: 'emulator-5556' },
        startServer: async () => ({ hostname: 'h', port: 1, stop: async () => {} }),
        createSession: async () => {
          throw new Error('no uia2');
        },
      },
    );
    expect(failing.serial).toBe('emulator-5556');
    await expect(failing.start()).rejects.toMatchObject({ code: 'ANDROID_SESSION_FAILED' });
  });

  it('stops a start that hangs opening the session, and closes the session if it opens late', async () => {
    const t = setup();
    let open!: (s: FakeSession) => void;
    const late = new FakeSession();
    let deleted = false;
    late.deleteSession = async () => {
      deleted = true;
    };
    const hanging = createAndroidTvDriver(
      { sdkRoot: t.sdkRoot },
      {
        app: { package: 'tv.toets.fixture' },
        device: {
          id: 'd',
          platform: 'android-tv',
          address: 'emulator-5554',
          meta: {},
          release: async () => {},
        },
        workerIndex: 0,
        artifactsDir: tmpdir(),
        log: () => {},
      },
      {
        runner: t.runner,
        stateDir: t.stateDir,
        env: {},
        startServer: async () => ({ hostname: 'h', port: 1, stop: async () => void stops++ }),
        createSession: () => new Promise((r) => (open = r)),
      },
    );
    let stops = 0;
    const starting = hanging.start().catch((e: unknown) => e);
    await vi.waitFor(() => expect(open).toBeDefined());
    const started = Date.now();
    await hanging.stop();
    expect(await starting).toMatchObject({ code: 'RUN_STOPPED' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(stops).toBe(1);
    open(late);
    await vi.waitFor(() => expect(deleted).toBe(true));
  });

  it('stops Appium when the device side hangs after Appium came up', async () => {
    const t = setup();
    // The app check never answers (a wedged device), Appium is up.
    t.runner.on('pm path', () => undefined);
    const hang = t.runner.run.bind(t.runner);
    t.runner.run = (file, args, opts) =>
      args.join(' ').includes('pm path')
        ? new Promise(() => {}) // ignores its signal, like a stuck call
        : hang(file, args, opts);
    const starting = t.driver.start().catch((e: unknown) => e);
    await vi.waitFor(() => expect(t.servers).toHaveLength(1));
    const started = Date.now();
    await t.driver.stop({ signal: AbortSignal.timeout(500) });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(t.servers[0]!.stopped).toBe(1);
    void starting;
  });

  it('fails fast when the app check fails while Appium is still starting', async () => {
    const t = setup();
    t.runner.on('pm path', { exitCode: 1 });
    let aborted = false;
    const failing = createAndroidTvDriver(
      { sdkRoot: t.sdkRoot },
      {
        app: { package: 'tv.toets.fixture' },
        device: {
          id: 'd',
          platform: 'android-tv',
          address: 'emulator-5554',
          meta: {},
          release: async () => {},
        },
        workerIndex: 0,
        artifactsDir: tmpdir(),
        log: () => {},
      },
      {
        runner: t.runner,
        stateDir: t.stateDir,
        env: {},
        // Appium that takes a minute to start, unless aborted.
        startServer: (opts) =>
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('too late')), 60_000);
            opts.signal?.addEventListener('abort', () => {
              aborted = true;
              clearTimeout(timer);
              reject(opts.signal!.reason as Error);
            });
          }),
      },
    );
    const started = Date.now();
    await expect(failing.start()).rejects.toMatchObject({ code: 'ANDROID_APP_NOT_INSTALLED' });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(aborted).toBe(true);
  });

  it('requires a device', () => {
    const { sdkRoot } = setup();
    expect(() =>
      createAndroidTvDriver(
        { sdkRoot },
        { app: { package: 'a.b' }, workerIndex: 0, artifactsDir: '', log: () => {} },
        { env: {} },
      ),
    ).toThrow(expect.objectContaining({ code: 'ANDROID_NO_DEVICE' }));
  });

  it('validates the app config', () => {
    expect(() => setup({}, { package: 'not a package' })).toThrow(
      expect.objectContaining({ code: 'ANDROID_APP_CONFIG' }),
    );
  });
});

describe('payloadPorts', () => {
  it('collects localhost ports with protocol defaults and skips remote hosts', () => {
    expect(payloadPorts({ v: 1 })).toEqual([]);
    expect(
      payloadPorts({
        v: 1,
        sdkUrl: 'ws://localhost:9323',
        token: 't',
        mockUrl: 'http://localhost:9323',
      }),
    ).toEqual([9323]);
    expect(payloadPorts({ v: 1, mockUrl: 'https://localhost' })).toEqual([443]);
    expect(payloadPorts({ v: 1, mockUrl: 'http://10.0.2.2:8080' })).toEqual([]);
  });
});

describe('AndroidTvDriver deep links', () => {
  const amStarts = (runner: FakeRunner) => adbShell(runner).filter((l) => l.startsWith('am start'));

  it('cold-starts the app from a link: force-stop, clear data, then an intent the OS resolves', async () => {
    const t = setup();
    await t.driver.start();
    const link = t.driver.deepLinks.translate(new URL('myapp://details/42?a=1&b=two words'));
    expect(link.description).toBe('myapp://details/42?a=1&b=two%20words');
    const payload = { v: 1 as const, sdkUrl: 'ws://localhost:9323', token: 't' };
    await t.driver.launch({ payload, clearData: true, deepLink: link });
    const shell = adbShell(t.runner);
    const stop = shell.lastIndexOf('am force-stop tv.toets.fixture');
    const clear = shell.lastIndexOf('pm clear tv.toets.fixture');
    const start = shell.findIndex((l) => l.startsWith('am start'));
    expect(stop).toBeLessThan(clear);
    expect(clear).toBeLessThan(start);
    expect(t.runner.lines('run')).toContain('adb -s emulator-5554 reverse tcp:9323 tcp:9323');
    expect(amStarts(t.runner)).toEqual([
      `am start -W -a android.intent.action.VIEW -d 'myapp://details/42?a=1&b=two%20words' -p tv.toets.fixture --es __toets ${encodeLaunchPayloadParam(payload)}`,
    ]);
    expect(amStarts(t.runner)[0]).not.toContain(' -n ');
  });

  it('starts a translated Fire TV intent with typed extras', async () => {
    const t = setup(
      {},
      {
        deepLink: (link: URL) => ({
          action: 'com.example.PLAY',
          categories: ['com.example.CONTENT'],
          mimeType: 'video/*',
          extras: { contentId: link.pathname.slice(1), resume: true, episode: 3 },
        }),
      },
    );
    await t.driver.start();
    const link = t.driver.deepLinks.translate(new URL('myapp://details/42'));
    expect(link.description).toBe(
      'intent com.example.PLAY categories [com.example.CONTENT] type video/* extras { contentId: "42", resume: true, episode: 3 }',
    );
    await t.driver.deepLinks.open(link);
    expect(amStarts(t.runner)).toEqual([
      "am start -W -a com.example.PLAY -c com.example.CONTENT -t 'video/*' --es contentId 42 --ez resume true --ei episode 3 -p tv.toets.fixture",
    ]);
    // Delivering to the running app never stops it.
    expect(adbShell(t.runner)).not.toContain('am force-stop tv.toets.fixture');
  });

  it('counts a link delivered to the running instance as opened', async () => {
    const t = setup();
    t.runner.on(
      'am start -W -a android.intent.action.VIEW',
      'Warning: Activity not started, intent has been delivered to currently running top-most instance.\nStatus: ok\nComplete\n',
    );
    await t.driver.start();
    await t.driver.deepLinks.open(t.driver.deepLinks.translate(new URL('myapp://x')));
  });

  it('fails with DEEPLINK_UNHANDLED when no activity of the app resolves the intent', async () => {
    const t = setup();
    t.runner.on(
      'nosuch://x',
      'Starting: Intent { act=android.intent.action.VIEW dat=nosuch://x/... pkg=tv.toets.fixture }\nError: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=nosuch://x/... flg=0x10000000 pkg=tv.toets.fixture }\n',
    );
    await t.driver.start();
    const link = t.driver.deepLinks.translate(new URL('nosuch://x'));
    for (const run of [
      () => t.driver.deepLinks.open(link),
      () => t.driver.launch({ payload: { v: 1 }, deepLink: link }),
    ]) {
      const err = (await run().catch((e: unknown) => e)) as ToetsError;
      expect(err.code).toBe('DEEPLINK_UNHANDLED');
      expect(err.message).toBe('No activity of tv.toets.fixture handles the deep link nosuch://x.');
      expect(err.hint).toContain('intent filters');
    }
  });

  it('reports other start failures as ANDROID_LAUNCH_FAILED', async () => {
    const t = setup();
    t.runner.on('crash://x', 'Error: Activity class does not exist.\n');
    await t.driver.start();
    await expect(
      t.driver.deepLinks.open(t.driver.deepLinks.translate(new URL('crash://x'))),
    ).rejects.toMatchObject({ code: 'ANDROID_LAUNCH_FAILED' });
  });

  it('reads am errors from stderr and non-zero exits too', async () => {
    const t = setup();
    t.runner.on('nosuch://x', {
      stdout: 'Starting: Intent { act=android.intent.action.VIEW dat=nosuch://x/... }\n',
      stderr:
        'Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }\n',
      exitCode: 1,
    });
    t.runner.on('locked://x', {
      stderr:
        'java.lang.SecurityException: Permission Denial: starting Intent { act=android.intent.action.VIEW }\n',
      exitCode: 255,
    });
    await t.driver.start();
    const open = (url: string) =>
      t.driver.deepLinks.open(t.driver.deepLinks.translate(new URL(url)));
    await expect(open('nosuch://x')).rejects.toMatchObject({ code: 'DEEPLINK_UNHANDLED' });
    await expect(open('locked://x')).rejects.toMatchObject({
      code: 'ANDROID_LAUNCH_FAILED',
      message: expect.stringContaining('java.lang.SecurityException: Permission Denial'),
    });
  });

  it('rejects a deepLink that is not a function', () => {
    expect(() => setup({}, { deepLink: 'https://example.com' })).toThrow(
      /app.deepLink must be a function/,
    );
  });
});
