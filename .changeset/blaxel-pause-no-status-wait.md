---
"@computesdk/blaxel": patch
---

`pause()` returns as soon as the sandbox accepts `POST /standby`, instead of polling the control plane until it reports STANDBY. That state lags the sandbox by several seconds, so pause measured the lag rather than the pause, and could hit the 60 s timeout. A failed or refused standby call now fails `pause()`.
