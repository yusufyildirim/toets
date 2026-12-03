import {
  formatCommand,
  shellQuote,
  type CommandResult,
  type CommandRunner,
  type RunOptions,
  type SpawnOptions,
  type SpawnedProcess,
} from './command.js';
import { ToetsError, packageDocsLink, sleep, throwIfAborted } from '@toets/core';
import { DOCS, androidError } from './errors.js';

/** An activity to start, with the intent action/category the launcher would use. */
export interface LaunchTarget {
  /** `package/.Activity` or `package/full.class.Name`. */
  readonly component: string;
  readonly action?: string;
  readonly category?: string;
}

/**
 * `adb` bound to one device serial. Thin and explicit: one method per device operation the
 * driver needs, each failing with a `ToetsError` that names the command and its output.
 */
export class Adb {
  constructor(
    readonly runner: CommandRunner,
    readonly adbPath: string,
    readonly serial: string,
    readonly env: NodeJS.ProcessEnv = process.env,
    /** Aborts every command of this `Adb` (see {@link withSignal}). */
    readonly signal?: AbortSignal,
  ) {}

  /**
   * The same device, with every command aborted (killed, rejecting with the abort reason) when
   * `signal` aborts: for a start that a stopped run must end at once.
   */
  withSignal(signal: AbortSignal | undefined): Adb {
    if (!signal) return this;
    const both = this.signal ? AbortSignal.any([this.signal, signal]) : signal;
    return new Adb(this.runner, this.adbPath, this.serial, this.env, both);
  }

  /** Runs `adb -s <serial> ...args` and returns the raw result. */
  run(args: readonly string[], opts: Omit<RunOptions, 'env'> = {}): Promise<CommandResult> {
    const signals = [this.signal, opts.signal].filter((s): s is AbortSignal => s !== undefined);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    return this.runner.run(this.adbPath, ['-s', this.serial, ...args], {
      ...opts,
      env: this.env,
      ...(signal ? { signal } : {}),
    });
  }

  /** Runs `adb -s <serial> ...args`, throws on a non-zero exit, returns stdout. */
  async exec(args: readonly string[], opts: Omit<RunOptions, 'env'> = {}): Promise<string> {
    const res = await this.run(args, opts);
    if (res.exitCode !== 0) {
      throw androidError(
        'ANDROID_COMMAND_FAILED',
        `\`${formatCommand('adb', ['-s', this.serial, ...args])}\` failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
        { hint: `Check that ${this.serial} is online (\`adb devices\`).`, docs: DOCS.devices },
      );
    }
    return res.stdout;
  }

  /** Runs a command in the device shell; each argument is quoted for `sh`. */
  shell(command: readonly string[], opts: Omit<RunOptions, 'env'> = {}): Promise<string> {
    return this.exec(['shell', command.map(shellQuote).join(' ')], opts);
  }

  /** Starts a long-running `adb -s <serial> ...args` process. */
  spawn(args: readonly string[], opts: Omit<SpawnOptions, 'env'> = {}): SpawnedProcess {
    return this.runner.spawn(this.adbPath, ['-s', this.serial, ...args], {
      ...opts,
      env: this.env,
    });
  }

  async getProp(name: string): Promise<string> {
    return (await this.shell(['getprop', name])).trim();
  }

  async sdkVersion(): Promise<number> {
    return Number(await this.getProp('ro.build.version.sdk'));
  }

  /**
   * Waits until the device is online, Android finished booting, and system_server is live.
   * Rejects with the abort reason as soon as `signal` aborts.
   */
  async waitForBoot(timeoutMs: number, pollMs = 1000, abort?: AbortSignal): Promise<void> {
    const signal = abort ?? this.signal;
    const deadline = Date.now() + timeoutMs;
    let last = 'offline';
    const probe = (args: readonly string[]) =>
      this.run(args, { timeoutMs: 10_000, ...(signal ? { signal } : {}) }).catch(() => {
        throwIfAborted(signal);
        return null;
      });
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      const state = await probe(['get-state']);
      if (state?.exitCode === 0 && state.stdout.trim() === 'device') {
        last = 'booting';
        const booted = await probe(['shell', 'getprop sys.boot_completed']);
        if (booted?.exitCode === 0 && booted.stdout.trim() === '1') {
          last = 'waiting for system_server';
          // sys.boot_completed stays 1 even if system_server crashes and restarts; confirm the
          // activity manager service is actually registered before declaring the device ready.
          const activity = await probe(['shell', 'service check activity']);
          if (
            activity?.exitCode === 0 &&
            activity.stdout.includes('found') &&
            !activity.stdout.includes('not found')
          ) {
            return;
          }
        }
      }
      await sleep(pollMs, signal);
    }
    throw androidError(
      'ANDROID_DEVICE_NOT_READY',
      `${this.serial} did not finish booting within ${timeoutMs}ms (last state: ${last}).`,
      {
        hint: 'Check the device with `adb devices`; cold boots of TV images can take minutes.',
        docs: DOCS.devices,
      },
    );
  }

  async install(apkPath: string, signal?: AbortSignal): Promise<void> {
    const out = await this.exec(['install', '-r', '-t', '-g', apkPath], {
      timeoutMs: 300_000,
      ...(signal ? { signal } : {}),
    });
    if (!/Success/.test(out)) {
      throw androidError('ANDROID_COMMAND_FAILED', `Installing ${apkPath} failed: ${out.trim()}`, {
        hint: 'Check that the APK is built for this device ABI and API level.',
        docs: DOCS.setup,
      });
    }
  }

  /**
   * What identifies the current install of `pkg`: its code path (a fresh random directory per
   * install on recent Android) and last update time. `null` when it is not installed.
   */
  async installIdentity(pkg: string): Promise<string | null> {
    const out = await this.shell(['dumpsys', 'package', pkg], { timeoutMs: 30_000 });
    const at = out.indexOf(`Package [${pkg}]`);
    if (at < 0) return null;
    const block = out.slice(at);
    const codePath = /codePath=(\S+)/.exec(block)?.[1];
    const updated = /lastUpdateTime=([^\r\n]+)/.exec(block)?.[1]?.trim();
    return codePath && updated ? `${codePath}@${updated}` : null;
  }

  async isInstalled(pkg: string): Promise<boolean> {
    const res = await this.run(['shell', `pm path ${shellQuote(pkg)}`]);
    return res.exitCode === 0 && res.stdout.includes('package:');
  }

  /** The Linux uid of a package (used to attribute log lines to the app). */
  async appUid(pkg: string): Promise<number | null> {
    const out = await this.shell(['pm', 'list', 'packages', '-U', pkg]).catch(() => '');
    for (const line of out.split('\n')) {
      const m = /^package:(\S+) uid:(\d+)/.exec(line.trim());
      if (m && m[1] === pkg) return Number(m[2]);
    }
    return null;
  }

  /** The activity a TV launcher (then a phone launcher) would start for `pkg`. */
  async resolveLauncher(pkg: string): Promise<LaunchTarget | null> {
    for (const category of [
      'android.intent.category.LEANBACK_LAUNCHER',
      'android.intent.category.LAUNCHER',
    ]) {
      const out = await this.shell([
        'cmd',
        'package',
        'resolve-activity',
        '--brief',
        '-a',
        'android.intent.action.MAIN',
        '-c',
        category,
        pkg,
      ]).catch(() => '');
      const component = out
        .trim()
        .split('\n')
        .map((l) => l.trim())
        .reverse()
        .find((l) => l.startsWith(`${pkg}/`));
      if (component) return { component, action: 'android.intent.action.MAIN', category };
    }
    return null;
  }

  async forceStop(pkg: string): Promise<void> {
    await this.shell(['am', 'force-stop', pkg]);
  }

  async clearData(pkg: string): Promise<void> {
    const out = await this.shell(['pm', 'clear', pkg]);
    if (!out.includes('Success')) {
      throw androidError('ANDROID_COMMAND_FAILED', `\`pm clear ${pkg}\` failed: ${out.trim()}`, {
        hint: 'Check that the package is installed on the device.',
      });
    }
  }

  /**
   * Starts an activity with string extras and waits until it is drawn (`am start -W`). `am`
   * exits 0 even when it fails, so its output is checked.
   */
  /**
   * Starts `target` with string extras. With `bringToFront`, an already running task is brought
   * to the front as it is (what the launcher does), which `am` reports as "Activity not started".
   */
  async startActivity(
    target: LaunchTarget,
    extras: Readonly<Record<string, string>> = {},
    opts: { readonly bringToFront?: boolean } = {},
  ): Promise<void> {
    const args = ['am', 'start', '-W', '-n', target.component];
    if (target.action) args.push('-a', target.action);
    if (target.category) args.push('-c', target.category);
    for (const [k, v] of Object.entries(extras)) args.push('--es', k, v);
    const out = await this.shell(args, { timeoutMs: 120_000 });
    const notStarted = opts.bringToFront
      ? /^Error|^Exception/
      : /^(Error|Exception|Warning: Activity not started)/;
    const errors = out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => notStarted.test(l));
    if (errors.length > 0 || !/Status: ok|Complete/.test(out)) {
      throw androidError(
        'ANDROID_LAUNCH_FAILED',
        `Launching ${target.component} failed: ${errors.length ? errors.join(' ') : out.trim()}`,
        {
          hint: 'Check `app.package` / `app.activity` and that the activity is exported.',
          docs: DOCS.setup,
        },
      );
    }
  }

  /**
   * Starts an implicit intent (`am start -W <intentArgs>`) and waits until it is handled. The OS
   * resolves the activity from the app's intent filters (`intentArgs` limit it to `pkg`). An
   * intent delivered to a running instance (`onNewIntent`) counts as started. `description`
   * names the intent in errors.
   */
  async startIntent(
    intentArgs: readonly string[],
    pkg: string,
    description: string,
  ): Promise<void> {
    const command = ['am', 'start', '-W', ...intentArgs];
    const res = await this.run(['shell', command.map(shellQuote).join(' ')], {
      timeoutMs: 120_000,
    });
    // `am` reports on stdout or stderr depending on the API level and adb shell protocol.
    const out = `${res.stdout}\n${res.stderr}`;
    const lines = out.split('\n').map((l) => l.trim());
    if (lines.some((l) => /unable to resolve Intent|No Activity found/i.test(l))) {
      throw new ToetsError(
        'DEEPLINK_UNHANDLED',
        `No activity of ${pkg} handles the deep link ${description}.`,
        {
          hint: `Check the intent filters in the app's AndroidManifest.xml: the action, category DEFAULT (and BROWSABLE for links) and the <data> scheme, host and path must match. Translate the link with \`app.androidTV.deepLink\` when this platform's form differs.`,
          docs: packageDocsLink('core', 'deep-links'),
        },
      );
    }
    const errors = lines.filter((l) => /^(Error|Exception|java\.lang\.\w+Exception)/.test(l));
    if (
      res.exitCode !== 0 ||
      errors.length > 0 ||
      !/Status: ok|Complete|Warning: Activity not started/.test(out)
    ) {
      throw androidError(
        'ANDROID_LAUNCH_FAILED',
        `Starting the deep link ${description} failed: ${errors.length ? errors.join(' ') : out.trim() || `exit ${res.exitCode}`}`,
        {
          hint: 'Check that the activity handling the link is exported and starts without crashing (logcat).',
          docs: DOCS.setup,
        },
      );
    }
  }

  /** Makes `localhost:<port>` on the device reach `localhost:<port>` on the host. */
  async reverse(port: number): Promise<void> {
    await this.exec(['reverse', `tcp:${port}`, `tcp:${port}`]);
  }

  /** Removes a port reverse. Resolves whether it is gone (removed, or there was none). */
  async removeReverse(port: number): Promise<boolean> {
    const res = await this.run(['reverse', '--remove', `tcp:${port}`]);
    return res.exitCode === 0 || /not found/i.test(res.stderr + res.stdout);
  }

  async push(local: string, remote: string): Promise<void> {
    await this.exec(['push', local, remote], { timeoutMs: 120_000 });
  }

  async pull(remote: string, local: string): Promise<void> {
    await this.exec(['pull', remote, local], { timeoutMs: 300_000 });
  }

  /** Sends an emulator console command (`adb emu ...`). Emulators only. */
  async emu(args: readonly string[], timeoutMs = 120_000): Promise<string> {
    const out = await this.exec(['emu', ...args], { timeoutMs });
    if (/^KO/m.test(out)) {
      throw androidError(
        'ANDROID_COMMAND_FAILED',
        `Emulator console \`${args.join(' ')}\` failed: ${out.trim()}`,
      );
    }
    return out;
  }
}
