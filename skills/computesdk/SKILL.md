---
name: computesdk
description: Build sandbox applications in TypeScript with direct ComputeSDK provider adapters. Use for local sandboxes, provider credentials and SDK integrations that call a vendor directly. Use computesdk-router for org-managed placement.
---

# ComputeSDK direct sandbox SDK

Use a direct adapter when your application owns the vendor account or runs
sandboxes locally. Each adapter defines its own credentials, infrastructure
prerequisites and supported features.

## Pick a provider

Run `npx skills add computesdk/computesdk --list` to find the provider's skill.
It gives the adapter package and links to its exact setup and create options.
The [open-source SDK guide](https://github.com/computesdk/computesdk/blob/main/OPEN_SOURCE.md#configuration)
documents direct provider configuration and fallback between adapters.

## Run locally with just-bash

```sh
npm install computesdk @computesdk/just-bash
```

```typescript
import { compute } from 'computesdk';
import { justBash } from '@computesdk/just-bash';

const client = compute({ provider: justBash({}) });
const sandbox = await client.instances.create();
try {
  const result = await sandbox.runCommand('echo hello');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

For a cloud vendor, replace `justBash({})` with the provider factory from its
adapter package. Keep vendor credentials in the server environment. Pass the
resulting adapter to `compute({ provider })` for a scoped client or
`compute.setConfig({ provider })` to configure the shared client. Use
`providers: [...]` with `providerStrategy` and `fallbackOnError` to manage
placement across explicitly configured adapters inside your application.

## Common operations

- Use `client.instances.create()` for new code. `client.sandbox` is a deprecated
  alias.
- Use `sandbox.runCommand()` for a one-shot command and check its `exitCode`,
  `stdout` and `stderr`. Use `sandbox.filesystem` to move or inspect files.
- Use `sandbox.getUrl({ port })` only when the adapter supports ingress. Bind
  the server to `0.0.0.0` on that port.
- Check the adapter's documentation for snapshots, process streaming,
  reconnecting to an existing instance and provider-native options.
- Destroy the instance when finished. If create times out, inspect existing
  instances where supported before retrying, to avoid creating duplicates.

Use the `computesdk-router` skill when ComputeSDK should handle routing,
organization credentials or managed compute.
