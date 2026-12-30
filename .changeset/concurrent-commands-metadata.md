---
"@computesdk/archil": patch
"@computesdk/boat": patch
"@computesdk/namespace": patch
"@computesdk/runloop": patch
"@computesdk/tensorlake": patch
"@computesdk/vercel": patch
---

Declare `sandbox.concurrentCommands` in the adapter and its `./metadata` entry: each `runCommand` is its own exec on the vendor, so overlapping calls run side by side.
