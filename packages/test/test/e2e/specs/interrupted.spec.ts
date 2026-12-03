import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@toets/test';

test('is stopped while running', { tag: '@interrupted' }, async ({ app }) => {
  await app.launch();
  await expect(app.getByTestId('menu_home')).toBeFocused();
  // Tells the smoke to stop the run (Ctrl+C), then waits for it.
  writeFileSync(join(process.env.TOETS_SMOKE_DIR ?? '.', 'started'), '');
  await new Promise(() => {});
});
