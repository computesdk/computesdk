---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/e2b": patch
"@computesdk/lelantos": patch
"@computesdk/lumicage": patch
"@computesdk/k8s": patch
---

Deepen the factory create seam: adapters can now declare `createOptions: { strip }` in `defineProvider`, and the factory removes those standard fields before `create` runs (factory-owned `signal`/`volumes`/`egress` are never stripped, unknown keys still pass through untouched). The shared helpers behind it — `drainPaginator` and `imageForCreate` — are exported from `computesdk` / `@computesdk/provider`, replacing the per-adapter copies in e2b, lelantos, and lumicage; k8s delegates its `imageForCreate` to the shared precedence (its public signature is unchanged). E2B adopts the declaration for the standard fields its create never reads. No behavior change for adapters that do not declare `createOptions`.
