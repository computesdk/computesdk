---
"@computesdk/sail": patch
"@computesdk/tensorlake": patch
"@computesdk/microsandbox": patch
"@computesdk/miosa": patch
---

Add a `./metadata` entry (`sailMetadata`, `tensorlakeMetadata`, `microsandboxMetadata`, `miosaMetadata`) that answers `sizes`, `regions` and `sandbox.lifetime` exactly as the adapter does, without loading the provider's SDK or native binding. Callers that only price, size or route — a platform listing what each provider sells — no longer carry the SDK.
