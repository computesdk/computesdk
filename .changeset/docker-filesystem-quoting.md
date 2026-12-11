---
'@computesdk/docker': patch
---

Quote filesystem paths for `/bin/sh` in every operation. Paths with spaces, `$`, backticks or a leading dash no longer split on `dirname` or expand as shell code.
