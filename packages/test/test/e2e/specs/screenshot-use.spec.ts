import { expect, Key, test } from '@toets/test';

// Set past `defineConfig`: Playwright gets the option too, and captures the mirror page.
test.use({ screenshot: 'only-on-failure' });

test('fails where toets does not look', { tag: '@screenshot-use' }, async ({ app }) => {
  await app.launch();
  await app.remote.press(Key.RIGHT);
  expect(1, 'a plain expect, which toets does not see').toBe(2);
});
