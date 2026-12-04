/**
 * Playwright's `screenshot` option on device projects. Playwright captures the pages it knows
 * when the test function ends, before any fixture teardown: on a device project the only page is
 * the mirror page (while a trace records), and nothing can update it first, so after a failure
 * toets does not catch (a plain `expect`, a thrown error, a timeout) it would show an older
 * screen, and without a trace there would be no screenshot at all. So toets takes the option on
 * device projects (`defineConfig` moves it into the project's toets config and turns
 * Playwright's off there) and captures the device in the `app` fixture's teardown, with
 * Playwright's modes and file names.
 */
import { writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { PlaywrightWorkerOptions, TestInfo } from '@playwright/test';

/** Playwright's `screenshot` option: a mode, or `{ mode, fullPage, omitBackground }`. */
export type ScreenshotOption = PlaywrightWorkerOptions['screenshot'];
type ScreenshotMode = Exclude<ScreenshotOption, string | undefined>['mode'];

/** The mode of a `screenshot` option, as Playwright reads it. */
export function screenshotMode(screenshot: ScreenshotOption | undefined): ScreenshotMode {
  if (!screenshot) return 'off';
  return typeof screenshot === 'string' ? screenshot : screenshot.mode;
}

/** Compile-time check that every Playwright `ScreenshotMode` is handled. */
function unknownMode(mode: never): false {
  void mode;
  return false;
}

/**
 * Whether the test gets its end-of-test screenshot, as Playwright decides for pages: any status
 * but the expected one (or `skipped`) is a failure. A stopped run (`interrupted`) gets none, like
 * the failure dump: stopping makes no device round trips.
 */
export function shouldCapture(
  mode: ScreenshotMode,
  testInfo: Pick<TestInfo, 'retry' | 'status' | 'expectedStatus'>,
): boolean {
  if (testInfo.status === 'interrupted' || testInfo.status === 'skipped') return false;
  const failed = testInfo.status !== testInfo.expectedStatus;
  switch (mode) {
    case 'off':
      return false;
    case 'on':
      return true;
    case 'only-on-failure':
      return failed;
    case 'on-first-failure':
      return failed && testInfo.retry === 0;
    default:
      // A mode a newer Playwright adds fails to compile here; until then it captures nothing.
      return unknownMode(mode);
  }
}

/**
 * The `screenshot` mode a device test follows. `playwright`, the fixture's value, is what
 * `defineConfig` left there (`{ mode: 'off' }`) unless it was set past `defineConfig`: then
 * `own`, the option `defineConfig` moved into the project's toets config, holds. Any other value
 * (a file's `test.use({ screenshot })`) wins, `'off'` included. When it is on, Playwright
 * captures too; {@link attachScreenshot} then puts the device's screen into its file.
 */
export function deviceScreenshotMode(
  own: ScreenshotOption | undefined,
  playwright: ScreenshotOption | undefined,
): ScreenshotMode {
  const leftOff = typeof playwright === 'object' && playwright.mode === 'off';
  return playwright === undefined || leftOff ? screenshotMode(own) : screenshotMode(playwright);
}

/** Playwright's names for its end-of-test screenshots. */
const PLAYWRIGHT_NAME = /^test-(failed|finished)-\d+\.png$/;

/**
 * Attaches the end-of-test screenshot as `screenshot`, in the test's output dir under
 * Playwright's name (`test-failed-1.png`, `test-finished-1.png`). Where Playwright already
 * attached its own capture (of the mirror page, when it got the option too), the device's
 * screen replaces that file's content instead, so there is one screenshot, and the right one.
 */
export async function attachScreenshot(png: Uint8Array, testInfo: TestInfo): Promise<void> {
  const theirs = testInfo.attachments.filter(
    (a) =>
      a.name === 'screenshot' &&
      a.path !== undefined &&
      dirname(a.path) === testInfo.outputDir &&
      PLAYWRIGHT_NAME.test(basename(a.path)),
  );
  if (theirs.length) {
    await Promise.all(theirs.map((a) => writeFile(a.path as string, png)));
    return;
  }
  const failed = testInfo.status !== testInfo.expectedStatus;
  const path = testInfo.outputPath(`test-${failed ? 'failed' : 'finished'}-1.png`);
  await writeFile(path, png);
  testInfo.attachments.push({ name: 'screenshot', path, contentType: 'image/png' });
}
