import { join } from 'node:path';
import { defineConfig, platforms } from '@toets/test';

const out = process.env.TOETS_STOP_DIR ?? join(import.meta.dirname, '.out');

export default defineConfig({
  testDir: './specs',
  outputDir: join(out, 'test-results'),
  workers: 1,
  retries: 0,
  reporter: [['json', { outputFile: join(out, 'report.json') }]],
  use: { video: 'retain-on-failure' },
  parityReport: { outputFile: join(out, 'parity.md'), summary: false },
  app: { tvOS: { bundleId: 'com.example.tv' } },
  projects: [
    platforms.tvOS({
      driver: './fake-native-driver.ts',
      devices: {
        mode: 'command',
        acquire: `echo '{"address":"FAKE-APPLE-TV","id":"lease-1"}'`,
        release: `echo "$TOETS_DEVICE_ID" >> "${join(out, 'released')}"`,
      },
    }),
  ],
});
