# @computesdk/cloudbrowser

Create a dedicated managed Chrome browser and connect to it over CDP.

## Use the adapter

Install `@computesdk/cloudbrowser` and set `CLOUDBROWSER_API_KEY` to an API token with `rest:read`, `rest:manage`, and `rest:links`. See the [Cloudbrowser API guide](https://cloudbrowser.tv/docs/api-tokens) for token setup.

```typescript
import { cloudbrowser } from '@computesdk/cloudbrowser';

const provider = cloudbrowser({});
const session = await provider.session.create();

try {
  // Pass session.connectUrl to your CDP client.
} finally {
  await session.destroy();
}
```

The adapter creates browsers with a reserved `ComputeSDK` name and only manages those browsers. Keep that generated name for lookup and cleanup. Looking up or deleting an existing browser with a different name throws an ownership error. `getById()` returns `null` when Cloudbrowser returns HTTP 404, and `destroy()` handles that case as already deleted.

`list()` includes managed browsers throughout their lifecycle and skips browsers being deleted. ComputeSDK's `running` status also covers paused browsers and browsers transitioning between running states. Read `session.getInstance().status` for the exact Cloudbrowser state. A CDP connection requires the native state to be `running`. Resume a paused browser from Cloudbrowser before reconnecting.

Treat the CDP URL as a credential. Call `destroy()` when you are done. It deletes the dedicated browser and its saved profile.

Browsers use automatic idle pause by default. Set `keepAlive: true` when creating a session to turn off idle pause. Workspace usage and billing limits still apply.

See [example-cloudbrowser.ts](./example-cloudbrowser.ts) for the full Playwright example.
