import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cdpEndpoints, launchBrowser } from './cdp-browser.ts';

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
