import { rm, stat } from 'node:fs/promises';
import { abortError, withTimeout } from '@toets/core';
import type { SpawnedProcess } from './command.js';
import { DOCS, TvosErrorCode, tvosError } from './errors.js';
import type { Simctl } from './simctl.js';

const START_TIMEOUT_MS = 15_000;
/** How long `recordVideo` gets to finalize the file after `SIGINT`. */
const FINALIZE_MS = 10_000;

/**
 * Records the simulator screen with `simctl io recordVideo` (H.264 MP4). Native to Xcode: no
 * ffmpeg, no extra load on WebDriverAgent. Stopping sends SIGINT so the file is finalized;
 * discarding kills the recorder and removes the file.
 */
export class ScreenRecorder {
  private child: SpawnedProcess | undefined;
  private path: string | undefined;

  constructor(
    private readonly simctl: Simctl,
    private readonly udid: string,
  ) {}

  get recording(): boolean {
    return this.child !== undefined;
  }

  async start(path: string): Promise<void> {
    if (this.child)
      throw tvosError(TvosErrorCode.RECORDING_FAILED, 'A recording is already running.');
    let output = '';
    let onStarted: (() => void) | undefined;
    const child = this.simctl.spawn(
      ['io', this.udid, 'recordVideo', '--codec=h264', '--force', path],
      {
        onLine: (line) => {
          output += `${line}\n`;
          if (/Recording started/i.test(line)) onStarted?.();
        },
      },
    );
    this.child = child;
    this.path = path;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          // Older Xcodes print nothing; a live process after the timeout means it records.
          resolve();
        }, START_TIMEOUT_MS);
        onStarted = () => {
          clearTimeout(timer);
          resolve();
        };
        void child.exited.then((code) => {
          clearTimeout(timer);
          reject(new Error(`recordVideo exited with code ${code}: ${output.trim()}`));
        });
      });
    } catch (cause) {
      this.child = undefined;
      this.path = undefined;
      await child.stop({ signal: 'SIGKILL' });
      throw tvosError(TvosErrorCode.RECORDING_FAILED, 'Screen recording did not start.', {
        hint: 'The simulator must be booted and the path writable.',
        docs: DOCS.capabilities,
        cause,
      });
    } finally {
      onStarted = undefined;
    }
  }

  /**
   * Stops the recording and returns the MP4 path, finalizing the file for up to 10 s. When it
   * throws (an empty recording, or `signal` aborted while finalizing), the file is removed and
   * the next {@link start} records afresh.
   */
  async stop(opts: { readonly signal?: AbortSignal } = {}): Promise<string> {
    const child = this.child;
    const path = this.path;
    if (!child || !path) {
      throw tvosError(TvosErrorCode.RECORDING_FAILED, 'No recording is running.', {
        hint: 'Call startRecording() before stopRecording().',
      });
    }
    this.child = undefined;
    this.path = undefined;
    const { signal } = opts;
    const aborted = new Promise<'aborted'>((resolve) => {
      if (signal?.aborted) resolve('aborted');
      signal?.addEventListener('abort', () => resolve('aborted'), { once: true });
    });
    child.kill('SIGINT');
    const finalized = await withTimeout(
      Promise.race([child.exited.then(() => 'done' as const), aborted]),
      FINALIZE_MS,
      'timeout' as const,
    );
    if (finalized !== 'done') {
      await child.stop({ signal: 'SIGKILL' });
      await rm(path, { force: true });
      throw tvosError(
        TvosErrorCode.RECORDING_FAILED,
        finalized === 'aborted'
          ? `The recording was discarded: ${abortError(signal).message}`
          : `The recording at ${path} was not finalized within ${FINALIZE_MS}ms and was discarded.`,
        { hint: 'The simulator did not answer in time.', docs: DOCS.capabilities },
      );
    }
    const size = await stat(path).then(
      (s) => s.size,
      () => 0,
    );
    if (size === 0) {
      await rm(path, { force: true });
      throw tvosError(TvosErrorCode.RECORDING_FAILED, `The recording at ${path} is empty.`, {
        hint: 'The recorder was probably killed before it could finalize the file.',
        docs: DOCS.capabilities,
      });
    }
    return path;
  }

  /** Stops the recording without finalizing it and removes the file. Never throws. */
  async discard(): Promise<void> {
    const child = this.child;
    const path = this.path;
    this.child = undefined;
    this.path = undefined;
    await child?.stop({ signal: 'SIGKILL' });
    if (path) await rm(path, { force: true }).catch(() => {});
  }
}
