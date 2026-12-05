---
"daemond": patch
---

Keep the seed daemon running when a socket client disconnects while the daemon is writing to it. The unhandled socket error used to kill the daemon.
