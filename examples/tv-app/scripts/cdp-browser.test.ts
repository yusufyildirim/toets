import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cdpEndpoints, chromiumExecutable, launchBrowser } from './cdp-browser.ts';

describe('chromiumExecutable', () => {
  const cache = () => mkdtempSync(join(tmpdir(), 'toets-cdp-cache-'));

  it('falls back to the headless shell when only that is installed', () => {
    const dir = cache();
    const shell = join(dir, 'chromium_headless_shell-1255', 'chrome-headless-shell-linux64');
    mkdirSync(shell, { recursive: true });
    writeFileSync(join(shell, 'chrome-headless-shell'), '');
    const full = join(dir, 'chromium-1255', 'chrome-linux64', 'chrome');
    expect(chromiumExecutable(full)).toBe(join(shell, 'chrome-headless-shell'));
  });

  it('prefers the full Chromium when it is installed', () => {
    const dir = cache();
    const full = join(dir, 'chromium-1255', 'chrome-linux64', 'chrome');
    mkdirSync(join(dir, 'chromium-1255', 'chrome-linux64'), { recursive: true });
    writeFileSync(full, '');
    expect(chromiumExecutable(full)).toBe(full);
  });
});

describe('cdpEndpoints', () => {
  it('trims entries and drops empty ones', () => {
    expect(cdpEndpoints(' http://tv-1:9222 , http://tv-2:9222,')).toEqual([
      'http://tv-1:9222',
      'http://tv-2:9222',
    ]);
  });

  it('lists none for an unset or blank variable', () => {
    expect(cdpEndpoints(undefined)).toBeUndefined();
    expect(cdpEndpoints(' , ')).toBeUndefined();
  });
});

describe('launchBrowser', () => {
  const profile = () => mkdtempSync(join(tmpdir(), 'toets-cdp-test-'));

  it('fails and removes the profile when the browser can not start', async () => {
    const dir = profile();
    await expect(launchBrowser(join(dir, 'no-such-chromium'), dir)).rejects.toThrow(
      /did not start/,
    );
    expect(existsSync(dir)).toBe(false);
  });

  it('fails and removes the profile when the browser exits before it listens', async () => {
    const dir = profile();
    // Node is no Chromium: it refuses the flags and exits.
    await expect(launchBrowser(process.execPath, dir)).rejects.toThrow(/exited/);
    expect(existsSync(dir)).toBe(false);
  });
});
