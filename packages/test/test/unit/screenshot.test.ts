import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestInfo } from '@playwright/test';
import { describe, expect, it } from 'vitest';
import {
  attachScreenshot,
  deviceScreenshotMode,
  screenshotMode,
  shouldCapture,
} from '../../src/screenshot.js';

type Status = NonNullable<TestInfo['status']>;

const info = (status: Status, retry = 0, expectedStatus: Status = 'passed') => ({
  status,
  retry,
  expectedStatus,
});

/** The parts of `TestInfo` attaching reads, writing into a fresh output dir. */
function testInfo(status: Status): TestInfo {
  const dir = mkdtempSync(join(tmpdir(), 'toets-screenshot-'));
  return {
    status,
    expectedStatus: 'passed',
    outputDir: dir,
    outputPath: (name: string) => join(dir, name),
    attachments: [],
  } as unknown as TestInfo;
}

describe("Playwright's screenshot option on devices", () => {
  it('reads modes like Playwright', () => {
    expect(screenshotMode(undefined)).toBe('off');
    expect(screenshotMode('only-on-failure')).toBe('only-on-failure');
    expect(screenshotMode({ mode: 'on', fullPage: true })).toBe('on');
  });

  it('captures exactly when Playwright would, never for a stopped run', () => {
    expect(shouldCapture('off', info('failed'))).toBe(false);
    expect(shouldCapture('on', info('passed'))).toBe(true);
    expect(shouldCapture('only-on-failure', info('passed'))).toBe(false);
    expect(shouldCapture('only-on-failure', info('failed'))).toBe(true);
    expect(shouldCapture('only-on-failure', info('timedOut'))).toBe(true);
    // `test.fail()` failing as expected is not a failure.
    expect(shouldCapture('only-on-failure', info('failed', 0, 'failed'))).toBe(false);
    expect(shouldCapture('on-first-failure', info('failed', 0))).toBe(true);
    expect(shouldCapture('on-first-failure', info('failed', 1))).toBe(false);
    expect(shouldCapture('on', info('interrupted'))).toBe(false);
    expect(shouldCapture('on', info('skipped'))).toBe(false);
  });

  it("follows the config's option, or one set past defineConfig", () => {
    // What `defineConfig` leaves in Playwright's fixture: the config's option holds.
    expect(deviceScreenshotMode('only-on-failure', { mode: 'off' })).toBe('only-on-failure');
    expect(deviceScreenshotMode('on', undefined)).toBe('on');
    expect(deviceScreenshotMode(undefined, { mode: 'off' })).toBe('off');
    // A file's `test.use({ screenshot })` reaches Playwright's fixture directly, `'off'` too.
    expect(deviceScreenshotMode('only-on-failure', 'on')).toBe('on');
    expect(deviceScreenshotMode('only-on-failure', 'off')).toBe('off');
    // A config built without `defineConfig`: Playwright's default.
    expect(deviceScreenshotMode(undefined, 'off')).toBe('off');
  });

  it("attaches under Playwright's name, or into the file Playwright already attached", async () => {
    const png = new Uint8Array([1, 2, 3]);
    const failed = testInfo('failed');
    await attachScreenshot(png, failed);
    expect(failed.attachments).toEqual([
      {
        name: 'screenshot',
        path: join(failed.outputDir, 'test-failed-1.png'),
        contentType: 'image/png',
      },
    ]);
    expect([...readFileSync(join(failed.outputDir, 'test-failed-1.png'))]).toEqual([1, 2, 3]);

    // Playwright captured the mirror page too: one screenshot, with the device's screen.
    const twice = testInfo('passed');
    const theirs = join(twice.outputDir, 'test-finished-1.png');
    writeFileSync(theirs, 'mirror page');
    twice.attachments.push(
      { name: 'screenshot', path: join(twice.outputDir, 'step.png'), contentType: 'image/png' },
      { name: 'screenshot', path: theirs, contentType: 'image/png' },
    );
    await attachScreenshot(png, twice);
    expect(twice.attachments).toHaveLength(2);
    expect([...readFileSync(theirs)]).toEqual([1, 2, 3]);
    expect(readdirSync(twice.outputDir)).toEqual(['test-finished-1.png']);
  });
});
