---
"@computesdk/miosa": patch
---

`runCommand` and `getById` no longer fail with `runner request failed with 421 misdirected` for a sandbox that was created in another process, the usual case behind a gateway.

- **Sandboxes on the account API.** These ids start with any character, so they belong to no runner. The runner's 421 for them still names a runner hostname, one that doesn't resolve, and that name used to stop the fallback to the account API. Now any runner 421 for a sandbox whose origin isn't known goes to the account API, as a 404 always did.
- **Sandboxes on a runner the process can't reach.** If the account API doesn't own the sandbox either, or the sandbox is known to be regional, a 421 naming the sandbox's runner sends the request to that runner by its own hostname, `<tag>.run-<region>.miosa.ai`. This covers a process whose connection pool dropped that runner's address.

A runner answers 421 before it acts on a request, so the command can't run twice. Only another 421 re-sends it, at most three times. A connection error, a timeout or any other failure is reported as before and never re-sent.
