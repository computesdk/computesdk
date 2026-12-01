# @computesdk/mastra

A [Mastra](https://mastra.ai) workspace sandbox backed by [ComputeSDK](https://computesdk.com). Agent commands and background processes run on any provider the ComputeSDK platform routes to (E2B, Daytona, Modal, Vercel, ...).

## Setup

```bash
npm i @computesdk/mastra @mastra/core
```

Set `COMPUTESDK_API_KEY`, or pass `apiKey`. Requires `@mastra/core` 1.80 or later.

## Usage

```ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { ComputeSDKSandbox } from '@computesdk/mastra';

const workspace = new Workspace({
  sandbox: new ComputeSDKSandbox({
    create: { providerOrder: ['e2b', 'daytona'] },
    env: { NODE_ENV: 'development' },
    timeout: 120_000,
  }),
});

const agent = new Agent({
  name: 'dev-agent',
  model: 'anthropic/claude-sonnet-4-6',
  instructions: 'You are a coding assistant.',
  workspace,
});
```

- `create` takes the platform's sandbox options: `size`, `providerOrder`, `maxPrice`, `envs`, `timeout`, `templateId`, ...
- `sandboxId` attaches to a running sandbox instead of creating one.
- `stop()` kills this instance's background processes and keeps the sandbox, so `start()` reconnects to it. `destroy()` deletes the sandbox.
- `sandbox.processes` spawns background processes with streaming output, stdin, `wait()` and `kill()`.
- `sandbox.instance` is the underlying `computesdk` sandbox, for filesystem and preview URLs.
