import { copyFile, rename, rm } from 'node:fs/promises';
import { extname } from 'node:path';
import type { PlaywrightWorkerOptions, TestInfo } from '@playwright/test';
import type { Driver, RecordingOptions } from '@toets/core';

/** Playwright's `video` option: a mode, or `{ mode, size, fps, ... }`. */
export type VideoOption = PlaywrightWorkerOptions['video'];
type VideoMode = Exclude<VideoOption, string | undefined>['mode'];

/** The mode of a `video` option, as Playwright reads it. */
export function videoMode(video: VideoOption | undefined): VideoMode {
  if (!video) return 'off';
  const mode = typeof video === 'string' ? video : video.mode;
  return mode === 'retry-with-video' ? 'on-first-retry' : mode;
}

/**
 * Recording options of a `video` option: `size` and `fps` apply where the driver can scale and
 * pace the recording (web); `show` (action annotations) is Playwright's browser-only overlay.
 */
export function recordingOptions(video: VideoOption | undefined): RecordingOptions {
  if (typeof video !== 'object') return {};
  return {
    ...(video.size ? { size: video.size } : {}),
    ...(video.fps ? { fps: video.fps } : {}),
  };
}

/** Compile-time check that every Playwright `VideoMode` is handled. */
function unknownMode(mode: never): false {
  void mode;
  return false;
}

/** Whether this attempt records, exactly as Playwright decides for browser contexts. */
export function shouldRecord(mode: VideoMode, testInfo: Pick<TestInfo, 'retry'>): boolean {
  switch (mode) {
    case 'off':
      return false;
    case 'on':
    case 'retain-on-failure':
    case 'retain-on-failure-and-retries':
      return true;
    case 'on-first-retry':
      return testInfo.retry === 1;
    case 'on-all-retries':
      return testInfo.retry > 0;
    case 'retain-on-first-failure':
      return testInfo.retry === 0;
    default:
      // A mode a newer Playwright adds fails to compile here; until then it records nothing.
      return unknownMode(mode);
  }
}

/**
 * Whether a recorded video is kept after the test, exactly as Playwright decides: any status
 * other than the expected one counts as failed, so a stopped (`interrupted`) or timed-out test
 * keeps its video under `retain-on-failure`, and a `test.fail()` test that fails as expected
 * does not.
 */
export function shouldKeep(
  mode: VideoMode,
  testInfo: Pick<TestInfo, 'retry' | 'status' | 'expectedStatus'>,
): boolean {
  const failed = testInfo.status !== testInfo.expectedStatus;
  switch (mode) {
    case 'off':
      return false;
    case 'on':
    case 'on-first-retry':
    case 'on-all-retries':
      return true;
    case 'retain-on-failure':
    case 'retain-on-first-failure':
      return failed;
    case 'retain-on-failure-and-retries':
      return failed || testInfo.retry > 0;
    default:
      return unknownMode(mode);
  }
}

/**
 * Moves a finished recording to `video.<ext>` in the test's output dir and attaches it as
 * `video`, like Playwright does for browser videos. The file is moved, not copied, so nothing
 * stays behind in the worker's artifacts dir.
 */
export async function attachVideo(path: string, testInfo: TestInfo): Promise<void> {
  const ext = extname(path) || '.mp4';
  const others = testInfo.attachments.filter((a) => a.name === 'video').length;
  const target = testInfo.outputPath(`video${others ? `-${others}` : ''}${ext}`);
  await move(path, target);
  testInfo.attachments.push({
    name: 'video',
    path: target,
    contentType: ext === '.webm' ? 'video/webm' : 'video/mp4',
  });
}

async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    // Across file systems (a custom artifacts dir on another volume): copy, then remove.
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyFile(from, to);
    await rm(from, { force: true });
  }
}

/** A running test recording; {@link VideoRecording.finish} never throws. */
export interface VideoRecording {
  /**
   * Keeps the recording (attached as `video`) or discards it, by the mode. One that is not kept
   * is discarded without being saved. Saving the video of a stopped (`interrupted`) or
   * timed-out test is bounded by {@link videoSaveBudget}: past that it is discarded with a
   * warning, so stopping a run stays fast.
   */
  finish(testInfo: TestInfo): Promise<void>;
}

/** Longest time saving the video of a stopped or timed-out test may take. */
export const STOPPED_SAVE_MS = 8_000;

/**
 * How long saving the video may take before it is discarded: `undefined` (no limit of its own)
 * for a test that finished, else {@link STOPPED_SAVE_MS}, or a quarter of the test's timeout
 * when that is shorter, so a short `timeout` also bounds the teardown that follows it.
 */
export function videoSaveBudget(
  testInfo: Pick<TestInfo, 'status' | 'timeout'>,
): number | undefined {
  if (testInfo.status !== 'interrupted' && testInfo.status !== 'timedOut') return undefined;
  if (!(testInfo.timeout > 0)) return STOPPED_SAVE_MS;
  return Math.max(500, Math.min(STOPPED_SAVE_MS, Math.round(testInfo.timeout / 4)));
}

type Recorder = Pick<Driver, 'startRecording' | 'stopRecording' | 'discardRecording'>;

/**
 * Starts the test's recording when the mode records this attempt. Video is a report artifact:
 * like Playwright, which ignores errors saving browser videos, a recording that fails to start,
 * stop or move never fails the test or replaces its error. It is reported through `warn` (a
 * `warning` annotation in the fixture) instead.
 */
export async function startVideo(
  driver: Recorder,
  video: VideoOption | undefined,
  testInfo: Pick<TestInfo, 'retry'>,
  warn: (message: string) => void,
): Promise<VideoRecording | undefined> {
  const mode = videoMode(video);
  if (!shouldRecord(mode, testInfo) || !driver.startRecording || !driver.stopRecording) return;
  try {
    await driver.startRecording(recordingOptions(video));
  } catch (error) {
    warn(`video: the recording did not start: ${message(error)}`);
    return;
  }
  const stop = driver.stopRecording.bind(driver);
  const discard = driver.discardRecording?.bind(driver);
  return {
    async finish(info) {
      const keep = shouldKeep(mode, info);
      if (!keep && discard) {
        await discard().catch((error: unknown) =>
          warn(`video: the recording could not be discarded: ${message(error)}`),
        );
        return;
      }
      let path: string;
      try {
        const budget = videoSaveBudget(info);
        path = await stop(budget === undefined ? {} : { signal: AbortSignal.timeout(budget) });
      } catch (error) {
        warn(`video: the recording could not be stopped: ${message(error)}`);
        return;
      }
      try {
        if (keep) await attachVideo(path, info);
        else await rm(path, { force: true });
      } catch (error) {
        warn(`video: the recording at ${path} could not be kept: ${message(error)}`);
        await rm(path, { force: true }).catch(() => {});
      }
    },
  };
}

const message = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
