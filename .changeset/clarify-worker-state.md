---
'@toets/test': patch
'@toets/core': patch
---

Docs: app data carries over between tests in a worker. The `app` fixture page explains what resets per test and what does not, why toets differs from Playwright's fresh context per test, how test order makes leaks hard to reproduce, and when to launch with `clearData`. Platform, driver and skill pages say where app data survives, including on warm devices.
