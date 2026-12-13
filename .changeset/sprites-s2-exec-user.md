---
"@computesdk/sprites": patch
---

Add a `user` option for Sprites 2: every command and file call runs as that account, such as `root`, instead of the image's default user. A Sprites 1 sprite fails the call rather than ignore the option.
