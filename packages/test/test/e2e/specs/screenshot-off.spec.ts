import { expect, test } from '@toets/test';

// Set past `defineConfig`: turns the config's option off for this file.
test.use({ screenshot: 'off' });

test('fails with no screenshot', { tag: '@screenshot-use' }, async ({ app }) => {
  await app.launch();
  expect(1, 'a plain expect, which toets does not see').toBe(2);
});
