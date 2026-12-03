import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nodeCommandRunner } from '../src/command.js';

describe('nodeCommandRunner.spawn with a log file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toets-spawn-'));
  const node = (code: string) => [process.execPath, ['-e', code]] as const;

  it('writes the output straight to a fresh file and reports the exit code', async () => {
    const logFile = join(dir, 'emulator.log');
    writeFileSync(logFile, 'output of an earlier emulator\n');
    const [file, args] = node('console.log("out"); console.error("err"); process.exit(3)');
    const proc = nodeCommandRunner.spawn(file, args, { logFile, keep: true });
    expect(proc.pid).toBeGreaterThan(0);
    expect(await proc.exited).toBe(3);
    expect(readFileSync(logFile, 'utf8')).toBe('out\nerr\n');
  });

  it('kills the process on request', async () => {
    const [file, args] = node('setTimeout(() => {}, 30000)');
    const proc = nodeCommandRunner.spawn(file, args, { logFile: join(dir, 'kill.log') });
    proc.kill('SIGKILL');
    expect(await proc.exited).toBeNull();
    // Killing an exited process is a no-op.
    proc.kill('SIGKILL');
  });

  it('creates the directory of its log file', async () => {
    const [file, args] = node('process.stdout.write("ok")');
    const logFile = join(dir, 'missing', 'x.log');
    const proc = nodeCommandRunner.spawn(file, args, { logFile });
    expect(await proc.exited).toBe(0);
    expect(readFileSync(logFile, 'utf8')).toBe('ok');
  });
});
