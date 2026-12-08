---
"@computesdk/anchorbrowser": patch
---

`stealth: true` now also turns on Anchor's CAPTCHA solver alongside extra stealth when a proxy is active (Anchor rejects the solver without one), and `proxies: true` now requests a US Anchor proxy (`country_code: 'us'`) instead of one with no country. A new `hardware: 'mac'` provider option runs sessions on Anchor's Mac hardware, where available for the account; it is sent on every session create, including one with no options. `stealth: false` and `proxies: false` send the same params as before.
