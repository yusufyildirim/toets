---
'@toets/test': minor
'@toets/core': minor
'@toets/mock': minor
---

Native traces show the app's console and network: on Android TV and tvOS, the trace viewer's and UI mode's Console and Network tabs now fill in at the right place in the timeline, as on web. The mirror page replays each app log entry from the SDK (`logs` domain) as a console message, an uncaught error as a page error with the app's own stack, and each mock server exchange as a request with its real duration, status, headers and body. Replaying adds no actions or steps, runs only while a trace records, and is capped per test (5000 log entries, 1000 requests, 50 MB of bodies, no audio or video bodies) with a `warning` annotation. Web traces are unchanged. The mirror page now gets each frame's pseudo-DOM through a binding, so its own frame fetches no longer show in the Network tab.

`@toets/mock` adds `MockServer.onExchange(listener)`, reporting each exchange as it starts and finishes, and `bodyCompressed` on recorded responses, `true` when the body still has its `content-encoding` (it could not be decoded). `@toets/core` adds `AppRuntime.onLog` and `AppRuntime.onExchange` for runners, the optional `MockServerLike.onExchange` with the `MockExchange`, `MockExchangeResponse` and `MockExchangeEvent` types, `kind` and `stack` on `LogEntry`, and `FakeMockServer.begin` for exchanges that stay in flight.
