# @computesdk/ai-sdk

Sandbox sessions for the [AI SDK](https://ai-sdk.dev) harness, backed by [ComputeSDK](https://computesdk.com). One package runs `HarnessAgent` sandboxes on any provider the ComputeSDK platform routes to (E2B, Daytona, Modal, Vercel, ...).

> **Note**: the AI SDK sandbox interfaces are experimental, and so is this package.

## Setup

```bash
npm i @computesdk/ai-sdk @ai-sdk/harness @ai-sdk/provider-utils
```

Set `COMPUTESDK_API_KEY`, or pass `apiKey`. Requires Node 22+.

## Usage

```ts
import { createComputeSDKNetworkSandboxSession } from '@computesdk/ai-sdk';

const networkSandboxSession = await createComputeSDKNetworkSandboxSession({
  ports: [3000],
  create: { providerOrder: ['e2b', 'daytona'] },
});
const sandboxSession = networkSandboxSession.restricted();

await sandboxSession.writeTextFile({ path: 'hello.txt', content: 'hi' });
const { stdout } = await sandboxSession.run({ command: 'cat hello.txt' });
console.log(stdout); // "hi"

const { url } = await networkSandboxSession.getPortEndpoint({ port: 3000, protocol: 'https' });
await networkSandboxSession.destroy();
```

- `create` takes the platform's sandbox options: `size`, `providerOrder`, `maxPrice`, `envs`, `timeout`, `templateId`, ...
- `template.prepare` runs once on a fresh sandbox with the restricted session. If it throws, the sandbox is destroyed.
- `resumeComputeSDKNetworkSandboxSession({ sandboxId })` attaches to a running sandbox.
- `createComputeSDKNetworkSandboxSessionFromNativeSandbox(sandbox)` wraps a sandbox you created with `computesdk` yourself. `stop()` and `destroy()` leave its lifecycle to you.

Sandbox sessions are typically used with [first-party tools](https://ai-sdk.dev/docs/ai-sdk-core/tools) or [`HarnessAgent`](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent).

## Limits

- `ports` lists the ports you plan to serve; `getPortEndpoint` returns the provider's preview URL for any port. Network policies are not supported.
- `stop()` destroys the sandbox. ComputeSDK has no paused state.
- Commands over 60 KiB and files over 1 MiB are staged through files in `/tmp` to stay under the platform's request limits.
