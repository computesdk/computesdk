---
'@computesdk/sandbox-cli': patch
'@computesdk/secure-exec': patch
'@computesdk/sprites': patch
'@computesdk/styne': patch
'@computesdk/superserve': patch
'@computesdk/tangle': patch
'@computesdk/tensorlake': patch
'@computesdk/uno': patch
'@computesdk/upstash': patch
'@computesdk/vercel': patch
---

Command timeouts follow the runCommand contract. A command with no `timeout` is no longer cut off by an adapter default, a vendor cap or an HTTP request timeout. Long or untimed commands run as background shell jobs where one request can't wait that long. A command that runs past its `timeout` is killed and returns exit code 124 instead of throwing or returning 137.
