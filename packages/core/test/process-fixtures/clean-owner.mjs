// A process that leases a device through the `command` provider, releases it itself and exits
// cleanly at once. Used by process.test.ts: its process reaper must never run the release again.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { createCommandDeviceProvider } from '../../dist/index.js';

const dir = process.argv[2];
const provider = createCommandDeviceProvider({
  acquire: `echo '{"address":"leased-1","id":"lease-1"}'`,
  release: `echo "$TOETS_DEVICE_ID" >> ${join(dir, 'released')}`,
});
const lease = await provider.acquire(
  { platform: 'android-tv' },
  { workerIndex: 0, parallelIndex: 0 },
);
const reaper = execFileSync('pgrep', ['-P', String(process.pid), '-f', 'reaper-main'], {
  encoding: 'utf8',
}).trim();
writeFileSync(join(dir, 'reaper'), reaper);
await lease.release();
process.exit(0);
