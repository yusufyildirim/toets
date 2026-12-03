import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, createWriteStream, mkdirSync, openSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import type { Readable } from 'node:stream';
import { abortError } from './abort.js';
import type { ProcessGroupRef } from './groups.js';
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
 * Only processes that are provably ours are ever signalled. A child is signalled (with its
 * group) only while Node has not reaped it: until then its pid, and so its group, can not be
 * anyone else's. Once it exited it is never signalled again, nor is anything outlived by it
 * signalled by pid alone: whoever stops a group toets no longer supervises (a warm device,
 * the process reaper) checks it against the process table first (`stopProcessGroups`). Shared
 * host daemons leave the group of the command that started them (the adb server calls
 * `setsid`; CoreSimulatorService belongs to launchd), so they are never signalled either.
 */

const isWindows = process.platform === 'win32';
/** How long output may keep flowing after a process exited (a grandchild holding the pipe). */
const OUTPUT_GRACE_MS = 1_000;
/** How long a process gets to exit after `SIGKILL`. */
const KILL_WAIT_MS = 2_000;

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
   * To keep a process only once it is known to others (a device in the registry), start it
   * without `keep` and call {@link SpawnedProcess.keep} then.
   */
  readonly keep?: boolean;
  /** Stops the process (with its group) when aborted. */
  readonly signal?: AbortSignal;
}

/** A long-running child process (Appium, a log stream, a screen recorder, an emulator). */
export interface SpawnedProcess {
  readonly pid: number | undefined;
  /**
   * The process group it leads, for whoever stops it once this process no longer supervises
   * it (`stopProcessGroups`). `undefined` when it could not start.
   */
  readonly group: ProcessGroupRef | undefined;
  /**
   * Resolves with the exit code (`null` when killed by a signal, `-1` when it could not
   * start). Never rejects.
   */
  readonly exited: Promise<number | null>;
  /** Signals the process group. Does nothing once the process exited. */
  kill(signal?: NodeJS.Signals): void;
  /**
   * Stops the process group: `signal` (default `SIGTERM`), then `SIGKILL` after `graceMs`
   * (default 3000). Resolves whether the process exited, at most about `graceMs` + 2 s later
   * (2 s for `SIGKILL`). Never rejects. Calls do not wait for each other: a `SIGKILL` stop
   * escalates one still waiting on `SIGTERM`.
   */
  stop(opts?: { readonly signal?: NodeJS.Signals; readonly graceMs?: number }): Promise<boolean>;
  /**
   * Lets the process outlive this one from now on, as `keep` would have: it is no longer
   * stopped on exit nor by the process reaper. For a device once it is in the registry, which
   * stops it from then on. Throws for a process whose output is piped (`onLine`).
   */
  keep(): void;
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
  if (opts.logFile) mkdirSync(dirname(opts.logFile), { recursive: true });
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
    // A log that can not be written (a full disk) never takes the process down.
    log?.on('error', () => {});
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
  return supervise(child, { keep: opts.keep === true, piped, signal: opts.signal, log });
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
    readonly piped: boolean;
    readonly signal: AbortSignal | undefined;
    readonly log?: WriteStream | undefined;
  },
): SpawnedProcess {
  const pid = child.pid;
  const group = pid === undefined ? undefined : { pid, startedAt: Date.now() };
  // Not reaped yet: its pid (and group) is still ours. Node sets these as it reaps it.
  const unreaped = () => pid !== undefined && child.exitCode === null && child.signalCode === null;
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (!unreaped()) return;
    try {
      if (isWindows) child.kill(signal);
      else process.kill(-pid!, signal);
    } catch {
      // Exited meanwhile.
    }
  };
  let tracked = opts.keep || !group ? undefined : track(group, signalGroup);
  if (opts.keep) child.unref();
  const untrack = () => {
    tracked?.done();
    tracked = undefined;
  };

  const exited = new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      untrack();
      opts.signal?.removeEventListener('abort', onAbort);
      opts.log?.end();
      resolve(code);
    };
    child.once('error', () => finish(-1));
    child.once('exit', (code) => {
      // Reaped: its pid may be anyone's from now on, so it is never signalled again.
      untrack();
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

  const stop: SpawnedProcess['stop'] = async ({ signal = 'SIGTERM', graceMs = 3_000 } = {}) => {
    if (!unreaped()) return true;
    signalGroup(signal);
    if (signal !== 'SIGKILL' && (await settlesWithin(exited, graceMs))) return true;
    signalGroup('SIGKILL');
    return settlesWithin(exited, KILL_WAIT_MS);
  };

  const onAbort = () => void stop({ graceMs: 1_000 });
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  return {
    pid,
    group,
    exited,
    kill: signalGroup,
    stop,
    keep() {
      if (opts.piped) {
        throw new TypeError('spawnProcess: a process with piped output (onLine) can not be kept.');
      }
      untrack();
      child.unref();
    },
  };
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
    const proc = supervise(child, { keep: false, piped: true, signal: opts.signal });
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

/** How to kill the live process groups this process started (not `keep` ones). */
const live = new Set<(signal: NodeJS.Signals) => void>();
let exitHook = false;

/**
 * Registers a started process group until its leader exits: killed by the exit hook on a
 * normal exit and by the process reaper after a hard kill.
 */
function track(group: ProcessGroupRef, signal: (signal: NodeJS.Signals) => void): ReaperHandle {
  if (!exitHook) {
    exitHook = true;
    process.once('exit', () => {
      for (const kill of live) kill('SIGKILL');
    });
  }
  live.add(signal);
  const reaped = processReaper().track({
    kind: 'kill',
    pid: group.pid,
    startedAt: group.startedAt,
  });
  return {
    done() {
      live.delete(signal);
      reaped.done();
    },
  };
}
