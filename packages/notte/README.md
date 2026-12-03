# @computesdk/notte

Notte browser adapter for ComputeSDK. Create cloud browser sessions and connect over CDP.

## Install

```bash
npm install @computesdk/notte
```

Configure the `notte` adapter with `NOTTE_API_KEY`.

Pass `region` to send every API call to a regional host, e.g. `notte({ region: 'us-east' })` uses `https://us-east.notte.cc`. Without it the adapter uses `NOTTE_API_URL`, or `https://api.notte.cc` if that is unset. `baseUrl` overrides both.

Create a session with `.session.create()` and use its `connectUrl` with a CDP client. Release it with `.session.destroy(sessionId)` when finished.

---

[Browser providers](https://www.computesdk.com/providers/browsers) · [Public benchmarks](https://www.computesdk.com/benchmarks)
