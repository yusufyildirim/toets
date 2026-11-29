import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

// These packages are bundled into apps, whose toolchains may pin an older Node than the runner
// (yarn 1 enforces `engines` on install). Only the runner and the drivers need Node 24.
describe('packages that ship inside apps', () => {
  it.each(['../package.json', '@toets/sdk/package.json', '@toets/protocol/package.json'])(
    '%s installs on Node 18',
    (path) => {
      const pkg = require(path) as { name: string; engines?: { node?: string } };
      const range = pkg.engines?.node ?? '';
      const minimum = /^>=\s*(\d+)/.exec(range)?.[1];
      expect(range === '' || (minimum !== undefined && Number(minimum) <= 18)).toBe(true);
    },
  );
});
