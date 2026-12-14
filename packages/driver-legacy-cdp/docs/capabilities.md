---
order: 5
---

# Capabilities

The same as [`@toets/driver-web`](../../driver-web/docs/capabilities.md), except:

| Capability        | Legacy CDP driver                                                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text.input`      | yes, through `char` key events, the only text input Chrome 47 has: `keypress`, `beforeinput` and `input` fire per character (with the web driver, `keypress` does not); `keydown` does not fire |
| `video`           | no: recording is not supported yet, tests that need it are skipped                                                                                                                              |
| `logs`            | yes: `Console.messageAdded` on Chrome 47, console calls, uncaught exceptions and browser log entries (failed loads) on Chrome 56 and later                                                      |
| `platform.events` | yes: `network-lost`/`network-restored` through `Network.emulateNetworkConditions` (kept across reconnects); `suspend`/`resume` as with the web driver                                           |

Element screenshots are cropped on the test host out of a viewport screenshot: old engines capture the viewport only.
