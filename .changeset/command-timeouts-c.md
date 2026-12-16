---
'@computesdk/getrollouts': patch
'@computesdk/givemeanode': patch
'@computesdk/gravixlayer': patch
'@computesdk/groundbox': patch
'@computesdk/heaven': patch
'@computesdk/hopx': patch
'@computesdk/inis': patch
'@computesdk/instabox': patch
'@computesdk/kedge': patch
'@computesdk/kosa8': patch
'@computesdk/kubi': patch
---

`runCommand` follows the command-timeout contract. With no `timeout`, a command runs until it finishes: nothing stops it at a vendor's per-exec limit or default. A command that needs more time than one vendor exec allows runs as a shell job, so only its own `timeout` stops it. A command stopped at its `timeout` returns exit code 124 instead of throwing.
