---
"daemond": patch
---

Keep the delayed group `SIGKILL` for a timed-out job after its wrapper shell exits, so a descendant that ignores `SIGTERM` can't outlive the job's deadline.
