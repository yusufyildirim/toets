import {
  abortError,
  runProcess,
  spawnProcess,
  type SpawnedProcess,
  type SpawnProcessOptions,
} from '@toets/core';

export type { SpawnedProcess } from '@toets/core';

/** Result of a finished command. Non-zero exit codes are returned, never thrown. */
export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface RunOptions {
  /** Kill the command (with its process group) after this long. Default: no timeout. */
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Kills the command and rejects with the abort reason when aborted. */
  readonly signal?: AbortSignal;
}

/** Options of a long-running process: its output line by line, and an abort signal. */
export type SpawnOptions = Pick<SpawnProcessOptions, 'env' | 'onLine' | 'signal'>;

/**
 * Runs host tools (`xcrun simctl`, `xcodebuild`, `plutil`). Injected everywhere so device
 * orchestration is unit tested with a fake runner instead of real simulators. The real one
 * runs everything through the core process layer: own process group, stopped with its owner.
 */
export interface CommandRunner {
  run(command: string, args: readonly string[], opts?: RunOptions): Promise<CommandResult>;
  /** Starts a long-running process (log streams, screen recording). */
  spawn(command: string, args: readonly string[], opts?: SpawnOptions): SpawnedProcess;
}

/** The real runner, backed by the core process layer. */
export const defaultRunner: CommandRunner = {
  async run(command, args, opts = {}) {
    const res = await runProcess(command, args, {
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }).catch((e: unknown) => {
      throw opts.signal?.aborted ? abortError(opts.signal) : e;
    });
    return {
      stdout: res.stdout,
      stderr: res.timedOut
        ? `${res.stderr}\n[toets] killed after ${opts.timeoutMs}ms timeout`
        : res.stderr,
      exitCode: res.exitCode ?? (res.signal ? 128 : 1),
    };
  },
  spawn(command, args, opts = {}) {
    return spawnProcess(command, args, opts);
  },
};

/**
 * `runner` with `signal` added to every call it makes (runs and spawns), so a start that is
 * stopped ends the host tools it runs at once.
 */
export function withSignal(runner: CommandRunner, signal: AbortSignal | undefined): CommandRunner {
  if (!signal) return runner;
  const both = (own: AbortSignal | undefined) => (own ? AbortSignal.any([own, signal]) : signal);
  return {
    run: (command, args, opts = {}) =>
      runner.run(command, args, { ...opts, signal: both(opts.signal) }),
    spawn: (command, args, opts = {}) =>
      runner.spawn(command, args, { ...opts, signal: both(opts.signal) }),
  };
}

/** Last `lines` lines of a command's output, for error messages. */
export function tail(text: string, lines = 20): string {
  return text.trimEnd().split('\n').slice(-lines).join('\n');
}
