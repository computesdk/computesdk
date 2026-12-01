// Generates blueprint/sandbox--computesdk.md — the guide `flue add computesdk`
// returns — with the adapter embedded verbatim from src/sandboxes/computesdk.ts,
// in the format of withastro/flue's blueprints/ (see sandbox--daytona.md there).
//
//   pnpm gen:blueprint
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const adapter = readFileSync(new URL('../src/sandboxes/computesdk.ts', import.meta.url), 'utf8').trimEnd();
const target = new URL('../blueprint/sandbox--computesdk.md', import.meta.url);

const guide = `---
{
  "kind": "sandbox",
  "version": 1,
  "website": "https://www.computesdk.com",
  "aliases": ["computesdk", "compute"]
}
---

# Add a Flue Sandbox Adapter: ComputeSDK

You are an AI coding agent installing the ComputeSDK sandbox adapter for a
Flue project. Follow these instructions exactly. Confirm with the user only
when something is genuinely ambiguous (e.g. an unusual project layout).

## What this adapter does

Wraps an already-created ComputeSDK instance (created with the user's own
\`computesdk\` client) into Flue's \`SandboxFactory\` interface. The user owns
the instance lifecycle; this adapter just adapts it.

Created without naming a provider, the instance is placed by the ComputeSDK
router: the user's organization's routing order, failover past a provider
that is down or hanging, and load spread across providers. The agent works
the same on whichever provider it lands on: the adapter uses the instance's
own working directory, reads and writes binary files exactly, runs commands
of any length, and reports a sandbox that dies mid-call as
\`SandboxDiedError\`.

## Where to write the file

Select the first existing source directory: \`<root>/.flue/\`, then \`<root>/src/\`,
then \`<root>/\`. Write the adapter to \`<source-dir>/sandboxes/computesdk.ts\`.

If neither feels right (uncommon layout, multiple workspaces, etc.), ask the
user before writing.

Create any missing parent directories.

## File contents

Write this file verbatim. Do not "improve" it — it conforms to the published
\`SandboxDriver\` contract.

\`\`\`ts
${adapter}
\`\`\`

## Required dependencies

This adapter imports from \`computesdk\`, so the user's project needs to
depend on it directly. If their \`package.json\` does not already list it,
add it:

\`\`\`bash
npm install computesdk@^4.1.27
\`\`\`

(Use the user's package manager — \`pnpm add\`, \`yarn add\`, etc. if their
lockfile indicates a different one.)

## Authentication

This adapter needs \`COMPUTE_API_KEY\` (a ComputeSDK organization API key) at
runtime. **Never invent a value for it** — it must come from the user. For
local development, a \`compute login\` session works in its place.

Use your judgment for where it should live. The project's conventions, an
\`AGENTS.md\`, or an existing setup (\`.env\`, \`.dev.vars\`, a secret manager,
CI vars, etc.) will usually tell you the right answer. If nothing in the
project gives you a clear signal, ask the user instead of guessing.

For reference: \`flue run\` loads the project's \`.env\` by default, and
\`--env <file>\` selects one alternate \`.env\`-format file. \`vite dev\` and the
built server read the shell environment (\`process.env\`).

## Wiring it into an agent

Here's what using this adapter looks like inside a Flue agent. If the
user is already working on an agent that this adapter is meant to plug
into, you can finish that work by wiring the adapter into it. Otherwise,
share this snippet so they can wire it up themselves.

\`\`\`ts
'use agent';
import { compute } from 'computesdk';
import { useModel, useSandbox } from '@flue/runtime';
import { computesdk } from '../sandboxes/computesdk'; // adjust path to match the user's layout

export function Assistant() {
	useModel('anthropic/claude-sonnet-4-6');
	useSandbox({
		// Lazy, per the SandboxFactory contract: constructing this object is
		// cheap; the instance is created once, inside createSandbox(), at
		// initialization — never on a re-render. \`timeout\` bounds how long it
		// lives (and bills) if nothing destroys it.
		async createSandbox(options) {
			const instance = await compute.instances.create({ timeout: 30 * 60_000 });
			return computesdk(instance).createSandbox(options);
		},
	});
	return 'You are a helpful assistant with a full sandbox.';
}
\`\`\`

Leave the provider unset to get the router's placement and failover. To
pin a provider anyway, pass \`providerOrder: ['e2b']\` (or several, tried in
order) to \`compute.instances.create\`.

The \`'use agent'\` directive at the top is what registers the module with
the application. Mount \`createAgentRouter(...)\` (from \`@flue/runtime/routing\`) in
\`app.ts\` only if the agent needs
an HTTP endpoint — \`flue run\` and \`dispatch()\` work without a mount.

## Verify

1. Run the user's typechecker (\`npx tsc --noEmit\` is a safe default) and
   confirm the new file has no errors.
2. Confirm the import path you used for the adapter matches where you
   actually wrote the file.
3. Tell the user the next steps: install \`computesdk\` (if you didn't),
   make sure \`COMPUTE_API_KEY\` is available at runtime (per the
   Authentication section above), and run
   \`flue run <path-to-the-agent-module> --message "..."\` (or \`vite dev\`
   for the full application) to try it.

When updating an existing integration, inspect and compare it against this complete current blueprint, apply every relevant change while preserving customizations, and then add or update the marker in the primary marked file. This comparison is required when the marker is missing.

## Upgrade Guide

### Version 1 — 2026-12-01

Initial version.
`;

mkdirSync(new URL('.', target), { recursive: true });
writeFileSync(target, guide);
console.log(`wrote ${target.pathname}`);
