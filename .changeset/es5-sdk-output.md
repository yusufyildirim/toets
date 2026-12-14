---
'@toets/sdk': patch
'@toets/protocol': patch
---

The SDK and the protocol's main entry ship ES5 syntax, so apps bundling them run on engines as old as Chrome 47 (Tizen 3) without transpiling `node_modules`. The protocol's Node-only entries keep modern syntax. On engines without `Node.isConnected` (Chrome 53 and older), `reportFocus()` now ignores detached elements instead of taking them as attached, and timer tracking no longer needs `Symbol.toPrimitive`.
