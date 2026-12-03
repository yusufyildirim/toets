/**
 * The process layer and the process reaper, with real processes: process trees, timeouts,
 * aborts, and a hard-killed owner whose children, device locks, leases and session the reaper
 * cleans up. The reaper runs from `dist/`, so these tests need `pnpm build` first.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { withFileLock } from '../src/pool/lock.js';
import { isProcessAlive } from '../src/pool/state.js';
import { settleAllOrAbort, sleep, withTimeout } from '../src/process/abort.js';
import { reaperScript } from '../src/process/reaper.js';
import { runProcess, spawnProcess } from '../src/process/spawn.js';

const root = mkdtempSync(join(tmpdir(), 'toets-process-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const tempDir = () => mkdtempSync(join(root, `${n++}-`));

async function until(check: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await sleep(25);
  }
  return true;
}

const readPid = (path: string) => Number(readFileSync(path, 'utf8').trim());

describe('runProcess', () => {
  it('collects output and the exit code', async () => {
    const res = await runProcess('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3']);
    expect(res).toMatchObject({ stdout: 'out\n', stderr: 'err\n', exitCode: 3, timedOut: false });
  });

  it('passes input on stdin', async () => {
    const res = await runProcess('/bin/sh', ['-c', 'cat'], { input: 'hello' });
    expect(res.stdout).toBe('hello');
  });

  it('kills the whole process group on timeout, grandchildren included', async () => {
    const dir = tempDir();
    const started = Date.now();
    const res = await runProcess(
      '/bin/sh',
      ['-c', `sleep 30 & echo $! > ${join(dir, 'pid')}; sleep 30`],
      { timeoutMs: 300 },
    );
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
    const grandchild = readPid(join(dir, 'pid'));
    expect(await until(() => !isProcessAlive(grandchild))).toBe(true);
  });

  it('rejects with the abort reason and kills the group when aborted', async () => {
    const dir = tempDir();
    const abort = new AbortController();
    const run = runProcess('/bin/sh', ['-c', `sleep 30 & echo $! > ${join(dir, 'pid')}; wait`], {
      signal: abort.signal,
    });
    await until(
      () => existsSync(join(dir, 'pid')) && readFileSync(join(dir, 'pid'), 'utf8') !== '',
    );
    abort.abort(new Error('stopped'));
    await expect(run).rejects.toThrow('stopped');
    expect(await until(() => !isProcessAlive(readPid(join(dir, 'pid'))))).toBe(true);
  });

  it('does not wait for a grandchild that keeps the output pipe open', async () => {
    const started = Date.now();
    const res = await runProcess('/bin/sh', ['-c', 'sleep 5 & echo done']);
    expect(res.stdout).toBe('done\n');
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('rejects when the command can not start', async () => {
    await expect(runProcess('/no/such/command', [])).rejects.toThrow(/ENOENT/);
  });

  it('runs shell commands', async () => {
    const res = await runProcess('echo "$GREETING"', [], {
      shell: true,
      env: { ...process.env, GREETING: 'hi' },
    });
    expect(res.stdout).toBe('hi\n');
  });
});

describe('spawnProcess', () => {
  it('streams lines and stops the whole tree, escalating to SIGKILL', async () => {
    const dir = tempDir();
    const lines: string[] = [];
    // The shell ignores SIGTERM, so only SIGKILL stops it.
    const proc = spawnProcess(
      '/bin/sh',
      ['-c', `trap '' TERM; sleep 30 & echo $! > ${join(dir, 'pid')}; echo ready; wait`],
      { onLine: (line) => lines.push(line) },
    );
    expect(await until(() => lines.includes('ready'))).toBe(true);
    const grandchild = readPid(join(dir, 'pid'));
    const started = Date.now();
    expect(await proc.stop({ graceMs: 200 })).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await until(() => !isProcessAlive(grandchild))).toBe(true);
    // Safe to call again.
    expect(await proc.stop()).toBe(true);
  });

  it('stops when its signal aborts', async () => {
    const abort = new AbortController();
    const proc = spawnProcess('/bin/sh', ['-c', 'sleep 30'], { signal: abort.signal });
    abort.abort();
    expect(await withTimeout(proc.exited, 3_000, 'still running')).not.toBe('still running');
  });

  it('reports a process that can not start as exited with -1', async () => {
    const proc = spawnProcess('/no/such/command', []);
    expect(await proc.exited).toBe(-1);
  });

  it('kills its processes when the owner exits normally, except kept ones', async () => {
    const dir = tempDir();
    const script = `
      import { spawnProcess } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
      import { writeFileSync } from 'node:fs';
      const a = spawnProcess('/bin/sh', ['-c', 'sleep 30']);
      const b = spawnProcess('/bin/sh', ['-c', 'sleep 30'], { keep: true });
      writeFileSync(${JSON.stringify(join(dir, 'pids'))}, JSON.stringify([a.pid, b.pid]));
      setTimeout(() => process.exit(0), 200);
    `;
    await new Promise((resolve) =>
      spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' }).once(
        'exit',
        resolve,
      ),
    );
    const [tracked, kept] = JSON.parse(readFileSync(join(dir, 'pids'), 'utf8')) as number[];
    expect(await until(() => !isProcessAlive(tracked!))).toBe(true);
    expect(isProcessAlive(kept!)).toBe(true);
    process.kill(kept!, 'SIGKILL');
  });
});

describe('settleAllOrAbort', () => {
  it('aborts slow siblings as soon as one step fails', async () => {
    const started = Date.now();
    const results = await settleAllOrAbort(undefined, [
      async () => {
        await sleep(20);
        throw new Error('boom');
      },
      (signal) => sleep(30_000, signal).then(() => 'slow'),
    ]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(results[0]).toMatchObject({ status: 'rejected', reason: new Error('boom') });
    expect(results[1].status).toBe('rejected');
  });

  it('keeps fulfilled results so callers can clean them up', async () => {
    const results = await settleAllOrAbort(undefined, [
      async () => 'server',
      async () => {
        throw new Error('boom');
      },
    ]);
    expect(results[0]).toEqual({ status: 'fulfilled', value: 'server' });
  });
});

describe('withFileLock', () => {
  it('stops waiting for a held lock when aborted', async () => {
    const path = join(tempDir(), 'lock');
    const abort = new AbortController();
    let release!: () => void;
    const holder = withFileLock(path, () => new Promise<void>((r) => (release = r)));
    await until(() => existsSync(path));
    const waiter = withFileLock(path, async () => 'ran', { signal: abort.signal, pollMs: 20 });
    setTimeout(() => abort.abort(new Error('stopped')), 50);
    await expect(waiter).rejects.toThrow('stopped');
    release();
    await holder;
  });
});

describe('process reaper', () => {
  it('is built', () => {
    expect(reaperScript()).toBeDefined();
  });

  it('cleans up after a hard-killed owner: processes, device locks, leases and its session', async () => {
    const dir = tempDir();
    const owner = spawn(
      process.execPath,
      [join(import.meta.dirname, 'process-fixtures', 'owner.mjs'), dir],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    expect(await until(() => existsSync(join(dir, 'owner.json')), 15_000)).toBe(true);
    const started = JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) as {
      tree: number;
      device: number;
      warm: number;
      session: string;
    };
    const grandchild = readPid(join(dir, 'grandchild'));
    expect([started.tree, grandchild, started.device, started.warm].every(isProcessAlive)).toBe(
      true,
    );

    owner.kill('SIGKILL');
    const killedAt = Date.now();

    // Its process tree is killed.
    expect(await until(() => !isProcessAlive(started.tree) && !isProcessAlive(grandchild))).toBe(
      true,
    );
    // The `never` device it held is stopped with its stop command and forgotten.
    expect(await until(() => existsSync(join(dir, 'device-stopped')))).toBe(true);
    expect(await until(() => !isProcessAlive(started.device))).toBe(true);
    const state = join(dir, 'state');
    expect(await until(() => !existsSync(join(state, 'devices', 'android-tv_fake-1.json')))).toBe(
      true,
    );
    // The broker lease is released.
    expect(await until(() => existsSync(join(dir, 'released')))).toBe(true);
    expect(readFileSync(join(dir, 'released'), 'utf8').trim()).toBe('lease-1');
    // Its session ends: the warm device nobody held is stopped, the session file is gone.
    expect(await until(() => existsSync(join(dir, 'warm-stopped')))).toBe(true);
    expect(await until(() => !existsSync(join(state, 'sessions', `${started.session}.json`)))).toBe(
      true,
    );
    expect(Date.now() - killedAt).toBeLessThan(5_000);
  }, 30_000);
});
