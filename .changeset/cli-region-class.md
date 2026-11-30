---
"@computesdk/cli": patch
---

`compute sandboxes create`, `run`, `new` and `route` take `--region-class <areas>` (standard areas in preference order, e.g. `us-west,us-east`) and `--region-only` (strict: fail if no listed area fits), matching the API's and MCP's `regionClass` and `regionMode`.
