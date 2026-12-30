---
"@computesdk/archil": patch
"@computesdk/daytona": patch
"@computesdk/isorun": patch
"@computesdk/microsandbox": patch
"@computesdk/modal": patch
"@computesdk/namespace": patch
"@computesdk/promigence": patch
"@computesdk/run-cloud": patch
---

Declare `sandbox.ociImages` in the adapter and its `./metadata` entry: create's `image` boots any public OCI image (`daytona` and `daytona-v0` both). The Run Cloud README now says so too; it had described `image` as a registered image only.
