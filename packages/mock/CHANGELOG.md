# @toets/mock

## 0.5.0

### Minor Changes

- 4caa1d8: Native traces show the app's console and network: on Android TV and tvOS, the trace viewer's and UI mode's Console and Network tabs now fill in at the right place in the timeline, as on web. The mirror page replays each app log entry from the SDK (`logs` domain) as a console message, an uncaught error as a page error with the app's own stack, and each mock server exchange as a request with its real duration, status, headers and body. Replaying adds no actions or steps, runs only while a trace records, and is capped per test (5000 log entries, 1000 requests, 50 MB of bodies, no audio or video bodies) with a `warning` annotation. Web traces are unchanged. The mirror page now gets each frame's pseudo-DOM through a binding, so its own frame fetches no longer show in the Network tab.
  
  `@toets/mock` adds `MockServer.onExchange(listener)`, reporting each exchange as it starts and finishes, and `bodyCompressed` on recorded responses, `true` when the body still has its `content-encoding` (it could not be decoded). `@toets/core` adds `AppRuntime.onLog` and `AppRuntime.onExchange` for runners, the optional `MockServerLike.onExchange` with the `MockExchange`, `MockExchangeResponse` and `MockExchangeEvent` types, `kind` and `stack` on `LogEntry`, and `FakeMockServer.begin` for exchanges that stay in flight.

### Patch Changes

- 202a580: Package `homepage` points at the package's page on the docs site (https://yusufyildirim.github.io/toets/), and every README links to it.
- Updated dependencies [279ba0c]
- Updated dependencies [202a580]
- Updated dependencies [7e454ee]
- Updated dependencies [9402c00]
- Updated dependencies [4caa1d8]
- Updated dependencies [e138a0c]
- Updated dependencies [6fdf5a9]
- Updated dependencies [b8be412]
  - @toets/core@0.5.0
  - @toets/protocol@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [80366a3]
- Updated dependencies [65a27a1]
  - @toets/core@0.4.0
  - @toets/protocol@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [e75a122]
- Updated dependencies [d1ed8c3]
  - @toets/core@0.3.0
  - @toets/protocol@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [a6ff1a2]
  - @toets/core@0.2.0
  - @toets/protocol@0.2.0

## 0.1.0

### Minor Changes

- 9fbc939: Initial release.

### Patch Changes

- Updated dependencies [9fbc939]
  - @toets/core@0.1.0
  - @toets/protocol@0.1.0
