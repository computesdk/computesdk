---
"computesdk": patch
---

Wait for the shell process output pumps while the job log is still growing, instead of stopping after about four seconds, so large output on a slow sandbox is drained completely. An idle background child that keeps the pipe open is still released after the log stays quiet for a few seconds.
