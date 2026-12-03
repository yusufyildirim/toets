import { runProcess } from './spawn.js';

/**
 * Signalling a process toets no longer supervises (a warm emulator recorded by another worker,
 * the groups the process reaper kills after its owner died) is only safe once it is proven to
 * be the same process: a pid is reused once its process is gone. A process group is named by
 * its leader's pid and start time, and every signal sent to it is checked against the process
 * table first. While toets supervises a child itself, its pid can not be reused (it is ours
 * until Node reaps it), so `spawnProcess` signals it without this check.
 */

/** A process group toets started: its leader's pid, and when it started (ms since the epoch). */
export interface ProcessGroupRef {
  readonly pid: number;
  /** Taken right after the spawn: never earlier than the leader really started. */
  readonly startedAt: number;
}

/** One running process, as `ps` lists it. */
export interface ProcessEntry {
  readonly pid: number;
  readonly pgid: number;
  /**
   * When it started, never earlier than it really did and less than about a second later
   * (`ps` counts whole seconds).
   */
  readonly startedAt: number;
}

/** How far a leader's listed start may lie from its recorded one. */
const START_TOLERANCE_MS = 3_000;
/** How long a killed group gets to go after `SIGKILL`. */
const KILL_WAIT_MS = 3_000;
const POLL_MS = 100;

/**
 * Every running process, from one `ps` call. `undefined` when the table can not be read
 * (Windows, a missing `ps`): then nothing is provably ours, and nothing is signalled.
 */
export async function readProcessTable(): Promise<ProcessEntry[] | undefined> {
  if (process.platform === 'win32') return undefined;
  const res = await runProcess('ps', ['-A', '-o', 'pid=,pgid=,etime='], {
    env: { ...process.env, LC_ALL: 'C' },
    timeoutMs: 5_000,
  }).catch(() => undefined);
  // Taken after `ps` ran, so a start computed from it is never too early.
  const now = Date.now();
  if (!res || res.exitCode !== 0) return undefined;
  const entries: ProcessEntry[] = [];
  for (const line of res.stdout.split('\n')) {
    const [pid, pgid, etime] = line.trim().split(/\s+/);
    const elapsed = parseElapsed(etime);
    if (!pid || !pgid || elapsed === undefined) continue;
    entries.push({ pid: Number(pid), pgid: Number(pgid), startedAt: now - elapsed });
  }
  return entries;
}

/** `[[dd-]hh:]mm:ss` (the `etime` of `ps` on macOS and Linux) in ms. */
export function parseElapsed(etime: string | undefined): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime ?? '');
  if (!m) return undefined;
  const [, days = '0', hours = '0', minutes = '0', seconds = '0'] = m;
  return (
    (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000
  );
}

/** Options of {@link stopProcessGroups}. */
export interface OwnedGroupOptions {
  /**
   * A time when the group was known to be the caller's and running (the process reaper: when
   * its owner died, still supervising it). A group with a process that started no later than
   * that is the same group even after its leader exited: a pid is only reused once its group
   * is gone, and a new group's processes start after that.
   */
  readonly aliveAt?: number;
}

/**
 * Whether the group `ref` names is provably running in `table`: its leader runs and started
 * when `ref` says, or (with `aliveAt`) a process of it started no later than that.
 */
export function isOwnedGroup(
  table: readonly ProcessEntry[],
  ref: ProcessGroupRef,
  opts: OwnedGroupOptions = {},
): boolean {
  return table.some(
    (p) =>
      p.pgid === ref.pid &&
      p.startedAt >= ref.startedAt - START_TOLERANCE_MS &&
      ((p.pid === ref.pid && p.startedAt <= ref.startedAt + START_TOLERANCE_MS) ||
        (opts.aliveAt !== undefined && p.startedAt <= opts.aliveAt)),
  );
}

/**
 * Stops process groups toets started and no longer supervises, signalling only those that are
 * provably still the ones `refs` name (its leader runs and started when `refs` says, or with `aliveAt` a process of it started no later than that): `signal` (default
 * `SIGTERM`), then `SIGKILL` after `graceMs` (default 2000). Resolves whether all of them are
 * gone; `false` when that can not be told (no process table). Never rejects.
 */
export async function stopProcessGroups(
  refs: readonly ProcessGroupRef[],
  opts: OwnedGroupOptions & { readonly signal?: NodeJS.Signals; readonly graceMs?: number } = {},
): Promise<boolean> {
  if (!refs.length) return true;
  const owned = async (among: readonly ProcessGroupRef[]) => {
    const table = await readProcessTable();
    return table && among.filter((ref) => isOwnedGroup(table, ref, opts));
  };
  const waitGone = async (among: readonly ProcessGroupRef[], ms: number) => {
    const deadline = Date.now() + ms;
    let left: ProcessGroupRef[] | undefined = [...among];
    while (left?.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      left = await owned(left);
    }
    return left;
  };
  const signal = (among: readonly ProcessGroupRef[], sig: NodeJS.Signals) => {
    for (const ref of among) {
      try {
        process.kill(-ref.pid, sig);
      } catch {
        // Gone meanwhile.
      }
    }
  };

  let left = await owned(refs);
  if (!left) return false;
  const first = opts.signal ?? 'SIGTERM';
  signal(left, first);
  if (first !== 'SIGKILL') {
    left = await waitGone(left, opts.graceMs ?? 2_000);
    // Checked again right before: only groups still provably ours get it.
    left = left && (await owned(left));
    if (left) signal(left, 'SIGKILL');
  }
  if (left) left = await waitGone(left, KILL_WAIT_MS);
  return left !== undefined && left.length === 0;
}
