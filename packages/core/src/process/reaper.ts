import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What the process reaper does once its owner is gone. Tasks are registered while the owner
 * runs and dropped once the owner did them itself; whatever is left when the owner exits (a
 * hard kill, a force exit after a teardown timeout, a crash) the reaper does. A task the owner
 * dropped is never done again: the reaper reads everything the owner wrote before it acts.
 */
export type ReaperTask =
  /**
   * Kill a process group still running, if it is provably the one started (its leader's pid
   * and start time, see `stopProcessGroups`).
   */
  | { readonly kind: 'kill'; readonly pid: number; readonly startedAt: number }
  /** Run a command, e.g. a `command` provider's release. */
  | {
      readonly kind: 'run';
      readonly command: string;
      readonly args?: readonly string[];
      readonly shell?: boolean;
      /** Added to the reaper's environment (the owner's, as it was when the reaper started). */
      readonly env?: Readonly<Record<string, string>>;
      readonly cwd?: string;
      readonly timeoutMs: number;
    }
  /** Release a device lock the owner held: keep the device or stop it, as its policy says. */
  | { readonly kind: 'release-device'; readonly stateDir: string; readonly key: string }
  /** End a device session the owner opened (its global teardown never ran). */
  | { readonly kind: 'end-session'; readonly stateDir: string; readonly id: string }
  /** Stop an orphan device at the end of a session, off the runner's clock. */
  | {
      readonly kind: 'end-session-device';
      readonly stateDir: string;
      readonly id: string;
      readonly key: string;
    };

/** A registered task; `done()` drops it (the owner did it). Safe to call twice. */
export interface ReaperHandle {
  done(): void;
}

/** One line of the reaper protocol (JSON per line on the reaper's stdin). */
export type ReaperMessage =
  | { readonly op: 'add'; readonly id: number; readonly task: ReaperTask }
  | { readonly op: 'done'; readonly id: number };

/**
 * The client side of a process reaper: a detached process (`reaper-main`) holding a pipe from
 * this one. When this process is gone, however it went, the pipe closes and the reaper does
 * the tasks still registered. Started on first use; never keeps this process alive.
 */
export class ProcessReaper {
  private child: ChildProcess | undefined;
  private stdin: Socket | undefined;
  private failed = false;
  private nextId = 1;

  /** `script`: the reaper entry; `null` turns this reaper off (the reaper process itself). */
  constructor(private readonly script: string | null | undefined = reaperScript()) {
    if (script === null) this.failed = true;
  }

  /** Registers `task`. Without a reaper (it could not start), the handle does nothing. */
  track(task: ReaperTask): ReaperHandle {
    const id = this.nextId++;
    if (!this.send({ op: 'add', id, task })) return { done() {} };
    let open = true;
    return {
      done: () => {
        if (!open) return;
        open = false;
        this.send({ op: 'done', id });
      },
    };
  }

  /** The reaper's pid, once started. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  private send(message: ReaperMessage): boolean {
    const stdin = this.start();
    if (!stdin || stdin.destroyed) return false;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private start(): Socket | undefined {
    if (this.stdin || this.failed) return this.stdin;
    if (!this.script) {
      this.failed = true;
      debug('the process reaper is not built (run `pnpm build`); hard kills may leak processes');
      return undefined;
    }
    try {
      const child = spawn(process.execPath, [this.script, String(process.pid)], {
        // Its own group: a Ctrl+C in the terminal must not stop it before its owner.
        detached: process.platform !== 'win32',
        // Never this process's output: it may be a pipe that closes with this process.
        stdio: ['pipe', 'ignore', 'ignore'],
        env: reaperEnv(process.env),
      });
      child.on('error', (e) => {
        this.failed = true;
        this.stdin = undefined;
        debug(`the process reaper did not start: ${e.message}`);
      });
      // It only exits once this process is gone; earlier, it failed.
      child.on('exit', (code) => {
        this.failed = true;
        this.stdin = undefined;
        debug(`the process reaper exited early (code ${code}); hard kills may leak processes`);
      });
      const stdin = child.stdin as Socket;
      stdin.on('error', () => {});
      // Neither the process nor the pipe keeps this process alive.
      child.unref();
      stdin.unref();
      this.child = child;
      this.stdin = stdin;
      return stdin;
    } catch (e) {
      this.failed = true;
      debug(`the process reaper did not start: ${(e as Error).message}`);
      return undefined;
    }
  }
}

/**
 * Carries `NODE_OPTIONS` aside, so the reaper's own Node does not get them (an inspector port,
 * a loader or custom conditions could keep it from starting); commands it runs get them back.
 */
export const REAPER_NODE_OPTIONS = 'TOETS_REAPER_NODE_OPTIONS';

function reaperEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { NODE_OPTIONS, ...rest } = env;
  return NODE_OPTIONS === undefined ? rest : { ...rest, [REAPER_NODE_OPTIONS]: NODE_OPTIONS };
}

let shared: ProcessReaper | undefined;

/** This process's reaper (one per process, started on first use). */
export function processReaper(): ProcessReaper {
  shared ??= new ProcessReaper();
  return shared;
}

/** Turns this process's reaper off: the reaper process itself must not start one. */
export function disableProcessReaper(): void {
  shared = new ProcessReaper(null);
}

/**
 * Path of the built reaper entry, `dist/process/reaper-main.js` of `@toets/core`: from the
 * sources too, since the reaper runs on plain Node. `undefined` when it is not built.
 */
export function reaperScript(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const manifest = join(dir, 'package.json');
    if (existsSync(manifest)) {
      try {
        const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string };
        if (name === '@toets/core') {
          const script = join(dir, 'dist', 'process', 'reaper-main.js');
          return existsSync(script) ? script : undefined;
        }
      } catch {
        // not ours
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function debug(message: string): void {
  if (process.env.TOETS_DEBUG) process.stderr.write(`[toets] ${message}\n`);
}
