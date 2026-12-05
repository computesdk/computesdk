---
"@computesdk/cli": patch
---

`compute {sandboxes,actions} settings set` gains `--weights`, `--fallback-strategy none|auto|cheapest`, `--[no-]byok-only` and `--byok-provider <provider>=first|fallback|only`, and `--routing custom`. `settings` prints the provider order, the custom split and each provider's BYOK mode from newer servers.
