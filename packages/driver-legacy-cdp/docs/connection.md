---
order: 4
---

# Connection, reconnects and crashes

The driver holds one DevTools WebSocket to the page and opens a new one whenever it dropped: a remote browser restarts its debugging connection, a gateway moves the page to a fresh tab (close code 4100), the network hiccups. Every new connection enables the same domains again, registers the launch payload's init script again and restores network emulation, so it looks like the old one. Each connection also brings the page's window to the front (Chrome 58 and later): a TV browser's page always has window focus, a page in a headless or background browser does not, and apps that wait for focus events never settle without it. The in-page agent lives in the document and is installed again only when a new document lacks it.

## What is sent again, and what never is

- **Reads** (`query`, `focused`, `tree`, screenshots, launch polling) are sent once more on the new connection: reading twice changes nothing.
- **Actions** (key presses, typed text, navigations) whose connection drops before the page answered fail with `LEGACY_CDP_CONNECTION_LOST`. Whether the page got them is unknown, and pressing a key twice moves focus twice, so toets never sends them again. The next call reconnects; the test fails at that step with the reason.
- A launch whose navigation was answered survives the connection dropping while the page loads: the driver polls `location.href` and `document.readyState` on the new connection until `waitUntil`. When the payload travels in an init script and the document loaded before the new connection registered it, the driver reloads once.

Connecting retries for 15 s (refused credentials fail at once, `LEGACY_CDP_CONNECT_FAILED`); a command waits 30 s at most (`LEGACY_CDP_TIMEOUT`). Close codes are logged, headers never.

## Crashes

When the page reports a crash (`Inspector.targetCrashed`), the call in flight and every later one fail with `LEGACY_CDP_PAGE_CRASHED`, until the next `launch` navigates the page again (a new renderer). Old engines crash on memory pressure: the app logs say what it did last.

## Trap: one DevTools client per page

Most engines and services admit one DevTools client per page. A DevTools window open on the same page (or a second test run) takes it: the endpoint lists no page, or the connection closes. Close other clients while tests run.
