/**
 * A native driver for the stop tests: like a real one, it runs host processes (an "Appium"
 * server with a helper of its own) through the core process layer, and its start can take
 * forever. `TOETS_STOP_PHASE=start` hangs the start; otherwise the start finishes and the
 * test hangs. Every pid it starts (and its worker's) lands in `TOETS_STOP_DIR/pids`.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  sleep,
  spawnProcess,
  type DriverModule,
  type DriverStartOptions,
  type DriverStopOptions,
  type SpawnedProcess,
} from '@toets/core';
import { FakeTvApp, TVOS_CAPABILITIES } from '../e2e/fake-app.js';

const dir = process.env.TOETS_STOP_DIR ?? '.';
const phase = process.env.TOETS_STOP_PHASE ?? 'test';

class StopDriver extends FakeTvApp {
  private server: SpawnedProcess | undefined;

  override async start(opts: DriverStartOptions = {}): Promise<void> {
    writeFileSync(join(dir, 'worker-pid'), String(process.pid));
    // A server with a helper of its own (Appium and its xcodebuild), in one process group.
    const helper = join(dir, `helper-${process.pid}`);
    this.server = spawnProcess('/bin/sh', ['-c', `sleep 600 & echo $! > ${helper}; wait`], {
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    appendFileSync(join(dir, 'pids'), `${this.server.pid}\n`);
    // The worker's process reaper (started by the lease and the server): the test waits for it
    // to exit before counting releases, so a late second one would be seen.
    const reaper = execFileSync('pgrep', ['-P', String(process.pid), '-f', 'reaper-main'], {
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(dir, 'reaper-pid'), reaper);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        const pid = Number(readFileSync(helper, 'utf8').trim() || 'NaN');
        if (pid) {
          appendFileSync(join(dir, 'pids'), `${pid}\n`);
          break;
        }
      } catch {
        // not written yet
      }
      await sleep(20);
    }
    if (phase === 'start') {
      writeFileSync(join(dir, 'started'), '');
      // A device boot that never ends; the abort stops it and the server.
      await sleep(600_000, opts.signal).catch(async (e: unknown) => {
        await this.server?.stop({ graceMs: 1_000 });
        throw e;
      });
    }
    await super.start();
  }

  override async stop(opts: DriverStopOptions = {}): Promise<void> {
    await this.server?.stop(opts.signal?.aborted ? { signal: 'SIGKILL' } : { graceMs: 1_000 });
    await super.stop();
  }
}

const module: DriverModule = {
  platform: 'tvos',
  async createDriver(_options, ctx) {
    return new StopDriver('tvos', TVOS_CAPABILITIES, ctx);
  },
};

export default module;
