---
name: computesdk-router
description: Use the hosted ComputeSDK Sandbox Router through the TypeScript SDK, compute CLI, REST API or MCP. Discover sandbox providers, choose managed or bring-your-own-key capacity, preview placement and run commands in routed sandboxes.
---

# ComputeSDK Sandbox Router

The Router places sandboxes using your organization's ComputeSDK settings.
Managed accounts bill the organization's ComputeSDK credit. Bring-your-own-key
(BYOK) accounts bill through the vendor. Use `compute login` for CLI access or
set `COMPUTE_API_KEY` in your server environment for the CLI, SDK or REST API.

## Discover providers

Use the [provider catalog](references/providers.md) for provider IDs and
starter commands. Check your organization's current routes before choosing a
provider.

| Need | CLI | MCP | REST |
| --- | --- | --- | --- |
| Managed offers, sizes and rates, and connected provider readiness | `compute sandboxes options --json` | `sandboxes_get_options` | `GET /api/v1/sandboxes/options` |
| Every provider the org may connect, including those without a key | `compute byok list --json` | `providers_list` | `GET /api/v1/providers` |
| Preview placement for a request | `compute sandboxes route --provider e2b --size small --json` | `get_quote` | `GET /api/v1/sandboxes/quote` |

Routes vary by org, account mode, size and region. Use the canonical provider
IDs returned by discovery. Actions eligibility is separate and is available
through `compute actions providers` or `actions_list_providers`.

## Use the TypeScript SDK

```sh
npm install computesdk
```

```typescript
import { compute } from 'computesdk';

const sandbox = await compute.instances.create({ size: 'small' });
try {
  const result = await sandbox.runCommand('echo hello');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

This uses the saved router. Passing `providerOrder: ['e2b']` uses the org's
connected E2B key for that request. The SDK's `providerOrder` is a BYOK order.
For a managed provider pin on one request, use the CLI or REST.

## Use the CLI or MCP

- `compute new e2b` narrows placement to E2B and honors the org's account
  mode. Add `--managed` or `--byok` to require that account mode.
- `compute sandboxes run --provider e2b -- echo hello` creates a sandbox,
  runs one command and cleans up after it. Use the `compute-sandboxes-cli`
  skill for exec, detached processes, files, previews and snapshots.
- To use MCP, [connect the remote server](https://github.com/computesdk/computesdk/blob/main/docs/platform/mcp.md).
  Use `create_sandbox`, then `run_command` or `start_process`, and finish with
  `destroy_sandbox`.

See the [routing guide](https://github.com/computesdk/computesdk/blob/main/docs/guides/routing.md)
for placement options and the `computesdk` skill for direct vendor SDKs.
