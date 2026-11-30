---
'@toets/driver-tvos': patch
---

Fix `fill` on a tvOS email field failing with `TVOS_NO_TEXT_FIELD` on slow simulators: walking the previously-used-emails list to "Enter New..." no longer eats the keyboard-open window, and the keyboard is checked once more before giving up.
