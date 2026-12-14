---
order: 4
---

# Connection, reconnects and crashes

The driver holds one DevTools WebSocket to the page and opens a new one whenever it dropped: a remote browser restarts its debugging connection, a gateway moves the page to a fresh tab (close code 4100), the network hiccups. Every new connection enables the same domains again, registers the launch payload's init script again and restores network emulation, so it looks like the old one. Each connection also brings the page's window to the front (Chrome 58 and later): a TV browser's page always has window focus, a page in a headless or background browser does not, and apps that wait for focus events never settle without it. The in-page agent lives in the document and is installed again only when a new document lacks it.

## What is sent again, and what never is

- **Reads** (`query`, `focused`, `tree`, screenshots, launch polling) are sent once more on the new connection: reading twice changes nothing. A read whose document was replaced while it ran (a navigation) is read again in the new document.
- **Actions** (key presses, typed text, `deleteBackward` and the selection and deletion of `fill`, `suspend` and `resume`, navigations) whose connection drops before the page answered fail with `LEGACY_CDP_CONNECTION_LOST`. Whether the page got them is unknown, and deleting or pressing twice does it twice, so toets never sends them again, nor in a new document (`LEGACY_CDP_EVALUATE_FAILED`). The next call reconnects; the test fails at that step with the reason. Only a command that never left (the socket was already closing) is sent on the new connection.
- **A key press** happens on one connection. When it fails after the key went down, the key is released on that connection if it is still open, and the press fails with its own error; it never reconnects to release it.
- A launch whose navigation was answered survives the connection dropping while the page loads: the driver polls `location.href` and `document.readyState` on the new connection until `waitUntil`, also while redirects replace the document. When the payload travels in an init script and the document loaded before the new connection registered it, the driver reloads once, and waits for the new document: before PlzNavigate (Chrome 47) the old one answers for a moment. The engine's error page (`chrome-error://`, or `data:text/html,chromewebdata` before Chrome 60) fails the launch at once.

Connecting retries for 15 s (refused credentials fail at once, `LEGACY_CDP_CONNECT_FAILED`); a command waits 30 s at most (`LEGACY_CDP_TIMEOUT`). `stop()` cancels a connect in flight and closes what it opened, so the page's DevTools slot is free for the next client. Close codes are logged, headers never.

## Crashes

When the page reports a crash (`Inspector.targetCrashed`), the call in flight and every later one fail with `LEGACY_CDP_PAGE_CRASHED`, until the next `launch` navigates the page again (a new renderer). That launch also applies network emulation again when restoring it failed in the crash, so a test that went offline never leaves the next one offline. Old engines crash on memory pressure: the app logs say what it did last.

## Trap: one DevTools client per page

Most engines and services admit one DevTools client per page. A DevTools window open on the same page (or a second test run) takes it: the endpoint lists no page, or the connection closes. Close other clients while tests run.
