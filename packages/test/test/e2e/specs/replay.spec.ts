import { expect, Key, test } from '@toets/test';

test('logs and loads while browsing @replay', async ({ app }) => {
  await app.launch();
  await app.focus.pressUntilFocused(Key.RIGHT, app.getByTestId('card_2'));
  await app.remote.press(Key.SELECT);
  await expect(app.getByTestId('details_title')).toHaveText('Movie 2');
  // The details request answers after 150ms: its trace row spans that.
  await expect
    .poll(async () => (await app.network.requests({ url: /details/ }))[0]?.status)
    .toBe(200);
  await app.remote.press(Key.BACK);
  await expect(app.getByTestId('rail')).toBeVisible();
});
