---
layout: home
title: 'toets: End-to-end testing for TV apps'
titleTemplate: Android TV, Fire TV, tvOS and web
description: Open-source end-to-end (E2E) testing for TV apps - one Playwright test for Android TV, Google TV, Fire TV, Apple TV (tvOS) and web, with focus and the D-pad remote as first-class primitives.
hero:
  name: toets
  text: End-to-end testing for TV apps
  tagline: Write one test. Run it on web, Android TV / Fire TV and tvOS (Apple TV). Trust that it tests the same thing everywhere.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started/
    - theme: alt
      text: Concepts
      link: /concepts/locators-and-assertions
    - theme: alt
      text: For agents
      link: /getting-started/agents
---

<div class="vp-doc" style="max-width: 760px; margin: 0 auto; padding: 0 24px">

```ts run
import { test, expect, Key } from '@toets/test';

test('opens details from the first rail', async ({ app }) => {
  await app.launch();
  const card = app.getByTestId('rail-0-card-2');
  await app.focus.pressUntilFocused(Key.RIGHT, card);
  await expect(card).toBeFocused();
  await app.remote.press(Key.SELECT);
  await expect(app.getByTestId('details-screen')).toBeVisible();
});
```

Built on Playwright Test. Focus and the remote replace the pointer, matchers mean the same on every platform, and platform gaps are declared as capabilities instead of hidden. Pre-alpha.

## What toets is

toets is an open-source end-to-end (E2E) testing framework for TV apps, written in TypeScript. A test moves focus with the remote (D-pad) and asserts what the screen shows, the way a viewer uses the app. The same test file runs on every platform; each platform is a Playwright project.

| Platform                                                    | Runs on              | Through             |
| ----------------------------------------------------------- | -------------------- | ------------------- |
| [Web and smart TV web apps](./platforms/web.md)             | Chromium             | Playwright          |
| [Android TV, Google TV, Fire TV](./platforms/android-tv.md) | Android TV emulators | Appium UiAutomator2 |
| [tvOS (Apple TV)](./platforms/tvos.md)                      | Apple TV simulators  | Appium XCUITest     |

It works with any app framework. An optional in-app [SDK](./concepts/sdk.md) for web and React Native TV (react-native-tvos, react-native-web) adds idle synchronization, app state and JS focus.

## Why TV apps need their own E2E tool

Web and mobile E2E tools assume a pointer: click, tap, scroll. A TV app has none. It is driven by [focus](./concepts/focus.md) and a [remote](./concepts/remote-and-keys.md), rails and grids render only the items near focus, and each platform exposes a different element tree and key set. toets makes focus and keys the primitives, gives every [matcher](./concepts/locators-and-assertions.md) the same meaning on every platform, and declares what a platform cannot do as a [capability](./concepts/capabilities.md). Coming from another tool: [Playwright](./guides/migrating/from-playwright.md), [Appium / WebdriverIO](./guides/migrating/from-appium.md), [Detox](./guides/migrating/from-detox.md).

</div>
