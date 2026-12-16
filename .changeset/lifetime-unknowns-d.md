---
"@computesdk/lightning": patch
"@computesdk/lithosbox": patch
"@computesdk/lumicage": patch
"@computesdk/miosa": patch
"@computesdk/namespace": patch
"@computesdk/opencomputer": patch
---

Resolve unknown sandbox lifetimes. MIOSA, Lightning, LithosBox, Namespace and OpenComputer now declare an unbounded lifetime, and LumiCage declares a 24 h maximum (1 h on Base). MIOSA runs a lifetime over 24 h as `always_on`. Lightning adds pause/resume for persistent sandboxes and kills commands at their `timeout`. Namespace adds `extendLifetime` and `config.timeout`. OpenComputer adds hibernate/wake pause and no longer sends `timeout` as its idle-hibernate timer (use the new `idleTimeout`).
