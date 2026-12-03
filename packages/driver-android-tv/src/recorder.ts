import { abortError, abortable, boundedStep, throwIfAborted } from '@toets/core';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Adb } from './adb.js';
import type { CommandRunner, SpawnedProcess } from './command.js';
import { androidError } from './errors.js';

/** `screenrecord` stops by itself after 180 s on most Android versions. */
const SEGMENT_SECONDS = 180;
/** How long screenrecord gets to finalize its MP4 after SIGINT. */
const FINALIZE_MS = 10_000;
/** Time limit of each device command while discarding. */
const DISCARD_STEP_MS = 5_000;

export interface RecorderOptions {
  /** Host directory for finished videos. */
  readonly outputDir: string;
  /** Video bit rate in bits per second. Default 4 Mbps. */
  readonly bitRate?: number;
  /** Optional `ffmpeg` binary used to join segments of recordings longer than 180 s. */
  readonly ffmpeg?: string;
  readonly runner: CommandRunner;
  readonly log?: (message: string) => void;
  /**
   * A segment that ends earlier than this (or with an error) is a failure, not the time
   * limit, and is not restarted. Default 10 000 ms.
   */
  readonly minSegmentMs?: number;
}

interface RecordingSession {
  readonly id: string;
  readonly segments: string[];
  readonly output: string[];
  proc: SpawnedProcess | undefined;
  stopping: boolean;
  failure: string | undefined;
}

/**
 * Records the screen with the device's `screenrecord`. Long recordings are recorded as
 * consecutive 180 s segments; with `ffmpeg` available they are joined into one file,
 * otherwise the last segment (which holds the end of the test) is returned and the others are
 * listed in the log.
 */
export class ScreenRecorder {
  private session: RecordingSession | undefined;
  private counter = 0;

  constructor(
    private readonly adb: Adb,
    private readonly opts: RecorderOptions,
  ) {}

  get recording(): boolean {
    return this.session !== undefined;
  }

  async start(): Promise<void> {
    if (this.session) return;
    const id = `toets-${Date.now()}-${this.counter++}`;
    const session: RecordingSession = {
      id,
      segments: [],
      output: [],
      proc: undefined,
      stopping: false,
      failure: undefined,
    };
    this.session = session;
    this.startSegment(session);
  }

  /**
   * Stops recording, pulls the video to the host and returns its path. When it throws, the
   * recording is over all the same: nothing is left on the device or the host, and the next
   * {@link start} records afresh. When `signal` aborts, it throws at once: finalizing and
   * pulling stop, and what was recorded is discarded in the background (bounded; see
   * {@link cleanedUp}).
   */
  async stop(opts: { readonly signal?: AbortSignal } = {}): Promise<string> {
    const session = this.session;
    if (!session) {
      throw androidError('ANDROID_RECORDING_FAILED', 'stopRecording() called without a recording.');
    }
    // Ends the session first, so a failing device can not leave this recorder stuck.
    this.session = undefined;
    session.stopping = true;
    const { signal } = opts;
    const local: string[] = [];
    const saving = this.save(session, local, signal);
    try {
      return await abortable(saving, signal);
    } catch (e) {
      if (!signal?.aborted) throw e;
      // Waits for the save to give up (each of its steps takes the signal), then cleans up.
      this.cleanup = this.cleanup.then(() =>
        saving.then(
          (path) => this.discardSession(session, [...local, path]),
          () => this.discardSession(session, local),
        ),
      );
      throw androidError(
        'ANDROID_RECORDING_FAILED',
        `The recording was discarded: ${abortError(signal).message}`,
      );
    }
  }

  /** Settles once the discards started by an aborted {@link stop} are done. Never rejects. */
  get cleanedUp(): Promise<void> {
    return this.cleanup;
  }

  private cleanup: Promise<void> = Promise.resolve();

  private async save(
    session: RecordingSession,
    local: string[],
    signal: AbortSignal | undefined,
  ): Promise<string> {
    throwIfAborted(signal);
    const adb = this.adb.withSignal(signal);
    const proc = session.proc;
    try {
      // SIGINT makes screenrecord finalize the MP4; killing the local adb would truncate it.
      // The device is leased to this worker, so its only screenrecord is ours.
      await adb.run(['shell', 'pkill', '-INT', '-x', 'screenrecord'], {
        timeoutMs: DISCARD_STEP_MS,
      });
      await boundedStep('finalizing the recording', async () => void (await proc?.exited), {
        timeoutMs: FINALIZE_MS,
        signal,
      }).catch(async (e: unknown) => {
        if (signal?.aborted) throw e;
        await proc?.stop({ signal: 'SIGKILL' });
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      session.failure ??= (e as Error).message;
      await proc?.stop({ signal: 'SIGKILL' });
    }

    for (const remote of session.segments) {
      const file = join(this.opts.outputDir, remote.slice(remote.lastIndexOf('/') + 1));
      try {
        local.push(file);
        await adb.exec(['pull', remote, file], { timeoutMs: 300_000 });
      } catch (e) {
        local.splice(local.indexOf(file), 1);
        await rm(file, { force: true });
        if (signal?.aborted) throw e;
        session.failure ??= (e as Error).message;
      }
    }
    await this.removeRemote(session);
    if (local.length === 0) {
      throw androidError(
        'ANDROID_RECORDING_FAILED',
        `screenrecord produced no video${session.failure ? `: ${session.failure}` : '.'}`,
        { hint: 'Some emulator images lack a hardware video encoder; try another system image.' },
      );
    }
    if (local.length === 1) return local[0]!;
    return this.join(local, session.id, signal);
  }

  /**
   * Stops recording and deletes everything it recorded, without finalizing or pulling it: for
   * a video nobody keeps (a passing test, a stopping driver). Bounded; never throws.
   */
  async discard(): Promise<void> {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    session.stopping = true;
    await this.discardSession(session, []);
  }

  /** Kills the recorder and removes its files on both sides. Bounded; never rejects. */
  private async discardSession(session: RecordingSession, local: readonly string[]): Promise<void> {
    await session.proc?.stop({ signal: 'SIGKILL' });
    await Promise.all(local.map((f) => rm(f, { force: true }).catch(() => {})));
    await this.adb
      .run(['shell', 'pkill', '-KILL', '-x', 'screenrecord'], { timeoutMs: DISCARD_STEP_MS })
      .catch(() => null);
    await this.removeRemote(session);
  }

  private async removeRemote(session: RecordingSession): Promise<void> {
    if (!session.segments.length) return;
    await this.adb
      .run(['shell', 'rm', '-f', ...session.segments], { timeoutMs: DISCARD_STEP_MS })
      .catch(() => null);
  }

  private startSegment(session: RecordingSession): void {
    const remote = `/sdcard/${session.id}-${session.segments.length}.mp4`;
    session.segments.push(remote);
    const startedAt = Date.now();
    const proc = this.adb.spawn(
      [
        'shell',
        'screenrecord',
        '--bit-rate',
        String(this.opts.bitRate ?? 4_000_000),
        '--time-limit',
        String(SEGMENT_SECONDS),
        remote,
      ],
      {
        onLine: (line) => {
          session.output.push(line);
          if (session.output.length > 20) session.output.shift();
        },
      },
    );
    session.proc = proc;
    void proc.exited.then((code) => {
      if (this.session !== session || session.stopping) return;
      if (code === 0 && Date.now() - startedAt >= (this.opts.minSegmentMs ?? 10_000)) {
        // Hit the time limit while still recording: continue in a new segment.
        this.startSegment(session);
        return;
      }
      session.failure = `screenrecord exited with code ${code}: ${session.output.join(' ').trim()}`;
      this.opts.log?.(`video: ${session.failure}`);
    });
  }

  private async join(files: string[], id: string, signal?: AbortSignal): Promise<string> {
    const ffmpeg = this.opts.ffmpeg;
    if (ffmpeg) {
      const list = join(this.opts.outputDir, `${id}.txt`);
      const out = join(this.opts.outputDir, `${id}.mp4`);
      await writeFile(list, files.map((f) => `file '${f.replace(/'/g, `'\\''`)}'`).join('\n'));
      const res = await this.opts.runner
        .run(ffmpeg, ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out], {
          timeoutMs: 300_000,
          ...(signal ? { signal } : {}),
        })
        .catch((e: unknown) => ({ exitCode: 1, stdout: '', stderr: (e as Error).message }))
        .finally(() => rm(list, { force: true }));
      if (signal?.aborted) {
        await Promise.all([...files, out].map((f) => rm(f, { force: true })));
        throw androidError(
          'ANDROID_RECORDING_FAILED',
          `The recording was discarded: ${abortError(signal).message}`,
        );
      }
      if (res.exitCode === 0) {
        // The caller owns the joined file only: drop the segments it was made of.
        await Promise.all(files.map((f) => rm(f, { force: true })));
        return out;
      }
      this.opts.log?.(`video: ffmpeg could not join segments: ${res.stderr.trim().slice(-500)}`);
    }
    this.opts.log?.(
      `video: recording split into ${files.length} segments (screenrecord limit); returning the last. All: ${files.join(', ')}`,
    );
    return files[files.length - 1]!;
  }
}
