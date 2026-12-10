---
"@computesdk/tenki": patch
---

Add an opt-in `user` provider option (for example `luxor({ user: "root" })`) that runs commands and native file calls as that guest account. File calls then reach any path the account can, not only the workdir. Unset keeps today's behavior. Requires `@luxorai/sandbox` ^1.12.0.
