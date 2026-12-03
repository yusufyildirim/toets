import {
  abortError,
  runProcess,
  spawnProcess,
  type SpawnProcessOptions,
  type SpawnedProcess,
} from '@toets/core';
import { androidError } from './errors.js';

/** Outcome of a finished command. A non-zero `exitCode` is an answer, not an exception. */
export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface RunOptions {
  /** Kill the command and throw `ANDROID_COMMAND_TIMEOUT` after this long. Default 60s. */
  readonly timeoutMs?: number;
  /** Written to stdin, which is then closed. */
  readonly input?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Kills the command and rejects with the abort reason when aborted (a stopped run). */
  readonly signal?: AbortSignal;
}

/**
 * Options of a long-running process (`spawnProcess` in `@toets/core`): output by line or to
 * a file, `keep` for warm emulators that outlive the worker, `signal` to stop it on abort.
 */
export type SpawnOptions = Pick<
  SpawnProcessOptions,
  'env' | 'onLine' | 'logFile' | 'keep' | 'signal'
>;

/** A long-running child process (logcat, screenrecord, emulator, Appium). */
export type { SpawnedProcess };

/**
 * Seam between the driver and the operating system. Every `adb`, `emulator`, `avdmanager` and
 * Appium invocation goes through one, so unit tests swap in a fake and nothing else changes.
 */
export interface CommandRunner {
  run(file: string, args: readonly string[], opts?: RunOptions): Promise<CommandResult>;
  spawn(file: string, args: readonly string[], opts?: SpawnOptions): SpawnedProcess;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * The real {@link CommandRunner}, on `runProcess` and `spawnProcess` from `@toets/core`: every
 * process runs in its own process group and dies with the worker.
 */
export const nodeCommandRunner: CommandRunner = {
  async run(file, args, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let res;
    try {
      res = await runProcess(file, args, {
        env: opts.env ?? process.env,
        timeoutMs,
        ...(opts.input === undefined ? {} : { input: opts.input }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (e) {
      if (opts.signal?.aborted) throw abortError(opts.signal);
      throw androidError(
        'ANDROID_COMMAND_FAILED',
        `Could not run ${file}: ${(e as Error).message}`,
        {
          hint: 'Check that the Android SDK is installed and `ANDROID_HOME` points to it.',
          cause: e,
        },
      );
    }
    if (res.timedOut) {
      throw androidError(
        'ANDROID_COMMAND_TIMEOUT',
        `\`${formatCommand(file, args)}\` did not finish within ${timeoutMs}ms.`,
        { hint: 'The device may be unresponsive. Check it with `adb devices`.' },
      );
    }
    return { stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode ?? -1 };
  },

  spawn(file, args, opts = {}) {
    return spawnProcess(file, args, opts);
  },
};

/** Renders a command for error messages. */
export function formatCommand(file: string, args: readonly string[]): string {
  return [file, ...args].map((a) => (/^[\w./:=@%+-]+$/.test(a) ? a : JSON.stringify(a))).join(' ');
}

/**
 * Quotes one argument for the device's `sh`. `adb shell` joins its arguments with spaces and
 * hands the result to a shell, so anything with spaces, quotes or `$` must be quoted.
 */
export function shellQuote(arg: string): string {
  if (arg !== '' && /^[\w./:=@%+,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}
