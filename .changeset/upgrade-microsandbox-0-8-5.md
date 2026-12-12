---
"@computesdk/microsandbox": patch
---

Upgrade `@computesdk/microsandbox` to `microsandbox@^0.8.5`.

- Isolate provider instances so multiple API keys, cloud profiles, or mixed local/cloud providers work concurrently.
- Add `computeType` (`performance` | `shared`), `requestTimeoutMs`, `home`, and `configPath` config options with backend validation.
- Split local and cloud capabilities: local adds interactive processes, pause/resume, and live full-memory fork snapshots; cloud advertises disk-only snapshots.
- Fix cloud volume creation via storage quotas, add volume labels and list limits, and make snapshot, volume, and file deletes idempotent.
