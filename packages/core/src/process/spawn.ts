import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, createWriteStream, openSync, type WriteStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { abortError } from './abort.js';
import { processReaper, type ReaperHandle } from './reaper.js';

/**
 * Every process toets starts goes through here, so they all behave the same:
 *
 * - Each runs in its own process group (POSIX), and is stopped with its group: `sh -c`
 *   grandchildren, Appium's and `xcodebuild`'s helpers and an emulator's qemu go with it.
 * - Each is stopped when the process that started it exits, however it exits: an exit hook
 *   kills them on a normal exit, and the process reaper (a small detached process that notices
 *   when its owner is gone) kills them after a hard kill. Only `keep` processes (warm devices)
 *   outlive their owner.
 * - Waits are bounded and abortable, and no timer outlives what it waits for.
 *
 * Shared host daemons are never signalled: they leave the group of the command that started
 * them (the adb server calls `setsid`; CoreSimulatorService belongs to launchd), and a group
 * is only signalled while its leader is still ours.
 */

const isWindows = process.platform === 'win32';
/** How long output may keep flowing after a process exited (a grandchild holding the pipe). */
const OUTPUT_GRACE_MS = 1_000;

/**
 * Signals a process group led by `pid` (what {@link spawnProcess} starts), else the process
 * alone. Resolves whether a signal was sent. Never throws.
 */
export function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  if (!isWindows) {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EPERM') return false;
      // ESRCH: not a group leader; signal the process.
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export interface SpawnProcessOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** Receives stdout and stderr line by line. */
  readonly onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /**
   * Writes stdout and stderr to this file. Without `onLine` the file is the process's own
   * output, started empty (nothing is piped through this process); with `onLine` it is
   * appended to.
   */
  readonly logFile?: string;
  /**
   * The process outlives this one: it is not stopped on exit nor by the process reaper (a warm
   * device). Its output must go to `logFile` or nowhere: a pipe would die with this process.
   */
  readonly keep?: boolean;
  /** Stops the process (with its group) when aborted. */
  readonly signal?: AbortSignal;
}

/** A long-running child process (Appium, a log stream, a screen recorder, an emulator). */
export interface SpawnedProcess {
  readonly pid: number | undefined;
  /**
   * Resolves with the exit code (`null` when killed by a signal, `-1` when it could not
   * start). Never rejects.
   */
  readonly exited: Promise<number | null>;
  /** Signals the process group. Does nothing once the process exited. */
  kill(signal?: NodeJS.Signals): void;
  /**
   * Stops the process group: `signal` (default `SIGTERM`), then `SIGKILL` after `graceMs`
   * (default 3000). Resolves whether the process exited, at most about `graceMs` + 2 s later.
   * Never rejects; safe to call again.
   */
  stop(opts?: { readonly signal?: NodeJS.Signals; readonly graceMs?: number }): Promise<boolean>;
}

/** Starts a long-running process in its own process group (see the module docs). */
export function spawnProcess(
  command: string,
  args: readonly string[],
  opts: SpawnProcessOptions = {},
): SpawnedProcess {
  const piped = opts.onLine !== undefined;
  if (opts.keep && piped) {
    throw new TypeError('spawnProcess: a `keep` process can not pipe its output (onLine).');
  }
  let child: ChildProcess;
  let log: WriteStream | undefined;
  if (opts.logFile && !piped) {
    const fd = openSync(opts.logFile, 'w');
    try {
      child = spawn(command, [...args], {
        env: opts.env ?? process.env,
        cwd: opts.cwd,
        stdio: ['ignore', fd, fd],
        detached: !isWindows,
      });
    } finally {
      // The child has its own copy of the descriptor.
      closeSync(fd);
    }
  } else {
    log = opts.logFile ? createWriteStream(opts.logFile, { flags: 'a' }) : undefined;
    child = spawn(command, [...args], {
      env: opts.env ?? process.env,
      cwd: opts.cwd,
      stdio: ['ignore', piped ? 'pipe' : 'ignore', piped ? 'pipe' : 'ignore'],
      detached: !isWindows,
    });
    if (piped) {
      for (const stream of ['stdout', 'stderr'] as const) {
        const source = child[stream]!;
        if (log) source.pipe(log, { end: false });
        splitLines(source, (line) => opts.onLine!(line, stream));
      }
    }
  }
  return supervise(child, { keep: opts.keep === true, signal: opts.signal, log });
}

/** Feeds `onLine` with every line of `source`. */
function splitLines(source: Readable, onLine: (line: string) => void): void {
  let rest = '';
  source.setEncoding('utf8');
  source.on('data', (chunk: string) => {
    const lines = (rest + chunk).split(/\r?\n/);
    rest = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  });
  source.on('end', () => {
    if (rest) onLine(rest);
    rest = '';
  });
}

/**
 * Tracks a started child: exit guards, abort, the exit hook and the reaper. Resolves `exited`
 * on exit, once its output is drained (bounded: a grandchild holding the pipe does not hold
 * it up).
 */
function supervise(
  child: ChildProcess,
  opts: {
    readonly keep: boolean;
    readonly signal: AbortSignal | undefined;
    readonly log?: WriteStream | undefined;
  },
): SpawnedProcess {
  const pid = child.pid;
  let done = false;
  const alive = () => !done && child.exitCode === null && child.signalCode === null;
  const tracked = opts.keep || pid === undefined ? undefined : track(pid);
  if (opts.keep) child.unref();

  const exited = new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      done = true;
      tracked?.done();
      opts.signal?.removeEventListener('abort', onAbort);
      opts.log?.end();
      resolve(code);
    };
    child.once('error', () => finish(-1));
    child.once('exit', (code) => {
      // Output still buffered arrives before `close`; a grandchild holding the pipe open must
      // not hold this up.
      const streams = [child.stdout, child.stderr].filter((s): s is Readable => s !== null);
      if (!streams.length) return finish(code);
      const timer = setTimeout(() => {
        for (const s of streams) s.destroy();
        finish(code);
      }, OUTPUT_GRACE_MS);
      child.once('close', () => {
        clearTimeout(timer);
        finish(code);
      });
    });
  });

  const kill = (signal: NodeJS.Signals = 'SIGTERM') => {
    if (alive()) signalProcessGroup(pid, signal);
  };
  let stopping: Promise<boolean> | undefined;
  const stop: SpawnedProcess['stop'] = (o = {}) =>
    (stopping ??= (async () => {
      if (!alive()) return true;
      signalProcessGroup(pid, o.signal ?? 'SIGTERM');
      if (await settlesWithin(exited, o.graceMs ?? 3_000)) return true;
      signalProcessGroup(pid, 'SIGKILL');
      return settlesWithin(exited, 2_000);
    })());

  const onAbort = () => void stop({ graceMs: 1_000 });
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  return { pid, exited, kill, stop };
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface RunProcessOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** Written to stdin, which is then closed. Default: stdin is closed at once. */
  readonly input?: string;
  /** Kills the process group after this long; the result then has `timedOut`. Default: none. */
  readonly timeoutMs?: number;
  /** Kills the process group and rejects with the abort reason when aborted. */
  readonly signal?: AbortSignal;
  /** Runs `command` in the system shell (`/bin/sh -c`, `cmd.exe` on Windows); `args` must be empty. */
  readonly shell?: boolean;
}

/** Outcome of a finished command. A non-zero `exitCode` is an answer, not an exception. */
export interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  /** `null` when the process was killed by a signal (a timeout). */
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Killed after `timeoutMs`. */
  readonly timedOut: boolean;
}

/**
 * Runs a command to completion in its own process group and collects its output. A timeout
 * kills the whole group and resolves with `timedOut`; an abort kills it and rejects with the
 * abort reason; a command that can not start rejects with the spawn error.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  opts: RunProcessOptions = {},
): Promise<ProcessResult> {
  if (opts.signal?.aborted) return Promise.reject(abortError(opts.signal));
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: opts.env ?? process.env,
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !isWindows,
      shell: opts.shell ?? false,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on('data', (b: Buffer) => out.push(b));
    child.stderr!.on('data', (b: Buffer) => err.push(b));
    // A command that exits without reading its input closes the pipe under us.
    child.stdin!.on('error', () => {});
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();

    let timedOut = false;
    let spawnError: Error | undefined;
    child.once('error', (e) => (spawnError = e));
    const proc = supervise(child, { keep: false, signal: opts.signal });
    const timer =
      opts.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            proc.kill('SIGKILL');
          }, opts.timeoutMs);
    void proc.exited.then((code) => {
      clearTimeout(timer);
      if (opts.signal?.aborted) return reject(abortError(opts.signal));
      if (spawnError) return reject(spawnError);
      resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        exitCode: code,
        signal: child.signalCode,
        timedOut,
      });
    });
  });
}

/** Live process groups this process started (not `keep` ones), by leader pid. */
const live = new Set<number>();
let exitHook = false;

/**
 * Registers a started process group: killed by the exit hook on a normal exit and by the
 * process reaper after a hard kill, until it exits.
 */
function track(pid: number): ReaperHandle {
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => {
      for (const group of live) signalProcessGroup(group, 'SIGKILL');
    });
  }
  live.add(pid);
  const reaped = processReaper().track({ kind: 'kill', pid });
  return {
    done() {
      live.delete(pid);
      reaped.done();
    },
  };
}
