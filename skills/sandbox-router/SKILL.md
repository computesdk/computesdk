---
name: sandbox-router
description: Use the hosted ComputeSDK Sandbox Router through the TypeScript SDK, compute CLI, REST API or MCP. Discover sandbox providers, choose managed or bring-your-own-key capacity, preview placement and run commands in routed sandboxes.
---

# ComputeSDK Sandbox Router

The Router places sandboxes using your organization's ComputeSDK settings.
Managed accounts bill the organization's ComputeSDK credit. Bring-your-own-key
(BYOK) accounts bill through the vendor.

## Implement the hosted Router in TypeScript

Use Node.js 22 or later. Create an organization API key in **Settings → API keys**
in the [ComputeSDK dashboard](https://platform.computesdk.com) and keep it in your
server environment.

```sh
npm install computesdk
npm install --save-dev tsx
export COMPUTE_API_KEY="your_org_api_key"
```

Save as `sandbox.mts` and run `npx tsx sandbox.mts`.

```typescript
import { compute } from 'computesdk';

const sandbox = await compute.instances.create({ size: 'small' });
try {
  const info = await sandbox.getInfo();
  console.log('Placed on:', info.metadata?.provider);

  const result = await sandbox.runCommand('echo hello');
  if (result.exitCode !== 0) {
    throw new Error(`Command exited ${result.exitCode}: ${result.stderr}`);
  }
  console.log(result.stdout.trim());
} finally {
  await sandbox.destroy();
}
```

The exported `compute` client uses your organization's saved Sandboxes router.
Configure its managed order and BYOK mode in the dashboard under **Settings →
Sandboxes**. To use specific connected keys for one TypeScript request, add
`providerOrder: ['e2b', 'modal']` to the create options. This overrides the saved
router and tries those BYOK providers in order. For a managed provider pin on
one request, use the CLI or REST below.

## Use the hosted Router from the CLI

Install `npm install -g @computesdk/cli` and run `compute login` or set
`COMPUTE_API_KEY`. The default `run` command creates a sandbox, executes the
command and destroys the sandbox.

```sh
compute sandboxes options --json
compute sandboxes route --size small --json
compute sandboxes run --size small -- echo hello
```

Add `--provider e2b` to narrow placement to one provider. Add `--managed` or
`--byok` to require that account mode. Use the `compute-sandboxes-cli` skill
for files, previews, snapshots and detached processes.

## Use the hosted Router from REST

Send `Authorization: Bearer $COMPUTE_API_KEY` to
`https://platform.computesdk.com`. The following Bash example uses `curl` and
`jq` to create through the saved router, run a command and destroy the sandbox.

```bash
set -euo pipefail
api=https://platform.computesdk.com/api/v1/sandboxes
auth="Authorization: Bearer ${COMPUTE_API_KEY:?Set COMPUTE_API_KEY}"

sandbox_id=$(curl -fsS -H "$auth" -H 'Content-Type: application/json' \
  -d '{"size":"small"}' "$api" | jq -er '.sandbox.id')
trap 'curl -fsS -X DELETE -H "$auth" "$api/$sandbox_id" >/dev/null' EXIT

curl -fsS -H "$auth" -H 'Content-Type: application/json' \
  -d '{"command":"echo hello"}' "$api/$sandbox_id/commands" |
  jq -er 'if .exitCode == 0 then .stdout else error(.stderr) end'
```

For a managed E2B pin, add
`"only":["e2b"],"byok":"off"` to the create body. To preview that request, use
`GET /api/v1/sandboxes/quote?size=small&only=e2b&byok=off`.

## Discover providers and preview placement

Use the [provider catalog](references/providers.md) for provider IDs and
starter commands. Check your organization's current routes before choosing a
provider.

| Need | CLI | MCP | REST |
| --- | --- | --- | --- |
| Managed offers, sizes and rates, and connected provider readiness | `compute sandboxes options --json` | `sandboxes_get_options` | `GET /api/v1/sandboxes/options` |
| Every provider the org may connect, including those without a key | `compute byok list --json` | `providers_list` | `GET /api/v1/providers` |
| Preview placement for a request | `compute sandboxes route --provider e2b --size small --json` | `get_quote` | `GET /api/v1/sandboxes/quote` |

Routes vary by org, account mode, size and region. Use the canonical provider
IDs returned by discovery. A quote previews placement without reserving
capacity. Actions eligibility is separate and is available
through `compute actions providers` or `actions_list_providers`.

For MCP, [connect the remote server](https://github.com/computesdk/computesdk/blob/main/docs/platform/mcp.md).
Use `create_sandbox`, then `run_command` or `start_process`, and finish with
`destroy_sandbox`. See the [routing guide](https://github.com/computesdk/computesdk/blob/main/docs/guides/routing.md)
for saved routing and placement options.

## Alternative: use a direct SDK adapter

Use a direct adapter when the app owns the vendor credentials or the sandbox
runs locally. Run `npm install @computesdk/just-bash`, save this example as
`direct.mts`, and run `npx tsx direct.mts`. It needs no API key.

```typescript
import { compute } from 'computesdk';
import { justBash } from '@computesdk/just-bash';

const client = compute({ provider: justBash({}) });
const sandbox = await client.instances.create();
try {
  const result = await sandbox.runCommand('echo hello');
  if (result.exitCode !== 0) {
    throw new Error(`Command exited ${result.exitCode}: ${result.stderr}`);
  }
  console.log(result.stdout.trim());
} finally {
  await sandbox.destroy();
}
```

Use the `computesdk` skill and the provider's skill for direct vendor adapters,
their credentials and provider-specific options.
