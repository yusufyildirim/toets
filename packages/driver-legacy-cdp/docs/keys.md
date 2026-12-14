---
order: 3
---

# Keys on old engines

The key map is the web driver's: the [default map](../../driver-web/docs/keys.md#default-map), [presets](../../driver-web/docs/keys.md#presets) for Tizen and webOS, and per-key [overrides](../../driver-web/docs/keys.md#overrides). `WEB_KEY_PRESETS` is exported here too.

```ts
import { WEB_KEY_PRESETS, type LegacyCdpDriverOptions } from '@toets/driver-legacy-cdp';
import { platforms } from '@toets/test';

platforms.web<LegacyCdpDriverOptions>({
  driver: '@toets/driver-legacy-cdp',
  keys: { ...WEB_KEY_PRESETS.webos, CHANNEL_UP: null, CHANNEL_DOWN: null },
});
```

A press is `Input.dispatchKeyEvent` as Chrome 47 takes it: `rawKeyDown`, a `char` event for keys that produce text (SELECT), then `keyUp`, each with `windowsVirtualKeyCode` (`keyCode`, `which`) and `keyIdentifier` (`Up`, `Enter`, `U+2719`). Old apps read `keyCode`; `key` reaches only engines that have `KeyboardEvent.key` (Chrome 51 and later). No modifiers and no editing commands are ever sent. A long press repeats `rawKeyDown` with `autoRepeat` after `keyRepeat.delayMs` every `keyRepeat.intervalMs`.

A press whose connection drops is not sent again: see [connection](./connection.md).
