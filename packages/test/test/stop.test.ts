/**
 * Stopping a native run, for real: Playwright Test runs a fake native driver whose host
 * processes are real process trees (see `stop/`), leased through the `command` provider. Each
 * way of stopping (Ctrl+C mid-start and mid-test, a hard-killed runner, a hard-killed worker)
 * must end quickly and leave nothing running: every process stopped, the lease released.
 * Needs `pnpm build` (the process reaper runs from `@toets/core`'s `dist/`).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const here = dirname(new URL(import.meta.url).pathname);
const config = join(here, 'stop', 'playwright.config.ts');
const cli = join(
  dirname(createRequire(import.meta.url).resolve('@playwright/test/package.json')),
  'cli.js',
);
const root = mkdtempSync(join(tmpdir(), 'toets-stop-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

interface Stopped {
  /** From the stop until the runner exited. */
  readonly exitMs: number;
  /** From the stop until every process the driver started was gone and the lease released. */
  readonly cleanMs: number;
  readonly pids: number[];
  readonly output: string;
}

/**
 * Runs the stop project and, once `started` is written (in the driver start or the test),
 * stops it the given way.
 */
async function stopRun(
  name: string,
  phase: 'start' | 'test',
  how: 'SIGINT' | 'kill-runner' | 'kill-worker',
): Promise<Stopped> {
  const dir = join(root, name);
  const child = spawn(process.execPath, [cli, 'test', '-c', config], {
    cwd: here,
    env: {
      ...process.env,
      NODE_OPTIONS: '--conditions=@toets/source',
      TOETS_STOP_DIR: dir,
      TOETS_STOP_PHASE: phase,
      TOETS_STATE_DIR: join(dir, 'state'),
      CI: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  if (!(await until(() => existsSync(join(dir, 'started')), 60_000))) {
    child.kill('SIGKILL');
    throw new Error(`The run never got going:\n${output}`);
  }
  const pids = readFileSync(join(dir, 'pids'), 'utf8').trim().split('\n').map(Number);
  expect(pids.length).toBeGreaterThanOrEqual(2);
  expect(pids.every(alive)).toBe(true);

  const stoppedAt = Date.now();
  if (how === 'SIGINT') child.kill('SIGINT');
  else if (how === 'kill-runner') child.kill('SIGKILL');
  else process.kill(Number(readFileSync(join(dir, 'worker-pid'), 'utf8')), 'SIGKILL');

  let exitMs = -1;
  void exited.then(() => (exitMs = Date.now() - stoppedAt));
  const released = () =>
    existsSync(join(dir, 'released')) &&
    readFileSync(join(dir, 'released'), 'utf8').includes('lease-1');
  const clean = await until(() => !pids.some(alive) && released(), 40_000);
  const cleanMs = Date.now() - stoppedAt;
  if (how !== 'kill-runner') await Promise.race([exited, until(() => false, 40_000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  expect(clean, `left behind: ${pids.filter(alive).join(', ')}\n${output}`).toBe(true);
  // At least once, never twice for one hold: counted once the worker's reaper (the last one
  // that could release it again) is gone.
  const reaper = Number(readFileSync(join(dir, 'reaper-pid'), 'utf8'));
  expect(reaper).toBeGreaterThan(0);
  expect(await until(() => !alive(reaper), 20_000), 'the process reaper did not exit').toBe(true);
  expect(readFileSync(join(dir, 'released'), 'utf8').trim().split('\n')).toEqual(['lease-1']);
  return { exitMs, cleanMs, pids, output };
}

const times: Record<string, Stopped> = {};
afterAll(() => {
  const rows = Object.entries(times).map(
    ([name, t]) => `${name}: runner exit ${t.exitMs}ms, clean ${t.cleanMs}ms`,
  );
  if (process.env.TOETS_STOP_TIMES) process.stderr.write(`${rows.join('\n')}\n`);
});

describe('stopping a native run', () => {
  it('Ctrl+C while the driver is still starting', async () => {
    const t = (times['Ctrl+C mid-start'] = await stopRun('sigint-start', 'start', 'SIGINT'));
    expect(t.exitMs).toBeGreaterThanOrEqual(0);
    expect(t.exitMs).toBeLessThan(10_000);
  }, 90_000);

  it('Ctrl+C while a test runs', async () => {
    const t = (times['Ctrl+C mid-test'] = await stopRun('sigint-test', 'test', 'SIGINT'));
    expect(t.exitMs).toBeGreaterThanOrEqual(0);
    expect(t.exitMs).toBeLessThan(10_000);
  }, 90_000);

  it('a hard-killed runner: the worker tears down on its own', async () => {
    const t = (times['runner SIGKILL mid-test'] = await stopRun(
      'kill-runner',
      'test',
      'kill-runner',
    ));
    expect(t.cleanMs).toBeLessThan(15_000);
  }, 90_000);

  it('a hard-killed worker: the process reaper cleans up', async () => {
    const t = (times['worker SIGKILL mid-test'] = await stopRun(
      'kill-worker',
      'test',
      'kill-worker',
    ));
    expect(t.cleanMs).toBeLessThan(10_000);
  }, 90_000);

  it('a hard-killed worker mid-start', async () => {
    const t = (times['worker SIGKILL mid-start'] = await stopRun(
      'kill-worker-start',
      'start',
      'kill-worker',
    ));
    expect(t.cleanMs).toBeLessThan(10_000);
  }, 90_000);
});
