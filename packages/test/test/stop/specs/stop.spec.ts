import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from '@toets/test';

test('is stopped', async ({ app }) => {
  await app.launch();
  // Tells the stop test to stop the run, then waits for it.
  writeFileSync(join(process.env.TOETS_STOP_DIR ?? '.', 'started'), '');
  await new Promise(() => {});
});
