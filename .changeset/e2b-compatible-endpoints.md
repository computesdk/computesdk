---
'@computesdk/e2b': patch
---

Support E2B-compatible deployments with custom API keys and control-plane URLs. Require `e2b` 2.40.0 or later in the 2.x series so the SDK does not forward an ambient `E2B_ACCESS_TOKEN` to those deployments.
