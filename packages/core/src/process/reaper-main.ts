/**
 * The process reaper (see `ProcessReaper`): started detached by a process that runs devices or
 * child processes, with a pipe from it on stdin and its pid as the only argument. It reads
 * tasks as JSON lines; when the pipe closes (its owner exited, however it exited), it does the
 * tasks still registered, then exits:
 *
 * 1. kills the process groups (`SIGTERM`, then `SIGKILL` after 2 s);
 * 2. runs commands, releases device locks and ends sessions, each bounded by its own time limit.
 *
 * Runs on plain Node from `dist/`, never imported.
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
import {
  disableProcessReaper,
  REAPER_NODE_OPTIONS,
  type ReaperMessage,
  type ReaperTask,
} from './reaper.js';
import { runProcess, signalProcessGroup } from './spawn.js';

/** Once its owner is gone, the reaper never runs longer than this. */
const MAX_RUN_MS = 10 * 60_000;
/** How long killed process groups get before `SIGKILL`. */
const KILL_GRACE_MS = 2_000;
/** How often the owner is checked, should the pipe stay open after it died. */
const OWNER_POLL_MS = 5_000;

disableProcessReaper();
const owner = Number(process.argv[2]);
// Commands run with the owner's environment, `NODE_OPTIONS` included (see `ProcessReaper`).
const { [REAPER_NODE_OPTIONS]: nodeOptions, ...ownerEnv } = process.env;
if (nodeOptions !== undefined) ownerEnv.NODE_OPTIONS = nodeOptions;
const tasks = new Map<number, ReaperTask>();
let reaping = false;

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
  const lines = (rest + chunk).split('\n');
  rest = lines.pop() ?? '';
  for (const line of lines) accept(line);
});
process.stdin.on('end', () => void reap('owner exited'));
process.stdin.on('error', () => void reap('pipe failed'));
const poll = setInterval(() => {
  if (!isProcessAlive(owner)) void reap('owner is gone');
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

async function reap(why: string): Promise<void> {
  if (reaping) return;
  reaping = true;
  clearInterval(poll);
  if (rest) accept(rest);
  setTimeout(() => process.exit(0), MAX_RUN_MS).unref();
  const pending = [...tasks.values()];
  log(`${why}: ${pending.length} task(s) left`);
  // The pipe closes as the owner exits; its locks are taken over only once it is really gone.
  const deadline = Date.now() + 5_000;
  while (isProcessAlive(owner) && Date.now() < deadline) await delay(50);

  await killGroups(pending.flatMap((t) => (t.kind === 'kill' ? [t.pid] : [])));
  await Promise.all(
    pending.filter((t) => t.kind === 'run' || t.kind === 'release-device').map(runTask),
  );
  // Sessions last: a released device whose session ended is stopped by its release already.
  await Promise.all(pending.filter((t) => t.kind === 'end-session-device').map(runTask));
  await Promise.all(pending.filter((t) => t.kind === 'end-session').map(runTask));
  log('done');
  process.exit(0);
}

async function killGroups(pids: readonly number[]): Promise<void> {
  if (!pids.length) return;
  for (const pid of pids) signalProcessGroup(pid, 'SIGTERM');
  const deadline = Date.now() + KILL_GRACE_MS;
  while (pids.some(isGroupAlive) && Date.now() < deadline) await delay(50);
  for (const pid of pids.filter(isGroupAlive)) signalProcessGroup(pid, 'SIGKILL');
  log(`killed ${pids.length} process group(s)`);
}

/** Whether any process of the group led by `pid` (or the process itself) is still running. */
function isGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return isProcessAlive(pid);
  }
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
