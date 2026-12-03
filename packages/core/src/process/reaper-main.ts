/**
 * The process reaper (see `ProcessReaper`): started detached by a process that runs devices or
 * child processes, with a pipe from it on stdin and its pid as the only argument. It reads
 * tasks as JSON lines; once its owner is gone (however it went) and everything it wrote is
 * read, it does the tasks still registered, then exits:
 *
 * 1. kills the process groups still running that are provably the ones its owner started
 *    (`SIGTERM`, then `SIGKILL` after 2 s);
 * 2. runs commands, releases device locks and ends sessions, each bounded by its own time limit.
 *
 * It acts on the end of the pipe, which comes only after every line the owner wrote: a task
 * the owner did itself and dropped is never done again. Should the pipe stay open after the
 * owner died (or fail), the owner is polled instead, and what is left on the pipe is read
 * first. Runs on plain Node from `dist/`, never imported.
 *
 * @packageDocumentation
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  endDeviceSession,
  endSessionDevice,
  releaseOrphanedLock,
  runStopCommand,
} from '../pool/pool.js';
import { isProcessAlive, toetsStateDir } from '../pool/state.js';
import { stopProcessGroups } from './groups.js';
import {
  disableProcessReaper,
  REAPER_NODE_OPTIONS,
  type ReaperMessage,
  type ReaperTask,
} from './reaper.js';
import { runProcess } from './spawn.js';

/** Once its owner is gone, the reaper never runs longer than this. */
const MAX_RUN_MS = 10 * 60_000;
/** How long killed process groups get before `SIGKILL`. */
const KILL_GRACE_MS = 2_000;
/** How often the owner is checked, should the pipe stay open after it died. */
const OWNER_POLL_MS = 2_000;
/** After the owner is found gone with the pipe still open: how long the pipe must be quiet. */
const QUIET_MS = 200;
const DRAIN_MAX_MS = 2_000;

disableProcessReaper();
const owner = Number(process.argv[2]);
// Commands run with the owner's environment, `NODE_OPTIONS` included (see `ProcessReaper`).
const { [REAPER_NODE_OPTIONS]: nodeOptions, ...ownerEnv } = process.env;
if (nodeOptions !== undefined) ownerEnv.NODE_OPTIONS = nodeOptions;
const tasks = new Map<number, ReaperTask>();
let reaping = false;
/** The last time the owner was known to be running: its groups were still its own then. */
let ownerSeenAt = Date.now();
let lastData = Date.now();

const logFile = process.env.TOETS_DEBUG
  ? join(toetsStateDir(), 'logs', `reaper-${process.pid}.log`)
  : undefined;
function log(message: string): void {
  if (!logFile) return;
  try {
    mkdirSync(join(logFile, '..'), { recursive: true });
    appendFileSync(logFile, `${new Date().toISOString()} [owner ${owner}] ${message}\n`);
  } catch {
    // Logging is best effort.
  }
}

let rest = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  // Data is written by the owner only: it was running when it wrote it.
  ownerSeenAt = lastData = Date.now();
  const lines = (rest + chunk).split('\n');
  rest = lines.pop() ?? '';
  for (const line of lines) accept(line);
});
// The end of the pipe: the owner is gone and every line it wrote was read.
process.stdin.on('end', () => void reap('owner exited'));
// A broken pipe says nothing about the owner: the poll below decides.
process.stdin.on('error', (e) => log(`pipe failed: ${e.message}`));
const poll = setInterval(() => {
  if (isProcessAlive(owner)) ownerSeenAt = Date.now();
  else void drainThenReap();
}, OWNER_POLL_MS);

function accept(line: string): void {
  if (!line.trim()) return;
  let message: ReaperMessage;
  try {
    message = JSON.parse(line) as ReaperMessage;
  } catch {
    return;
  }
  if (message.op === 'add') tasks.set(message.id, message.task);
  else if (message.op === 'done') tasks.delete(message.id);
}

/** The owner is gone but the pipe is open: reads what is left on it, then reaps. */
async function drainThenReap(): Promise<void> {
  if (reaping) return;
  clearInterval(poll);
  const deadline = Date.now() + DRAIN_MAX_MS;
  while (Date.now() - lastData < QUIET_MS && Date.now() < deadline) await delay(50);
  // Whatever the owner wrote is in the pipe already; the stream delivers it within a tick.
  await delay(QUIET_MS);
  await reap('owner is gone');
}

async function reap(why: string): Promise<void> {
  if (reaping) return;
  reaping = true;
  clearInterval(poll);
  if (rest) accept(rest);
  rest = '';
  process.stdin.pause();
  setTimeout(() => process.exit(0), MAX_RUN_MS).unref();
  const pending = [...tasks.values()];
  tasks.clear();
  log(`${why}: ${pending.length} task(s) left`);
  if (!pending.length) process.exit(0);
  // The pipe closes as the owner exits; its locks are taken over only once it is really gone.
  const deadline = Date.now() + 5_000;
  while (isProcessAlive(owner) && Date.now() < deadline) await delay(50);

  const groups = pending.flatMap((t) =>
    t.kind === 'kill' ? [{ pid: t.pid, startedAt: t.startedAt }] : [],
  );
  if (groups.length) {
    const gone = await stopProcessGroups(groups, {
      graceMs: KILL_GRACE_MS,
      aliveAt: ownerSeenAt,
    });
    log(`stopped ${groups.length} process group(s)${gone ? '' : ' (some may be left)'}`);
  }
  await Promise.all(
    pending.filter((t) => t.kind === 'run' || t.kind === 'release-device').map(runTask),
  );
  // Sessions last: a released device whose session ended is stopped by its release already.
  await Promise.all(pending.filter((t) => t.kind === 'end-session-device').map(runTask));
  await Promise.all(pending.filter((t) => t.kind === 'end-session').map(runTask));
  log('done');
  process.exit(0);
}

async function runTask(task: ReaperTask): Promise<void> {
  try {
    switch (task.kind) {
      case 'run': {
        const res = await runProcess(task.command, task.args ?? [], {
          env: { ...ownerEnv, ...task.env },
          ...(task.cwd ? { cwd: task.cwd } : {}),
          ...(task.shell ? { shell: true } : {}),
          timeoutMs: task.timeoutMs,
        });
        log(`ran ${task.command}: exit ${res.exitCode}${res.timedOut ? ' (timed out)' : ''}`);
        return;
      }
      case 'release-device':
        return await releaseOrphanedLock(task.stateDir, task.key, runStopCommand, log);
      case 'end-session-device':
        return await endSessionDevice(task.stateDir, task.id, task.key, runStopCommand, log);
      case 'end-session':
        return await endDeviceSession(task.id, {
          stateDir: task.stateDir,
          log,
          stopOrphansNow: true,
        });
      case 'kill':
        return;
    }
  } catch (e) {
    log(`${task.kind} failed: ${String(e)}`);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
