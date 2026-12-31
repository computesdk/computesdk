---
"computesdk": patch
"@computesdk/cli": patch
---

Sizes take either spelling everywhere, in any case: a size class (`lg`) and its platform name (`large`) are the same size.

- `sizeClass: 'large'` is `sizeClass: 'lg'`, and adapters and size resolvers still only see `lg`. New exports: `INSTANCE_SIZE_NAMES` and `canonicalInstanceSizeClass`.
- The hosted `platform()` provider takes `size: 'lg'` as well as `size: 'large'`, and gains the missing `xsmall`. It now also takes `sizeClass`, sent as the platform `size`.
- The CLI's `--size` (create, route, move, resize) and `--cap` take either spelling and send the platform name. Their help lists both spellings and says that a Mac with no size gets each provider's smallest Mac, not `medium`.
