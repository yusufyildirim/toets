import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type * as fsPromises from 'node:fs/promises';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestInfo } from '@playwright/test';
import type { RecordingOptions } from '@toets/core';
import { describe, expect, it, vi } from 'vitest';
import {
  attachVideo,
  recordingOptions,
  shouldKeep,
  shouldRecord,
  startVideo,
  videoMode,
  videoSaveBudget,
  type VideoOption,
} from '../../src/video.js';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof fsPromises>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

type Status = NonNullable<TestInfo['status']>;

/** The parts of `TestInfo` video handling reads, writing into a fresh output dir. */
function testInfo(
  opts: { retry?: number; status?: Status; expectedStatus?: Status } = {},
): TestInfo & { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'toets-video-'));
  return {
    dir,
    retry: opts.retry ?? 0,
    status: opts.status ?? 'passed',
    expectedStatus: opts.expectedStatus ?? 'passed',
    attachments: [],
    outputPath: (...parts: string[]) => join(dir, ...parts),
  } as unknown as TestInfo & { dir: string };
}

/** A finished recording in a fake worker artifacts dir. */
function recording(name = 'rec.mp4'): string {
  const path = join(mkdtempSync(join(tmpdir(), 'toets-artifacts-')), name);
  writeFileSync(path, 'frames');
  return path;
}

describe('videoMode', () => {
  it.each<[VideoOption | undefined, string]>([
    [undefined, 'off'],
    ['off', 'off'],
    ['on', 'on'],
    ['retain-on-failure', 'retain-on-failure'],
    ['retry-with-video', 'on-first-retry'],
    [{ mode: 'on-all-retries', size: { width: 640, height: 360 } }, 'on-all-retries'],
  ])('reads %j as %s', (video, mode) => {
    expect(videoMode(video)).toBe(mode);
  });
});

describe('recordingOptions', () => {
  it('forwards size and fps from the object form only', () => {
    expect(recordingOptions('on')).toEqual({});
    expect(recordingOptions(undefined)).toEqual({});
    expect(recordingOptions({ mode: 'on' })).toEqual({});
    expect(
      recordingOptions({
        mode: 'on',
        size: { width: 640, height: 360 },
        fps: 10,
        show: { test: { level: 'title' } },
      }),
    ).toEqual({ size: { width: 640, height: 360 }, fps: 10 });
  });
});

describe('shouldRecord and shouldKeep follow Playwright', () => {
  // Retries 0, 1 and 2, as Playwright's `shouldCaptureVideo` decides.
  it.each([
    ['off', [false, false, false]],
    ['on', [true, true, true]],
    ['retain-on-failure', [true, true, true]],
    ['retain-on-failure-and-retries', [true, true, true]],
    ['on-first-retry', [false, true, false]],
    ['on-all-retries', [false, true, true]],
    ['retain-on-first-failure', [true, false, false]],
  ] as const)('%s records on retries 0, 1, 2: %j', (mode, expected) => {
    expect([0, 1, 2].map((retry) => shouldRecord(mode, { retry }))).toEqual(expected);
  });

  const outcomes: [string, { status: Status; expectedStatus: Status }][] = [
    ['passed', { status: 'passed', expectedStatus: 'passed' }],
    ['failed', { status: 'failed', expectedStatus: 'passed' }],
    ['timedOut', { status: 'timedOut', expectedStatus: 'passed' }],
    ['interrupted', { status: 'interrupted', expectedStatus: 'passed' }],
    ['skipped', { status: 'skipped', expectedStatus: 'skipped' }],
    ['test.fail(), failed', { status: 'failed', expectedStatus: 'failed' }],
    ['test.fail(), passed', { status: 'passed', expectedStatus: 'failed' }],
  ];

  it.each(outcomes)('keeps by outcome %s', (_, outcome) => {
    const keeps = (mode: Parameters<typeof shouldKeep>[0], retry = 0) =>
      shouldKeep(mode, { retry, ...outcome });
    const failed = outcome.status !== outcome.expectedStatus;
    expect(keeps('off')).toBe(false);
    expect(keeps('on')).toBe(true);
    expect(keeps('on-first-retry', 1)).toBe(true);
    expect(keeps('on-all-retries', 2)).toBe(true);
    expect(keeps('retain-on-failure')).toBe(failed);
    expect(keeps('retain-on-first-failure')).toBe(failed);
    expect(keeps('retain-on-failure-and-retries')).toBe(failed);
    expect(keeps('retain-on-failure-and-retries', 1)).toBe(true);
  });

  it('keeps a stopped test under retain-on-failure, like Playwright', () => {
    expect(
      shouldKeep('retain-on-failure', {
        retry: 0,
        status: 'interrupted',
        expectedStatus: 'passed',
      }),
    ).toBe(true);
  });
});

describe('attachVideo', () => {
  it('moves the recording next to the results and attaches it with its content type', async () => {
    const info = testInfo();
    const mp4 = recording('a.mp4');
    const webm = recording('b.webm');
    await attachVideo(mp4, info);
    await attachVideo(webm, info);
    expect(info.attachments).toEqual([
      { name: 'video', path: join(info.dir, 'video.mp4'), contentType: 'video/mp4' },
      { name: 'video', path: join(info.dir, 'video-1.webm'), contentType: 'video/webm' },
    ]);
    expect(existsSync(mp4)).toBe(false);
    expect(existsSync(webm)).toBe(false);
    expect(readFileSync(join(info.dir, 'video-1.webm'), 'utf8')).toBe('frames');
  });

  it('copies across file systems and removes the original', async () => {
    const info = testInfo();
    const path = recording();
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error('cross-device link'), { code: 'EXDEV' }),
    );
    await attachVideo(path, info);
    expect(readFileSync(join(info.dir, 'video.mp4'), 'utf8')).toBe('frames');
    expect(existsSync(path)).toBe(false);
  });
});

describe('startVideo', () => {
  /** A driver whose recording calls are scripted; records what it was asked. */
  function driver(opts: { start?: () => Promise<void>; stop?: () => Promise<string> } = {}) {
    const calls: (RecordingOptions | 'stop')[] = [];
    return {
      calls,
      startRecording: async (o?: RecordingOptions) => {
        calls.push(o ?? {});
        await opts.start?.();
      },
      stopRecording: async () => {
        calls.push('stop');
        return opts.stop ? opts.stop() : recording();
      },
    };
  }

  it('records only when the mode records this attempt, with its options', async () => {
    const d = driver();
    expect(await startVideo(d, 'on-first-retry', { retry: 0 }, () => {})).toBeUndefined();
    expect(d.calls).toEqual([]);
    const video = { mode: 'on-first-retry', size: { width: 320, height: 180 } } as const;
    expect(await startVideo(d, video, { retry: 1 }, () => {})).toBeDefined();
    expect(d.calls).toEqual([{ size: { width: 320, height: 180 } }]);
  });

  it('does nothing for a driver that can not record', async () => {
    expect(await startVideo({}, 'on', { retry: 0 }, () => {})).toBeUndefined();
  });

  it('keeps or deletes the recording by the outcome', async () => {
    const kept = testInfo({ status: 'failed' });
    await (await startVideo(driver(), 'retain-on-failure', kept, () => {}))?.finish(kept);
    expect(kept.attachments.map((a) => a.name)).toEqual(['video']);

    const path = recording();
    const dropped = testInfo();
    await (
      await startVideo(driver({ stop: async () => path }), 'retain-on-failure', dropped, () => {})
    )?.finish(dropped);
    expect(dropped.attachments).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it('discards a recording that is not kept without saving it', async () => {
    const d = driver();
    let discarded = 0;
    const discarding = {
      ...d,
      discardRecording: async () => {
        discarded++;
      },
    };
    const passed = testInfo();
    await (await startVideo(discarding, 'retain-on-failure', passed, () => {}))?.finish(passed);
    expect(discarded).toBe(1);
    expect(d.calls).not.toContain('stop');
    expect(passed.attachments).toEqual([]);
  });

  it('bounds saving the video of a stopped test, and warns when it is discarded', async () => {
    const warnings: string[] = [];
    let signal: AbortSignal | undefined;
    const slow = {
      startRecording: async () => {},
      stopRecording: async (opts?: { signal?: AbortSignal }) => {
        signal = opts?.signal;
        throw new Error('The recording was discarded: it took too long');
      },
    };
    const stopped = testInfo({ status: 'interrupted' });
    await (
      await startVideo(slow, 'retain-on-failure', stopped, (m) => warnings.push(m))
    )?.finish(stopped);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(warnings).toEqual([
      'video: the recording could not be stopped: The recording was discarded: it took too long',
    ]);
    // A timed-out test is bounded too; a finished one saves without a time limit of its own.
    const timedOut = testInfo({ status: 'timedOut' });
    await (await startVideo(slow, 'retain-on-failure', timedOut, () => {}))?.finish(timedOut);
    expect(signal).toBeInstanceOf(AbortSignal);
    const failed = testInfo({ status: 'failed' });
    await (await startVideo(slow, 'retain-on-failure', failed, () => {}))?.finish(failed);
    expect(signal).toBeUndefined();
  });

  it('scales the save budget of a stopped or timed-out test with its timeout', () => {
    expect(videoSaveBudget({ status: 'passed', timeout: 30_000 })).toBeUndefined();
    expect(videoSaveBudget({ status: 'failed', timeout: 30_000 })).toBeUndefined();
    expect(videoSaveBudget({ status: 'interrupted', timeout: 0 })).toBe(8_000);
    expect(videoSaveBudget({ status: 'interrupted', timeout: 60_000 })).toBe(8_000);
    expect(videoSaveBudget({ status: 'timedOut', timeout: 8_000 })).toBe(2_000);
    expect(videoSaveBudget({ status: 'timedOut', timeout: 1_000 })).toBe(500);
  });

  it('never throws: a failing start, stop or move is a warning', async () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);

    const noStart = driver({ start: () => Promise.reject(new Error('no encoder\nstack')) });
    expect(await startVideo(noStart, 'on', { retry: 0 }, warn)).toBeUndefined();

    const info = testInfo({ status: 'failed' });
    const noVideo = driver({ stop: () => Promise.reject(new Error('screenrecord produced none')) });
    await (await startVideo(noVideo, 'on', info, warn))?.finish(info);
    expect(info.attachments).toEqual([]);

    // The output dir is gone, so the move fails; the recording is removed, not left behind.
    const path = recording();
    const gone = { ...testInfo(), outputPath: () => '/nonexistent/toets/video.mp4' } as TestInfo;
    await (await startVideo(driver({ stop: async () => path }), 'on', gone, warn))?.finish(gone);
    expect(gone.attachments).toEqual([]);
    expect(existsSync(path)).toBe(false);

    expect(warnings).toEqual([
      'video: the recording did not start: no encoder',
      'video: the recording could not be stopped: screenrecord produced none',
      expect.stringMatching(/^video: the recording at .* could not be kept: ENOENT/),
    ]);
    expect(readdirSync(info.dir)).toEqual([]);
  });
});
