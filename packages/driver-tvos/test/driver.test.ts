import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceLease, DriverCreateContext, ElementRef, ElementSnapshot } from '@toets/core';
import { KEY_CAPABILITY, Key } from '@toets/core';
import { encodeLaunchPayloadParam } from '@toets/protocol';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tvosDriverModule, { TvosDriver, type TvosDriverDeps } from '../src/index.js';
import { REMOTE_BUTTONS, TVOS_CAPABILITIES } from '../src/keys.js';
import type { TvosDriverOptions } from '../src/options.js';
import type { SessionRequest, TvosSession } from '../src/session.js';
import type { WdaSourceNode } from '../src/source.js';
import { FakeRunner } from './helpers.js';

const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

const SCREEN: WdaSourceNode = {
  type: 'Application',
  rect: rect(0, 0, 1920, 1080),
  children: [
    {
      type: 'Button',
      rawIdentifier: 'play',
      label: 'Play',
      rect: rect(100, 100, 200, 100),
      isVisible: '1',
      isAccessible: '1',
      isFocused: '1',
    },
    {
      type: 'Button',
      rawIdentifier: 'offscreen',
      label: 'Far',
      rect: rect(3000, 100, 200, 100),
      isVisible: '0',
      isAccessible: '1',
    },
  ],
};

/** Records `execute` calls; answers `mobile: source` with {@link SCREEN}. */
class FakeSession implements TvosSession {
  readonly executed: { script: string; args: unknown }[] = [];
  deleted = 0;
  screenshotPng = solidPng(3840, 2160);
  failNext: Error | undefined;
  /** The fullscreen keyboard: SELECT opens it, Menu closes it unless `keyboardStuck` is set. */
  keyboardOpen = false;
  keyboardStuck = false;
  /** Value reported by `getElementAttribute(id, 'value')` on the text field. */
  fieldValue: string | null = null;
  /** tvOS's previously-used-emails list SELECT shows first, ending in "Enter New...". */
  picker: string[] | null = null;
  /** Called on each type lookup of a list entry, to simulate a slow simulator. */
  onPickerType: (() => void) | undefined;
  private pickerAt: number | null = null;

  async execute(script: string, ...args: unknown[]): Promise<unknown> {
    this.executed.push({ script, args: args[0] });
    if (script === 'mobile: pressButton') {
      const name = (args[0] as { name?: string } | undefined)?.name;
      const picker = this.picker;
      if (name === 'select' && picker && this.pickerAt === null) this.pickerAt = 0;
      else if (name === 'select' && picker && this.pickerAt === picker.length - 1) {
        this.pickerAt = null;
        this.picker = null;
        this.keyboardOpen = true;
      } else if (name === 'select') this.keyboardOpen = true;
      if (name === 'down' && picker && this.pickerAt !== null) {
        this.pickerAt = Math.min(this.pickerAt + 1, picker.length - 1);
      }
      if (name === 'menu' && !this.keyboardStuck) this.keyboardOpen = false;
    }
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    return script === 'mobile: source' ? structuredClone(SCREEN) : null;
  }
  async takeScreenshot(): Promise<string> {
    return Buffer.from(this.screenshotPng).toString('base64');
  }
  async deleteSession(): Promise<void> {
    this.deleted++;
  }
  async findElements(using: string, value: string): Promise<Record<string, string>[]> {
    this.executed.push({ script: 'findElements', args: [using, value] });
    if (using === 'class name') {
      return this.keyboardOpen ? [{ 'element-6066-11e4-a52e-4f735466cecf': 'keyboard-1' }] : [];
    }
    return [{ 'element-6066-11e4-a52e-4f735466cecf': 'field-1' }];
  }
  async elementClear(id: string): Promise<void> {
    this.executed.push({ script: 'elementClear', args: id });
  }
  async elementSendKeys(id: string, text: string): Promise<void> {
    this.executed.push({ script: 'elementSendKeys', args: [id, text] });
  }
  async getActiveElement(): Promise<Record<string, string>> {
    const id = this.pickerAt === null ? 'field-1' : `cell-${this.pickerAt}`;
    return { 'element-6066-11e4-a52e-4f735466cecf': id };
  }
  async getElementAttribute(id: string, name: string): Promise<string | null> {
    if (name === 'value') return this.fieldValue;
    if (name !== 'type') return null;
    if (id.startsWith('cell-')) this.onPickerType?.();
    return id.startsWith('cell-') ? 'XCUIElementTypeCell' : 'XCUIElementTypeTextField';
  }
  scripts(): string[] {
    return this.executed.map((e) => e.script);
  }
}

function solidPng(width: number, height: number): Uint8Array {
  const png = new PNG({ width, height });
  png.data.fill(255);
  return new Uint8Array(PNG.sync.write(png));
}

describe('TvosDriver', () => {
  let dir: string;
  let session: FakeSession;
  let runner: FakeRunner;
  let requests: SessionRequest[];
  let appiumStops: number;
  let deps: { -readonly [K in keyof TvosDriverDeps]?: TvosDriverDeps[K] };
  const logs: string[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'toets-tvos-driver-'));
    session = new FakeSession();
    requests = [];
    appiumStops = 0;
    runner = new FakeRunner()
      .on('get_app_container', { stdout: '/apps/Fixture.app\n' })
      .on('CFBundleURLTypes', {
        stdout: JSON.stringify([
          { CFBundleURLSchemes: ['MyApp', 'other'] },
          { CFBundleURLName: 'x' },
        ]),
      })
      .on('plutil', { stdout: 'ToetsFixture\n' });
    deps = {
      runner,
      createSession: async (req) => {
        requests.push(req);
        return session;
      },
      startAppium: async (opts) => ({
        url: 'http://127.0.0.1:4999/',
        logFile: opts.logFile,
        stop: async () => {
          appiumStops++;
        },
      }),
      ensureWda: async () => '/cache/WebDriverAgentRunner_tvOS-Runner.app',
      prepareSimulator: async (udid, opts) => ({
        udid,
        name: 'Apple TV',
        runtimeId: 'com.apple.CoreSimulator.SimRuntime.tvOS-27-2',
        osVersion: '27.2',
        deviceSet: opts?.deviceSet,
      }),
      freePort: async () => 8123,
      stateDir: dir,
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function ctx(over: Partial<DriverCreateContext> = {}): DriverCreateContext {
    const device: DeviceLease = {
      id: 'tvos:UDID-1',
      platform: 'tvos',
      address: 'UDID-1',
      meta: { environment: { SIMLOCK_IOS_DEVICE_SET: '/simlock/set' } },
      release: async () => {},
    };
    return {
      app: {
        bundleId: 'tv.toets.fixture',
        app: '/build/ToetsFixture.app',
        launchArguments: ['-AppleLanguages', '(en)'],
      },
      device,
      workerIndex: 3,
      artifactsDir: dir,
      log: (m) => logs.push(m),
      ...over,
    };
  }

  async function started(options: TvosDriverOptions = {}, c = ctx()) {
    const driver = new TvosDriver(options, c, deps);
    await driver.start();
    return driver;
  }

  it('resolves a relative app path against the config directory', async () => {
    const c = ctx();
    await started(
      {},
      { ...c, app: { ...c.app, app: './build/Fixture.app' }, configDir: '/work/tv' },
    );
    expect(runner.lines()).toContain(
      'xcrun simctl --set /simlock/set install UDID-1 /work/tv/build/Fixture.app',
    );
  });

  it('starts Appium, opens an XCUITest session with prebuilt WDA, installs the app and streams its logs', async () => {
    const driver = await started();
    const caps = requests[0]!.capabilities;
    expect(requests[0]!.serverUrl).toBe('http://127.0.0.1:4999/');
    expect(caps).toMatchObject({
      platformName: 'tvOS',
      'appium:automationName': 'XCUITest',
      'appium:udid': 'UDID-1',
      'appium:platformVersion': '27.2',
      'appium:simulatorDevicesSetPath': '/simlock/set',
      'appium:wdaLocalPort': 8123,
      'appium:usePreinstalledWDA': true,
      'appium:prebuiltWDAPath': '/cache/WebDriverAgentRunner_tvOS-Runner.app',
      'appium:waitForIdleTimeout': 0,
      'appium:skipLogCapture': true,
      'appium:newCommandTimeout': 0,
    });
    expect(runner.lines()).toContain(
      'xcrun simctl --set /simlock/set install UDID-1 /build/ToetsFixture.app',
    );
    const logStream = runner.spawned[0]!.args.join(' ');
    expect(logStream).toContain('simctl --set /simlock/set spawn UDID-1 log stream --style ndjson');
    expect(logStream).toContain('process == "ToetsFixture"');
    expect(driver.escapeHatch()).toBe(session);
    await driver.stop();
  });

  it('uses an external Appium server and XCUITest-managed WDA when configured', async () => {
    const driver = await started({
      appium: { url: 'http://grid:4723/' },
      wda: { mode: 'xcodebuild' },
      capabilities: { 'appium:reduceMotion': true },
      logs: { enabled: false },
    });
    const caps = requests[0]!.capabilities;
    expect(requests[0]!.serverUrl).toBe('http://grid:4723/');
    expect(caps['appium:usePreinstalledWDA']).toBeUndefined();
    expect(caps['appium:newCommandTimeout']).toBe(600);
    expect(caps['appium:reduceMotion']).toBe(true);
    expect(runner.spawned).toHaveLength(0);
    await driver.stop();
    expect(appiumStops).toBe(0);
  });

  it('launches with the payload as `-__toets <base64url>` after the app launch arguments', async () => {
    const driver = await started();
    await driver.launch({
      payload: { v: 1, state: 'details', sdkUrl: 'ws://localhost:9323', token: 't' },
      clearData: true,
    });
    expect(session.executed).toEqual([
      { script: 'mobile: terminateApp', args: { bundleId: 'tv.toets.fixture' } },
      { script: 'mobile: clearApp', args: { bundleId: 'tv.toets.fixture' } },
      {
        script: 'mobile: launchApp',
        args: {
          bundleId: 'tv.toets.fixture',
          arguments: [
            '-AppleLanguages',
            '(en)',
            '-__toets',
            encodeLaunchPayloadParam({
              v: 1,
              state: 'details',
              sdkUrl: 'ws://localhost:9323',
              token: 't',
            }),
          ],
          environment: {},
        },
      },
    ]);
    await driver.terminate();
    await driver.reset();
    expect(session.scripts().slice(-2)).toEqual(['mobile: terminateApp', 'mobile: clearApp']);
  });

  it('recreates the data container folders that `mobile: clearApp` deletes', async () => {
    // XCUITest removes `tmp/` too; React Native debug builds write the Metro bundle there.
    const container = join(dir, 'container');
    await mkdir(container);
    runner.first('tv.toets.fixture data', { stdout: `${container}\n` });
    const driver = await started();
    const folders = async () => [
      ...(await readdir(container)).sort(),
      ...(await readdir(join(container, 'Library'))).map((f) => `Library/${f}`).sort(),
    ];
    await driver.launch({ payload: { v: 1 }, clearData: true });
    expect(await folders()).toEqual([
      'Documents',
      'Library',
      'tmp',
      'Library/Caches',
      'Library/Preferences',
    ]);
    await rm(join(container, 'tmp'), { recursive: true });
    await driver.reset();
    expect(await folders()).toContain('tmp');
  });

  describe('on a warm simulator', () => {
    it('skips the install when the same build is still installed', async () => {
      const app = join(dir, 'Fixture.app');
      await mkdir(app);
      await writeFile(join(app, 'Info.plist'), 'v1');
      let container = '/Bundle/Application/AAAA/Fixture.app';
      runner.first('get_app_container', () => ({ stdout: `${container}\n` }));
      const c = ctx();
      const withApp = { ...c, app: { ...c.app, app } };
      const installs = () => runner.lines().filter((l) => l.includes(' install ')).length;

      await (await started({}, withApp)).stop();
      expect(installs()).toBe(1);
      await (await started({}, withApp)).stop();
      expect(installs()).toBe(1);
      expect(logs.some((l) => l.includes('skipping the install'))).toBe(true);

      // Installed again by someone else (Xcode): reinstall.
      container = '/Bundle/Application/BBBB/Fixture.app';
      await (await started({}, withApp)).stop();
      expect(installs()).toBe(2);
    });

    it('removes a launch payload a stopped worker left in user defaults', async () => {
      const driver = await started();
      const link = driver.deepLinks.translate(new URL('myapp://x'));
      await driver.launch({ payload: { v: 1 }, deepLink: link });
      // The worker dies here: no terminate, no stop.
      const deleteKey =
        'xcrun simctl --set /simlock/set spawn UDID-1 defaults delete tv.toets.fixture __toets';
      expect(runner.lines()).not.toContain(deleteKey);
      await started();
      expect(runner.lines().filter((l) => l === deleteKey)).toHaveLength(1);
      await started();
      expect(runner.lines().filter((l) => l === deleteKey)).toHaveLength(1);
    });

    it("removes a payload another app's worker left from that app's defaults", async () => {
      const c = ctx();
      const other = await started({}, { ...c, app: { ...c.app, bundleId: 'tv.toets.other' } });
      await other.launch({
        payload: { v: 1 },
        deepLink: other.deepLinks.translate(new URL('myapp://x')),
      });
      // That worker dies; the next run on this simulator tests another app.
      await started();
      const deletes = runner.lines().filter((l) => l.includes(' defaults delete '));
      expect(deletes).toEqual([
        'xcrun simctl --set /simlock/set spawn UDID-1 defaults delete tv.toets.other __toets',
      ]);
    });
  });

  describe('deep links', () => {
    const payload = { v: 1 as const, sdkUrl: 'ws://localhost:9323', token: 't' };
    const deleteKey =
      'xcrun simctl --set /simlock/set spawn UDID-1 defaults delete tv.toets.fixture __toets';

    it('cold-launches from a link with the payload in user defaults, removed on terminate', async () => {
      const driver = await started();
      const link = driver.deepLinks.translate(new URL('myapp://details/42'));
      expect(link).toEqual({ description: 'myapp://details/42', data: 'myapp://details/42' });
      await driver.launch({ payload, clearData: true, deepLink: link });
      expect(session.executed).toEqual([
        { script: 'mobile: terminateApp', args: { bundleId: 'tv.toets.fixture' } },
        { script: 'mobile: clearApp', args: { bundleId: 'tv.toets.fixture' } },
        {
          script: 'mobile: deepLink',
          args: { url: 'myapp://details/42', bundleId: 'tv.toets.fixture' },
        },
      ]);
      expect(runner.lines()).toContain(
        `xcrun simctl --set /simlock/set spawn UDID-1 defaults write tv.toets.fixture __toets -string ${encodeLaunchPayloadParam(payload)}`,
      );
      expect(runner.lines()).not.toContain(deleteKey);
      await driver.terminate();
      expect(runner.lines()).toContain(deleteKey);
    });

    it('removes the payload before a plain launch and on stop', async () => {
      const driver = await started();
      const link = driver.deepLinks.translate(new URL('myapp://x'));
      await driver.launch({ payload, deepLink: link });
      await driver.launch({ payload });
      expect(runner.lines().filter((l) => l === deleteKey)).toHaveLength(1);
      expect(session.scripts().at(-1)).toBe('mobile: launchApp');
      await driver.launch({ payload, deepLink: link });
      await driver.stop();
      expect(runner.lines().filter((l) => l === deleteKey)).toHaveLength(2);
    });

    it('opens a link in the running app without relaunching it', async () => {
      const driver = await started();
      await driver.deepLinks.open(driver.deepLinks.translate(new URL('OTHER://a?b=1')));
      expect(session.executed).toEqual([
        {
          script: 'mobile: deepLink',
          args: { url: 'other://a?b=1', bundleId: 'tv.toets.fixture' },
        },
      ]);
      // The Info.plist is read once per run.
      await driver.deepLinks.open(driver.deepLinks.translate(new URL('myapp://b')));
      expect(runner.lines().filter((l) => l.includes('CFBundleURLTypes'))).toHaveLength(1);
    });

    it('fails with DEEPLINK_UNHANDLED for a scheme the app does not register', async () => {
      const driver = await started();
      const link = driver.deepLinks.translate(new URL('nosuch://x'));
      for (const run of [
        () => driver.deepLinks.open(link),
        () => driver.launch({ payload, deepLink: link }),
      ]) {
        await expect(run()).rejects.toMatchObject({
          code: 'DEEPLINK_UNHANDLED',
          message:
            'tv.toets.fixture does not handle the deep link nosuch://x: it registers no "nosuch" URL scheme (registered: myapp, other).',
        });
      }
      // Fails before the app is touched: not terminated, no payload written.
      expect(session.scripts()).toEqual([]);
      expect(runner.lines().some((l) => l.includes('defaults write'))).toBe(false);
    });

    it('removes the payload again when a deep link launch fails to open', async () => {
      const driver = await started();
      const execute = session.execute.bind(session);
      session.execute = async (script: string, ...args: unknown[]) => {
        if (script === 'mobile: deepLink') throw new Error('WDA down');
        return execute(script, ...args);
      };
      await expect(
        driver.launch({ payload, deepLink: driver.deepLinks.translate(new URL('myapp://x')) }),
      ).rejects.toMatchObject({ code: 'TVOS_COMMAND_FAILED' });
      expect(runner.lines()).toContain(deleteKey);
    });

    it('fails with TVOS_APP_NOT_INSTALLED when the app is not installed', async () => {
      const driver = await started({ logs: { enabled: false } });
      runner.first('get_app_container', { exitCode: 2, stderr: 'No such app' });
      await expect(
        driver.deepLinks.open(driver.deepLinks.translate(new URL('myapp://x'))),
      ).rejects.toMatchObject({ code: 'TVOS_APP_NOT_INSTALLED' });
    });

    it('reads the URL schemes again after a failed read and after a restart', async () => {
      const driver = await started();
      const link = driver.deepLinks.translate(new URL('myapp://x'));
      let fail = true;
      runner.first('get_app_container', () => (fail ? { exitCode: 2 } : undefined));
      await expect(driver.deepLinks.open(link)).rejects.toMatchObject({
        code: 'TVOS_APP_NOT_INSTALLED',
      });
      fail = false;
      await driver.deepLinks.open(link);
      await driver.deepLinks.open(link);
      const reads = () => runner.lines().filter((l) => l.includes('CFBundleURLTypes')).length;
      expect(reads()).toBe(1);
      await driver.stop();
      await driver.start();
      await driver.deepLinks.open(link);
      expect(reads()).toBe(2);
    });

    it('treats an app without CFBundleURLTypes as registering no scheme', async () => {
      runner = new FakeRunner()
        .on('get_app_container', { stdout: '/apps/Fixture.app\n' })
        .on('CFBundleURLTypes', { exitCode: 1, stderr: 'No value at that key path' })
        .on('plutil', { stdout: 'ToetsFixture\n' });
      deps.runner = runner;
      const driver = await started();
      await expect(
        driver.deepLinks.open(driver.deepLinks.translate(new URL('myapp://x'))),
      ).rejects.toMatchObject({
        code: 'DEEPLINK_UNHANDLED',
        message: expect.stringContaining('registered: none'),
      });
    });

    it('reports a failing open as COMMAND_FAILED', async () => {
      const driver = await started();
      session.failNext = new Error('WDA down');
      await expect(
        driver.deepLinks.open(driver.deepLinks.translate(new URL('myapp://x'))),
      ).rejects.toMatchObject({ code: 'TVOS_COMMAND_FAILED' });
    });

    it('maps links with app.deepLink and refuses non-URLs', async () => {
      const c = ctx();
      const driver = await started(
        {},
        {
          ...c,
          app: {
            ...c.app,
            deepLink: (link: URL) =>
              link.host === 'bad' ? 'details/1' : `myapp://tv${link.pathname}`,
          },
        },
      );
      expect(driver.deepLinks.translate(new URL('https://example.com/watch/1'))).toEqual({
        description: 'myapp://tv/watch/1',
        data: 'myapp://tv/watch/1',
      });
      expect(() => driver.deepLinks.translate(new URL('x://bad'))).toThrow(
        expect.objectContaining({
          code: 'DEEPLINK_INVALID',
          message:
            'The tvos deepLink mapper returned "details/1" for x://bad, which is not an absolute URL.',
        }),
      );
      expect(
        () => new TvosDriver({}, { ...c, app: { ...c.app, deepLink: 'myapp://' } }, deps),
      ).toThrow(/deepLink/);
    });
  });

  it('reads query, focused and tree from one page source fetch each', async () => {
    const driver = await started();
    expect((await driver.focused())?.testId).toBe('play');
    expect((await driver.query([{ kind: 'text', value: 'far' }])).map((s) => s.testId)).toEqual([
      'offscreen',
    ]);
    expect((await driver.tree()).viewport).toEqual({ width: 1920, height: 1080 });
    expect(session.scripts()).toEqual(['mobile: source', 'mobile: source', 'mobile: source']);
    expect(session.executed[0]!.args).toMatchObject({
      format: 'json',
      excludedAttributes: expect.stringContaining('nativeFrame'),
    });
  });

  it('presses real remote buttons, with a duration for long presses', async () => {
    const driver = await started();
    await driver.press(Key.BACK);
    await driver.press(Key.SELECT, { holdMs: 1500 });
    await driver.press(Key.PLAY_PAUSE);
    await driver.press(Key.HOME);
    expect(
      session.executed.filter((e) => e.script === 'mobile: pressButton').map((e) => e.args),
    ).toEqual([
      { name: 'menu' },
      { name: 'select', durationSeconds: 1.5 },
      { name: 'playpause' },
      { name: 'home' },
    ]);
    await expect(driver.press(Key.RED)).rejects.toMatchObject({ code: 'TVOS_KEY_UNSUPPORTED' });
  });

  it('opens the keyboard with SELECT and types into the text field through XCUITest', async () => {
    const driver = await started();
    session.executed.length = 0;
    const field = { testId: 'email' } as ElementSnapshot;
    const keyboard = ['findElements', ['class name', 'XCUIElementTypeKeyboard']];
    await driver.text.replace(field, 'a@b.co');
    await driver.text.deleteBackward(2, null);
    await driver.text.submit(null);
    expect(session.executed.map((e) => [e.script, e.args])).toEqual([
      keyboard,
      ['mobile: pressButton', { name: 'select' }],
      keyboard,
      ['findElements', ['accessibility id', 'email']],
      ['elementClear', 'field-1'],
      ['elementSendKeys', ['field-1', 'a@b.co']],
      keyboard,
      ['findElements', ['-ios predicate string', expect.stringContaining('hasFocus == 1')]],
      ['elementSendKeys', ['field-1', '\b\b']],
      keyboard,
      ['findElements', ['-ios predicate string', expect.stringContaining('hasFocus == 1')]],
      ['elementSendKeys', ['field-1', '\n']],
    ]);
    session.executed.length = 0;
    await driver.text.close();
    expect(session.executed.map((e) => [e.script, e.args])).toEqual([
      keyboard,
      ['mobile: pressButton', { name: 'menu' }],
      keyboard,
    ]);
    session.executed.length = 0;
    await driver.text.close(); // no keyboard open: nothing to dismiss
    expect(session.scripts()).toEqual(['findElements']);
  });

  it('picks "Enter New..." in the previously used emails list before typing', async () => {
    const driver = await started();
    session.picker = ['ada@example.com', 'bob@example.com', 'Enter New...'];
    session.executed.length = 0;
    await driver.text.replace({ testId: 'email' } as ElementSnapshot, 'c@d.co');
    const buttons = session.executed
      .filter((e) => e.script === 'mobile: pressButton')
      .map((e) => (e.args as { name: string }).name);
    expect(buttons).toEqual(['select', 'down', 'down', 'down', 'select']);
    expect(session.executed.at(-1)).toEqual({
      script: 'elementSendKeys',
      args: ['field-1', 'c@d.co'],
    });
  });

  it('gives the keyboard a full window to open after walking a slow emails list', async () => {
    const driver = await started();
    session.picker = ['ada@example.com', 'Enter New...'];
    // A slow simulator: the list walk alone outlasts the 5s keyboard-open window.
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    session.onPickerType = () => {
      clock += 3000;
    };
    try {
      await driver.text.replace({ testId: 'email' } as ElementSnapshot, 'c@d.co');
    } finally {
      now.mockRestore();
    }
    expect(session.executed.at(-1)).toEqual({
      script: 'elementSendKeys',
      args: ['field-1', 'c@d.co'],
    });
  });

  it('types the text back when "Enter New..." opened the keyboard empty', async () => {
    const driver = await started();
    session.picker = ['ada@example.co', 'Enter New...'];
    const field = { editable: true, secure: false, value: 'ada@example.co' } as ElementSnapshot;
    session.executed.length = 0;
    await driver.text.insert('m', field);
    expect(
      session.executed.filter((e) => e.script === 'elementSendKeys').map((e) => e.args),
    ).toEqual([
      ['field-1', 'ada@example.co'],
      ['field-1', 'm'],
    ]);
    session.executed.length = 0;
    await driver.text.insert('!', field); // keyboard still open: no list, nothing typed back
    expect(
      session.executed.filter((e) => e.script === 'elementSendKeys').map((e) => e.args),
    ).toEqual([['field-1', '!']]);
  });

  it('restores text when the keyboard opens empty or with a placeholder, and skips when kept', async () => {
    const driver = await started();
    const field = { editable: true, secure: false, value: 'ada@example.co' } as ElementSnapshot;

    // Keyboard opened empty without a picker: retype without clearing.
    session.fieldValue = '';
    session.executed.length = 0;
    await driver.text.insert('m', field);
    expect(
      session.executed
        .filter((e) => e.script === 'elementClear' || e.script === 'elementSendKeys')
        .map((e) => [e.script, e.args]),
    ).toEqual([
      ['elementSendKeys', ['field-1', 'ada@example.co']],
      ['elementSendKeys', ['field-1', 'm']],
    ]);

    // Keyboard opened with a placeholder or stale text: clear before retyping so it never doubles.
    await driver.text.close();
    session.fieldValue = 'you@example.com';
    session.executed.length = 0;
    await driver.text.insert('m', field);
    expect(
      session.executed
        .filter((e) => e.script === 'elementClear' || e.script === 'elementSendKeys')
        .map((e) => [e.script, e.args]),
    ).toEqual([
      ['elementClear', 'field-1'],
      ['elementSendKeys', ['field-1', 'ada@example.co']],
      ['elementSendKeys', ['field-1', 'm']],
    ]);

    // Keyboard already kept the field's text: type only the new text.
    await driver.text.close();
    session.fieldValue = 'ada@example.co';
    session.executed.length = 0;
    await driver.text.insert('m', field);
    expect(
      session.executed
        .filter((e) => e.script === 'elementClear' || e.script === 'elementSendKeys')
        .map((e) => [e.script, e.args]),
    ).toEqual([['elementSendKeys', ['field-1', 'm']]]);
  });

  it('fails text.close() when Menu does not dismiss the keyboard before the deadline', async () => {
    const driver = await started();
    session.keyboardOpen = true;
    session.keyboardStuck = true;
    vi.useFakeTimers();
    try {
      const closing = driver.text.close();
      const settled = expect(closing).rejects.toMatchObject({ code: 'TVOS_COMMAND_FAILED' });
      await vi.advanceTimersByTimeAsync(6000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("presses immediately: waiting for focus after a transition is the test's job", async () => {
    const driver = await started();
    session.executed.length = 0;
    await driver.press(Key.SELECT);
    expect(session.scripts()).toEqual(['mobile: pressButton']);
  });

  it('crops element screenshots from the viewport screenshot at the pixel scale', async () => {
    const driver = await started();
    const full = PNG.sync.read(Buffer.from(await driver.screenshot()));
    expect([full.width, full.height]).toEqual([3840, 2160]);
    const play = (await driver.query([{ kind: 'testId', value: 'play' }]))[0]!;
    const el = PNG.sync.read(Buffer.from(await driver.screenshot({ element: play.ref })));
    expect([el.width, el.height]).toEqual([400, 200]);
    const far = (await driver.query([{ kind: 'testId', value: 'offscreen' }]))[0]!;
    await expect(driver.screenshot({ element: far.ref })).rejects.toMatchObject({
      code: 'TVOS_ELEMENT_NOT_VISIBLE',
    });
    await expect(driver.screenshot({ element: '9.9:Button' as ElementRef })).rejects.toMatchObject({
      code: 'TVOS_ELEMENT_DETACHED',
    });
  });

  it('records video with simctl into the artifacts dir', async () => {
    const driver = await started({ logs: { enabled: false } });
    const recording = driver.startRecording();
    const rec = runner.spawned.at(-1)!;
    expect(rec.args.join(' ')).toMatch(
      /simctl --set \/simlock\/set io UDID-1 recordVideo --codec=h264 --force .*tvos-w3-\d+\.mp4$/,
    );
    rec.child.stderr.write('Recording started\n');
    await recording;
    const path = rec.args.at(-1)!;
    await writeFile(path, 'mp4');
    expect(await driver.stopRecording()).toBe(path);
    expect(rec.child.signals).toEqual(['SIGINT']);
    await expect(driver.stopRecording()).rejects.toMatchObject({ code: 'TVOS_RECORDING_FAILED' });
  });

  it('removes an empty recording and records again', async () => {
    const driver = await started({ logs: { enabled: false } });
    const first = driver.startRecording();
    const rec = runner.spawned.at(-1)!;
    rec.child.stderr.write('Recording started\n');
    await first;
    const path = rec.args.at(-1)!;
    await writeFile(path, ''); // killed before it could finalize
    await expect(driver.stopRecording()).rejects.toMatchObject({ code: 'TVOS_RECORDING_FAILED' });
    expect(existsSync(path)).toBe(false);

    const second = driver.startRecording();
    runner.spawned.at(-1)!.child.stderr.write('Recording started\n');
    await second;
  });

  it('wraps command failures in a ToetsError pointing at the Appium log', async () => {
    const driver = await started();
    session.failNext = new Error('WDA crashed');
    await expect(driver.tree()).rejects.toMatchObject({
      code: 'TVOS_COMMAND_FAILED',
      message: expect.stringContaining('WDA crashed'),
      hint: expect.stringContaining(join(dir, 'appium-w3.log')),
    });
  });

  it('stops idempotently and refuses work when not started', async () => {
    const driver = await started();
    await Promise.all([driver.stop(), driver.stop()]);
    await driver.stop();
    expect(session.deleted).toBe(1);
    expect(appiumStops).toBe(1);
    expect(runner.spawned[0]!.child.signals).toEqual(['SIGTERM']);
    await expect(driver.tree()).rejects.toMatchObject({ code: 'TVOS_NOT_STARTED' });
    expect(() => driver.escapeHatch()).toThrow(/not started/);
    expect(await driver.drainLogs()).toEqual([]);
  });

  it('stops the started server when the WebDriverAgent build fails', async () => {
    deps.ensureWda = async () => {
      throw new Error('xcodebuild exit 65');
    };
    await expect(new TvosDriver({}, ctx(), deps).start()).rejects.toThrow('exit 65');
    expect(appiumStops).toBe(1);
    expect(requests).toHaveLength(0);
  });

  it('fails fast: a failed WebDriverAgent build stops an Appium start still in progress', async () => {
    let aborted = false;
    deps.startAppium = (opts) =>
      new Promise((_, reject) => {
        opts.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(opts.signal!.reason as Error);
        });
      });
    deps.ensureWda = async () => {
      throw new Error('xcodebuild exit 65');
    };
    const t0 = Date.now();
    await expect(new TvosDriver({}, ctx(), deps).start()).rejects.toThrow('exit 65');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(aborted).toBe(true);
  });

  it('stops a start in progress: the WebDriverAgent build is aborted and Appium stopped', async () => {
    let wdaSignal: AbortSignal | undefined;
    deps.ensureWda = (opts) =>
      new Promise((_, reject) => {
        wdaSignal = opts.signal;
        opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason as Error));
      });
    const driver = new TvosDriver({}, ctx(), deps);
    const starting = driver.start().catch((e: unknown) => e);
    await vi.waitFor(() => expect(wdaSignal).toBeDefined());
    const t0 = Date.now();
    await driver.stop();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await starting).toMatchObject({ code: 'RUN_STOPPED' });
    expect(wdaSignal?.aborted).toBe(true);
    expect(appiumStops).toBe(1);
    expect(requests).toHaveLength(0);
  });

  it('closes a session that opens after the start was stopped', async () => {
    let open!: (s: TvosSession) => void;
    deps.createSession = () => new Promise((r) => (open = r));
    const driver = new TvosDriver({}, ctx(), deps);
    const starting = driver.start().catch((e: unknown) => e);
    await vi.waitFor(() => expect(open).toBeDefined());
    await driver.stop();
    expect(await starting).toMatchObject({ code: 'RUN_STOPPED' });
    expect(appiumStops).toBe(1);
    open(session);
    await vi.waitFor(() => expect(session.deleted).toBe(1));
  });

  it('discards an active recording on stop without finalizing it', async () => {
    const driver = await started({ logs: { enabled: false } });
    const recording = driver.startRecording();
    const rec = runner.spawned.at(-1)!;
    rec.child.stderr.write('Recording started\n');
    await recording;
    const path = rec.args.at(-1)!;
    await writeFile(path, 'half');
    await driver.stop();
    expect(rec.child.signals).toEqual(['SIGKILL']);
    expect(existsSync(path)).toBe(false);
  });

  it('discards at once when stopping the recording is aborted while it finalizes', async () => {
    const driver = await started({ logs: { enabled: false } });
    const recording = driver.startRecording();
    const rec = runner.spawned.at(-1)!;
    rec.child.ignoreSignals = ['SIGINT'];
    rec.child.stderr.write('Recording started\n');
    await recording;
    const path = rec.args.at(-1)!;
    await writeFile(path, 'half');
    const t0 = Date.now();
    await expect(driver.stopRecording({ signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
      code: 'TVOS_RECORDING_FAILED',
      message: expect.stringContaining('discarded'),
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(rec.child.signals).toEqual(['SIGINT', 'SIGKILL']);
    expect(existsSync(path)).toBe(false);
  });

  it('discards without finalizing when the budget is already spent', async () => {
    const driver = await started({ logs: { enabled: false } });
    const recording = driver.startRecording();
    const rec = runner.spawned.at(-1)!;
    rec.child.stderr.write('Recording started\n');
    await recording;
    const path = rec.args.at(-1)!;
    await writeFile(path, 'half');
    await expect(driver.stopRecording({ signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: 'TVOS_RECORDING_FAILED',
    });
    expect(rec.child.signals).toEqual(['SIGKILL']);
    expect(existsSync(path)).toBe(false);
  });

  it('stops the log stream when the start is stopped right after it started', async () => {
    const driver = new TvosDriver({}, ctx(), deps);
    const spawn = runner.spawn.bind(runner);
    let stopping: Promise<void> | undefined;
    runner.spawn = (command, args, opts) => {
      const child = spawn(command, args, opts);
      if (args.includes('stream')) stopping = driver.stop();
      return child;
    };
    await expect(driver.start()).rejects.toMatchObject({ code: 'RUN_STOPPED' });
    await stopping;
    expect(runner.spawned[0]!.child.signals).toEqual(['SIGTERM']);
    expect(session.deleted).toBe(1);
    expect(appiumStops).toBe(1);
  });

  it('stops within its budget: a hung session is left, Appium is still stopped', async () => {
    let appiumSignal: AbortSignal | undefined;
    deps.startAppium = async (opts) => ({
      url: 'http://127.0.0.1:4999/',
      logFile: opts.logFile,
      stop: async (signal) => {
        appiumSignal = signal;
        appiumStops++;
      },
    });
    const driver = await started();
    session.deleteSession = () => new Promise(() => {});
    const t0 = Date.now();
    await driver.stop({ signal: AbortSignal.timeout(200) });
    expect(Date.now() - t0).toBeLessThan(1_500);
    await vi.waitFor(() => expect(appiumStops).toBe(1));
    expect(appiumSignal?.aborted).toBe(true);
    expect(runner.spawned[0]!.child.signals).toEqual(['SIGTERM']);
    expect(logs).toContainEqual(
      expect.stringContaining('out of time, not waited for: stopping Appium'),
    );
  });

  it('kills the host tools a start runs when it is stopped', async () => {
    let plutilSignal: AbortSignal | undefined;
    deps.runner = {
      run: (command, args, opts) => {
        if (command === 'plutil') {
          plutilSignal = opts?.signal;
          return new Promise((_, reject) =>
            opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason as Error)),
          );
        }
        return runner.run(command, args, opts);
      },
      spawn: (command, args, opts) => runner.spawn(command, args, opts),
    };
    const driver = new TvosDriver({}, ctx(), deps);
    const starting = driver.start().catch((e: unknown) => e);
    await vi.waitFor(() => expect(plutilSignal).toBeDefined());
    await driver.stop();
    expect(await starting).toMatchObject({ code: 'RUN_STOPPED' });
    expect(plutilSignal?.aborted).toBe(true);
    expect(session.deleted).toBe(1);
    expect(appiumStops).toBe(1);
  });

  it('cleans up the server when the session can not open', async () => {
    deps.createSession = async () => {
      throw new Error('xcodebuild failed with code 65');
    };
    const driver = new TvosDriver({}, ctx(), deps);
    await expect(driver.start()).rejects.toMatchObject({
      code: 'TVOS_SESSION_FAILED',
      message: expect.stringContaining('code 65'),
    });
    expect(appiumStops).toBe(1);
  });

  it('explains a missing device, app config and uninstalled app', async () => {
    const { device: _device, ...withoutDevice } = ctx();
    const noDevice = new TvosDriver({}, withoutDevice, deps);
    await expect(noDevice.start()).rejects.toMatchObject({ code: 'TVOS_NO_DEVICE' });
    expect(() => new TvosDriver({}, ctx({ app: {} }), deps)).toThrow(/bundleId/);
    runner = new FakeRunner().on('get_app_container', { exitCode: 2 });
    deps.runner = runner;
    const notInstalled = new TvosDriver({}, ctx({ app: { bundleId: 'tv.toets.fixture' } }), deps);
    await expect(notInstalled.start()).rejects.toMatchObject({ code: 'TVOS_APP_NOT_INSTALLED' });
    expect(appiumStops).toBe(1);
  });
});

describe('capabilities and key mapping', () => {
  it('maps exactly the Siri Remote buttons and declares only what they back', () => {
    for (const [key, button] of Object.entries(REMOTE_BUTTONS)) {
      const cap = KEY_CAPABILITY[key as Key];
      expect(button, key).toBeTruthy();
      if (cap) expect(TVOS_CAPABILITIES.has(cap), `${key} needs ${cap}`).toBe(true);
    }
    for (const [key, cap] of Object.entries(KEY_CAPABILITY)) {
      if (cap && TVOS_CAPABILITIES.has(cap)) expect(REMOTE_BUTTONS[key as Key], key).toBeDefined();
    }
    for (const cap of [
      'key.media.discrete',
      'key.media.seek',
      'key.media.track',
      'key.color',
      'key.numeric',
      'key.channel',
      'key.menu',
      'key.info',
    ] as const) {
      expect(TVOS_CAPABILITIES.has(cap), cap).toBe(false);
    }
  });

  it('exports a DriverModule for the tvos platform', async () => {
    expect(tvosDriverModule.platform).toBe('tvos');
    expect(tvosDriverModule.createDeviceProvider?.({})).toMatchObject({
      acquire: expect.any(Function),
      dispose: expect.any(Function),
    });
  });
});
