---
"@computesdk/e2b": patch
"@computesdk/modal": patch
"@computesdk/vercel": patch
"@computesdk/daytona": patch
"@computesdk/freestyle": patch
"@computesdk/railway": patch
"@computesdk/runloop": patch
"@computesdk/beam": patch
"@computesdk/tensorlake": patch
"@computesdk/namespace": patch
"@computesdk/codesandbox": patch
"@computesdk/cloudflare": patch
"@computesdk/superserve": patch
"@computesdk/gcp": patch
---

Keep provider rate limits recognisable: re-wrapped create errors (and some getUrl errors) now carry the original SDK error as `cause`, so its HTTP status, code and retry-after hint survive. E2B and Modal no longer report a rate limit (E2B `RateLimitError`/429, Modal gRPC `RESOURCE_EXHAUSTED`) as "quota exceeded"; Vercel names the HTTP status of an API error whose message is empty (a 429 reads "rate limited"); Superserve tells a rate limit apart from a quota; Cloud Run gateway errors carry `status` and `retryAfter`.
