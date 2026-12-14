---
'@toets/core': minor
'@toets/driver-web': minor
---

`@toets/core/web` holds what web drivers share: the in-page agent (also as an ES5 script, `AGENT_SCRIPT`, for drivers evaluating code over CDP on engines as old as Chrome 47), the key maps and the launch URL helpers. `@toets/driver-web` uses it unchanged. `WEB_KEY_PRESETS` (`tizen`, `webos`) holds the key codes of TV runtimes, to spread into a web app's `keys`; `@toets/driver-web` exports it too.
