# Adding a New Sandbox Provider

This guide walks you through creating a new provider package for ComputeSDK.

## Before You Start

- **Node.js** >= 18 and **pnpm** >= 9 are required
- Familiarize yourself with the provider you're integrating (API docs, SDK, auth model)

### Scope: no core SDK changes

A provider PR adds a provider. It must not modify the SDK core. Confine your changes to
these paths:

| Path | What goes there |
|---|---|
| `packages/my-provider/` | Your entire provider package |
| `docs/providers/my-provider.md` | Your docs page (§7) |
| `docs/SUMMARY.md` | The one nav line linking your docs page (§7) |
| `.changeset/<slug>.md` | Your changeset (§8) |
| `README.md` (root) | Your row in the provider table and package list |
| `skills/<provider>-sandbox/SKILL.md` | Generated agent skill for your adapter |

**Do not touch** anything else -- in particular:

- `packages/computesdk/` and `packages/provider/` -- the SDK core and provider framework.
  If your provider can't be expressed with the existing `defineProvider` interface, that's
  a framework gap: open an issue describing what you need, and don't work around it by
  editing core in your PR.
- Other providers' packages, shared tooling, root configs (`tsconfig.json`,
  `pnpm-workspace.yaml`, CI workflows), and lockfile edits beyond what `pnpm install`
  produces for your own package.

A PR that changes core alongside a new provider will be asked to split into two.

After writing the package README, run `node scripts/generate-sandbox-skills.mjs`
and include your adapter's generated skill. See [the skills catalog](skills/README.md).

## 1. Scaffold the Package

Create a new directory under `packages/`:

```
packages/my-provider/
├── package.json
├── tsconfig.json
├── tsup.config.ts
├── vitest.config.ts
├── README.md
└── src/
    ├── index.ts
    └── __tests__/
        └── index.test.ts
```

### package.json

```json
{
  "name": "@computesdk/my-provider",
  "version": "1.0.0",
  "description": "My Provider for ComputeSDK - brief description of capabilities",
  "author": "Your Name",
  "license": "MIT",
  "main": "./dist/index.js",
  "module": "./dist/index.mjs",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.mjs",
      "require": "./dist/index.js"
    }
  },
  "files": ["dist"],
  "scripts": {
    "build": "tsup",
    "clean": "rimraf dist",
    "dev": "tsup --watch",
    "test": "vitest run",
    "test:watch": "vitest watch",
    "test:coverage": "vitest run --coverage",
    "typecheck": "tsc --noEmit",
    "lint": "eslint"
  },
  "keywords": [
    "computesdk",
    "provider",
    "sandbox",
    "code-execution",
    "cloud",
    "compute"
  ],
  "dependencies": {
    "@computesdk/provider": "workspace:*",
    "computesdk": "workspace:*",
    "my-provider-sdk": "^1.0.0"
  },
  "devDependencies": {
    "@computesdk/test-utils": "workspace:*",
    "@types/node": "^20.0.0",
    "@vitest/coverage-v8": "^1.0.0",
    "eslint": "^8.37.0",
    "rimraf": "^5.0.0",
    "tsup": "^8.0.0",
    "typescript": "^5.0.0",
    "vitest": "^1.0.0"
  },
  "repository": {
    "type": "git",
    "url": "https://github.com/computesdk/computesdk.git",
    "directory": "packages/my-provider"
  },
  "homepage": "https://www.computesdk.com",
  "bugs": {
    "url": "https://github.com/computesdk/computesdk/issues"
  }
}
```

### tsconfig.json

```json
{
  "extends": "../../tsconfig.json",
  "compilerOptions": {
    "outDir": "./dist",
    "rootDir": "./src"
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist"]
}
```

### tsup.config.ts

```typescript
import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
})
```

### vitest.config.ts

```typescript
import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    coverage: {
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        '**/*.d.ts',
        '**/*.config.*'
      ]
    }
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src')
    }
  }
})
```

The `pnpm-workspace.yaml` already includes `packages/*`, so your new package is automatically part of the workspace.

## 2. Implement the Provider

Use `defineProvider` from `@computesdk/provider` to define your provider. It takes two type parameters -- `TInstance` (your provider's native sandbox object) and `TConfig` (your configuration type) -- and an object with your provider name and method implementations.

```typescript
// src/index.ts
import { defineProvider } from '@computesdk/provider';
import type { ProviderConfig } from '@computesdk/provider';
import type {
  CommandResult,
  InstanceInfo,
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
} from 'computesdk';

// 1. Define your configuration type
interface MyProviderConfig extends ProviderConfig {
  apiKey: string;
  region?: string;
  // etc
}

// 2. Define the provider
export const myProvider = defineProvider<any, MyProviderConfig>({
  name: 'my-provider',
  methods: {
    instances: {
      // --- Collection operations ---

      create: async (config, options) => {
        const sandbox = await myAPI.createSandbox(config.apiKey, options);
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config, instanceId) => {
        const sandbox = await myAPI.getSandbox(config.apiKey, instanceId);
        return sandbox ? { instance: sandbox, instanceId } : null;
      },

      list: async (config) => {
        const sandboxes = await myAPI.listSandboxes(config.apiKey);
        return sandboxes.map(s => ({ instance: s, instanceId: s.id }));
      },

      destroy: async (config, instanceId) => {
        await myAPI.destroySandbox(config.apiKey, instanceId);
      },

      // --- Instance operations ---

      runCommand: async (sandbox, command, args) => {
        const result = await myAPI.runCommand(sandbox.id, command, args);
        return {
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
        };
      },

      getInfo: async (sandbox) => ({
        id: sandbox.id,
        status: 'running',
        createdAt: new Date(sandbox.createdAt),
      }),

      getUrl: async (sandbox, options) => {
        return `https://${sandbox.id}.my-provider.com:${options.port}`;
      },
    },
  },
});
```

## 3. Sandbox Methods

Every provider must define the `InstanceMethods<TInstance, TConfig>` interface under `methods.instances` (`methods.sandbox` remains a deprecated alias). The methods below are all required keys, but not every provider can support every operation. For methods your provider doesn't support, throw a descriptive error explaining the limitation.

### Core methods (must be fully implemented)

| Method | Signature | Description |
|---|---|---|
| `create` | `(config, options?) => Promise<{ instance, instanceId }>` | Create a new sandbox |
| `getById` | `(config, instanceId) => Promise<{ instance, instanceId } \| null>` | Get sandbox by ID |
| `destroy` | `(config, instanceId) => Promise<void>` | Destroy a sandbox |
| `runCommand` | `(sandbox, command, args?, options?) => Promise<CommandResult>` | Run a shell command |
| `getInfo` | `(sandbox) => Promise<InstanceInfo>` | Get sandbox info |

### Methods that can throw "not supported"

If your provider can't support these, define them but throw a clear error:

| Method | Signature | Description |
|---|---|---|
| `list` | `(config) => Promise<Array<{ instance, instanceId }>>` | List all sandboxes |
| `getUrl` | `(sandbox, { port, protocol? }) => Promise<string>` | Get URL for a port |

```typescript
list: async () => {
  throw new Error('MyProvider does not support listing sandboxes.');
},
```

### Key return types

```typescript
interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface InstanceInfo {
  id: string;
  status: 'running' | 'stopped' | 'error';
  createdAt: Date;
}
```

## 3a. Lifetime and Pause (required)

The router uses these declarations to decide where a job can go ("I need 72
hours" only goes to a provider whose maximum timeout is at least 72 hours), so
every adapter declares them. The declaration is information only: the SDK never
refuses or shortens a `timeout` because of it. The conformance suite
(`runProviderTestSuite`) checks the declaration offline. See the
[adapter lifetime and lifecycle table](docs/reference/sandbox-lifetimes.md) for current coverage.
That table is generated from the declarations: run `pnpm lifetimes:table` after changing one (CI checks it).

### `lifetime` — always declared

The question it answers: if a caller sets a 48-hour timeout, will the provider
end the sandbox earlier (say at 24 hours) anyway? Only the provider's maximum
timeout counts. Idle stops, spend caps and credit pools don't.

| Declare | When |
|---|---|
| `{ maxMs, defaultMs?, maxMsByPlan? }` | The vendor documents a maximum timeout (docs, SDK validation, API schema). If it depends on the plan, list every plan's limit in `maxMsByPlan` (keys are plan names a user would recognise) and set `maxMs` to the lowest one. Take an optional `lifetimePlan` config and declare `lifetimeForPlan(name, lifetime, config.lifetimePlan)`, so a user who states their plan is held to that plan's limit. |
| `{ unbounded: true, defaultMs? }` | The vendor documents no maximum timeout, or a setting for no deadline ("runs until you delete it", "0 = never"), or the infrastructure is self-hosted. |
| `{ routed: true }` | Only the hosted platform provider. |
| `{ unknown: true, defaultMs? }` | The vendor doesn't document its maximum timeout. Silence in the docs is not evidence of no cap. Unknown providers never satisfy a minimum-lifetime request. |

- Cite the source (docs URL or SDK type) next to every `maxMs` / `unbounded`.
- `defaultMs` = what the adapter applies when the caller passes no `timeout`.
- An empty `lifetime: {}` doesn't type-check. Never leave it out.

### `create({ timeout })`

- Core refuses only `timeout <= 0` (`InstanceLifetimeError`), and turns
  `minLifetimeMs` into `timeout` after checking it against `maxMs`. The adapter
  never sees `minLifetimeMs`.
- Map `options.timeout ?? config.timeout ?? <default>` to the vendor's
  **absolute** lifetime field, in every create path (fresh, template, snapshot
  restore). Use `lifetimeSeconds(ms)` / `lifetimeMinutes(ms)` from
  `@computesdk/provider` (rounds up, at least 1).
- Send the timeout as given. Never shorten it to a cap: an account may allow
  more than the published limit, and the vendor rejects what it won't honor.
  Converting it to the vendor's no-deadline setting is fine when that gives at
  least the requested time.
- Never use `timeout` as an idle timer, a readiness/poll deadline, or an HTTP
  timeout. Those get their own config fields.

### `extendLifetime(instance, ms)` — when the vendor can move the deadline

The deadline moves **`ms` later**: a sandbox due at 3pm, extended by 1h, is due
at 4pm. Never shorten it, and never add a deadline to a sandbox that has none
(extend does nothing then).

- Read the current deadline fresh at extend time (the instance may have been
  reached through `getById`, or extended before), preferably from the vendor
  (`expires_at`, `endAt`, remaining TTL); else from its creation time and
  timeout.
- A vendor that sets "n from now" gets `extendFromNowMs(deadline, ms)`
  (`@computesdk/provider`); one that counts from creation gets its current
  total + `ms`; one that only adds time gets `ms`.
- If the adapter can't learn the current deadline, don't implement
  `extendLifetime` (it is then not `extendable`) rather than guess.
- Pass long values through rather than shortening them; a vendor that takes at
  most N per call may be called repeatedly.

### `pause` / `resume` — when the vendor has them

Implement both, with `pauseCapabilities: { memory }` (whether running processes
and memory survive). Hibernate/suspend + resume counts.

### `commandLimit` — always declared

How long one foreground `runCommand` can run through the adapter. A declaration
only: it doesn't change how commands run. Background commands aren't covered.

| Declare | When |
|---|---|
| `{ maxMs, defaultMs? }` | A cap documented by the vendor or evident in code (vendor exec limit, SDK or HTTP timeout, adapter constant) that holds even with a longer `timeout`. Node's `fetch` gives up after 300 s, so a command answered in one HTTP request is capped there. |
| `{ unbounded: true, defaultMs? }` | The vendor states commands have no time limit, or it is self-hosted and the adapter sets none. |
| `{ routed: true }` | Only the hosted platform provider. |
| `{ unknown: true, defaultMs? }` | Anything else. Silence in the docs is not evidence of no limit. |

`defaultMs` is where a command with no `timeout` is stopped, when that is sooner
than `maxMs` (or there is no maximum). Cite the source next to the declaration.

### `metadata.ts`

Adapters with a `./metadata` entry export the same lifetime, `extendable`,
pause, command limit and capability declarations (§3b) from it; `index.ts`
imports them from there, so the two can't drift. An adapter that declares any
§3b capability needs a `./metadata` entry: routers, the ComputeSDK platform
among them, read declarations there without loading the vendor SDK, and an
adapter without one reads as declaring nothing. A `metadata.test.ts` checks the
entry answers like the full adapter and imports nothing but
`@computesdk/provider` and `computesdk` types.

### Tests

Unit-test (mocked vendor SDK): the timeout → native field mapping (default,
rounding, restore path), `extendLifetime` and pause/resume.

## 3b. Capabilities

Each of these is a claim about the vendor, declared by the adapter and in
`./metadata`. Declaring nothing means the provider doesn't have it, so declare
one only when the adapter does all of it, and write next to the declaration why
the vendor qualifies (the API, the doc, or the live run it rests on). The
conformance suite (§5) exercises each declared capability live. Routers read
these declarations; there is no list to edit anywhere else.

### `snapshot.capabilities` — when a snapshot can seed a new instance

Implement `snapshot.create` / `list` / `delete`, and declare `capabilities`
(`SnapshotCapabilities`) only when both halves work: `snapshot.create` captures
a running instance, and `create({ snapshotId })` boots a **new** instance from
it. A vendor whose snapshots can only roll the same instance back declares
none.

| Field | Declare |
|---|---|
| `scope` | `rootfs` for the whole root filesystem; `volume` when only the volume at `path` survives |
| `memory` | Whether running processes and memory survive a restore |
| `destroysSource` / `source` | What `snapshot.create` leaves of the source: `kept`, `stopped` or `destroyed` |
| `excludes` | Paths in `scope` a restore doesn't keep (tmpfs `/tmp`, mounts) |
| `fork` | One snapshot boots any number of independent instances |
| `readiness` | `eventual` when `snapshot.create` returns before the snapshot can be restored; implement `waitUntilReady` then |
| `createOptions` | Create options the source instance needs for snapshots to work |

### `concurrentCommands: true` — when overlapping commands run together

Declare it when two `runCommand` calls on one instance, issued without waiting
for each other, run at the same time: each is its own exec on the vendor, and
neither fails or waits for the other. Leave it unset when the vendor runs one
command at a time or rejects an overlapping call, and until you have seen two
overlap: callers that need parallel commands (a CI job's setup steps, say) run
them one after another on a provider without it.

### `ociImages: true` — when create's `image` boots any public OCI image

Declare it when `create({ image })` boots any public image reference
(`node:24-bookworm`, `ghcr.io/org/app:tag`, a digest pin) as the instance,
building or converting it on first use if the vendor must. An `image` that
only names a template or an image registered with the vendor first doesn't
qualify.

### `docker` — when the vendor supplies a running Docker daemon

Declare `{ createOptions }` (`DockerCapabilities`) when a create with those
options boots an instance whose Docker daemon runs containers, with nothing to
install: a create flag, a vendor image that starts dockerd, or a mounted
daemon socket. A VM that merely lets a caller install and start dockerd
declares nothing.

## 4. Optional Methods

### Filesystem

If your provider supports file operations, add a `filesystem` object. If you omit it, the framework auto-generates "not supported" errors -- you don't need to handle that yourself.

```typescript
filesystem: {
  readFile: async (sandbox, path, runCommand) => {
    const result = await runCommand(sandbox, 'cat', [path]);
    return result.stdout;
  },
  writeFile: async (sandbox, path, content, runCommand) => {
    await runCommand(sandbox, 'sh', ['-c', `cat > '${path}' << 'EOF'\n${content}\nEOF`]);
  },
  mkdir: async (sandbox, path, runCommand) => {
    await runCommand(sandbox, 'mkdir', ['-p', path]);
  },
  readdir: async (sandbox, path, runCommand) => {
    // Parse and return FileEntry[]
  },
  exists: async (sandbox, path, runCommand) => {
    const result = await runCommand(sandbox, 'test', ['-e', path]);
    return result.exitCode === 0;
  },
  remove: async (sandbox, path, runCommand) => {
    await runCommand(sandbox, 'rm', ['-rf', path]);
  },
}
```

### Templates

For providers that support sandbox templates/images:

```typescript
methods: {
  instances: { /* ... */ },
  template: {
    create: async (config, options) => { /* ... */ },
    getById: async (config, templateId) => { /* ... */ },
    list: async (config) => { /* ... */ },
    destroy: async (config, templateId) => { /* ... */ },
  },
}
```

## 5. Write Tests

The `@computesdk/test-utils` package provides standard test suites that validate your provider against the full interface. Create `src/__tests__/index.test.ts`:

```typescript
import { runProviderTestSuite } from '@computesdk/test-utils';
import { myProvider } from '../index';

runProviderTestSuite({
  name: 'my-provider',
  provider: myProvider({ apiKey: process.env.MY_PROVIDER_API_KEY }),
  supportsFilesystem: true, // set to false if you didn't implement filesystem
  skipIntegration: !process.env.MY_PROVIDER_API_KEY,
});
```

With credentials, the suite checks each §3b declaration live: declared
`snapshot.capabilities` snapshot a running instance and restore it into a new
one (and a second, independent one with `fork`); `concurrentCommands` runs two
overlapping four-second commands and checks they started together;
`ociImages` boots `alpine:3.20` through `image` and reads its release file;
`docker` creates with its `createOptions` and runs that image through
`docker run`. A declaration the live run can't back up is a bug in the
declaration; run it through the Provider Test workflow (§10) before relying on
it.

## 6. Add a README

Create a `README.md` for your package that includes:

- What the provider does and its key features
- Installation instructions
- Configuration options (API keys, env vars, etc.)
- A usage example
- Supported runtimes and features
- Any limitations or caveats

See [packages/e2b/README.md](e2b/README.md) for a good example.

## 7. Add a Docs Page

Every provider gets a page in the published documentation site (GitBook), which lives in
the top-level [docs/](docs/) directory.

### Create `docs/providers/my-provider.md`

Start with the GitBook front matter block, then the page body. Copy the `layout` block
verbatim -- it's identical across every provider page -- and write your own `description`:

````markdown
---
description: >-
  My Provider for ComputeSDK - one or two sentences describing what the provider
  does and its key capabilities.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# My Provider

[My Provider](https://my-provider.com) provider for ComputeSDK - brief description.

## Installation & Setup

```bash
npm install @computesdk/my-provider
```

Add your My Provider credentials to a `.env` file:

```bash
MY_PROVIDER_API_KEY=your_my_provider_api_key
```

## Usage

```typescript
import { myProvider } from '@computesdk/my-provider';

const compute = myProvider({
  apiKey: process.env.MY_PROVIDER_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from My Provider!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface MyProviderConfig {
  /** My Provider API key - if not provided, will use MY_PROVIDER_API_KEY env var */
  apiKey?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
}
```
````

Keep the page focused on what a user needs to get running: install, credentials, a
working example, config options, and any provider-specific concepts or limitations. The
`tags:` front matter key (e.g. the `benchmarked` tag) and the benchmark embed are added by
maintainers once a provider has been benchmarked -- leave them out of your initial page.

### Register it in `docs/SUMMARY.md`

GitBook builds its navigation from [docs/SUMMARY.md](docs/SUMMARY.md). Add your page to
the `Providers` list, **in alphabetical order by display name**:

```markdown
* [Providers](providers/README.md)
  ...
  * [Modal](providers/modal.md)
  * [My Provider](providers/my-provider.md)
  * [Namespace](providers/namespace.md)
  ...
```

A page that isn't in `SUMMARY.md` won't appear in the docs site.

See [docs/providers/leap0.md](docs/providers/leap0.md) for a good example.

## 8. Add a Changeset

Releases are managed with [Changesets](https://github.com/changesets/changesets). Every PR
that adds or changes a published package needs one, or the package won't be versioned and
published.

Create `.changeset/<short-slug>.md` (any unique kebab-case filename works):

```markdown
---
"@computesdk/my-provider": patch
---

Add My Provider provider
```

### Bump type

**Never use `major`.** A new provider package is additive -- it can't break existing
consumers -- so a major bump is always wrong here.

| Bump | When |
|---|---|
| `patch` | **Default for a new provider package.** Use this unless a maintainer says otherwise. |
| `minor` | Only when a maintainer explicitly asks for it (e.g. a notable feature landing alongside the package). |
| `major` | Never. |

List only the package your PR adds. For a new provider that's exactly one entry --
`"@computesdk/my-provider"`. Never list `computesdk` or `@computesdk/provider`: a provider
PR doesn't change them (see [Scope](#scope-no-core-sdk-changes)), so they have nothing to
release.

## 9. Build and Verify

```bash
# Install dependencies
pnpm install

# Build the full dependency chain (provider framework first, then your package)
pnpm run build

# Or build just your package (after dependencies are built)
pnpm --filter @computesdk/my-provider run build

# Type check
pnpm --filter @computesdk/my-provider run typecheck

# Lint
pnpm --filter @computesdk/my-provider run lint

# Run tests
pnpm --filter @computesdk/my-provider run test
```

## 10. Live Provider Workflows

### Provider Test

The [Provider Test workflow](.github/workflows/provider-test.yml) runs one
provider package's tests, including live integration tests, on demand. It installs
dependencies, builds the monorepo, enables the live-test opt-ins, and runs
`pnpm --filter "./packages/<provider>" test`. Missing integration credentials fail
the run rather than silently skipping the live suite.

Provider keys load from the **Namespace vault**, matched to environment-variable
names found in that package's source. Vault values override same-named repo
secrets. Arrange the required vault entries before dispatch; never put credentials
in a workflow input, source file, log, or PR.

From a built checkout:

```bash
node packages/cli/dist/index.js actions dispatch computesdk/computesdk \
  --workflow .github/workflows/provider-test.yml --ref main \
  --inputs provider=<p> --json
```

Replace `<p>` with the package directory (for example, `e2b`); use your branch
instead of `main` to test an unmerged provider. With the CLI installed, use
`compute actions dispatch ...` instead. Keep the returned `runId` to inspect with
`compute actions run <runId> --json` or stream with
`compute actions logs <runId> --follow` after jobs start.

### Provider Setup

The [Provider Setup workflow](.github/workflows/provider-setup.yml) prepares
per-account size templates for providers whose CPU/RAM are fixed before sandbox
creation. It is idempotent by name: existing templates are skipped, missing ones
are built through the provider's template API. Existing non-ready builds are
reported, not silently replaced. Credentials load from the Namespace vault using
the same source-name matching as Provider Test.

| Input | Values / default |
| --- | --- |
| `provider` | Required: `superserve`, `novita`, `mosaic`, `e2b`, or `all` |
| `dry_run` | `true` by default: list existing resources and print planned builds without creating templates |
| `verify` | `false` by default: when enabled with `dry_run=false`, boot each template, check `nproc` and `/proc/meminfo`, and destroy the verification instance |

```bash
node packages/cli/dist/index.js actions dispatch computesdk/computesdk --workflow .github/workflows/provider-setup.yml --ref main --inputs provider=<p> dry_run=false verify=true --json
```

Or use `compute actions dispatch ...` with the CLI installed. `--inputs` takes
space-separated `key=value` pairs. A real run creates account resources and may
incur provider charges; start with `dry_run=true` to review the plan.

E2B and Novita build Node 22 templates at 1/2, 2/4, 4/8, and 8/16 vCPU/GiB,
named `csdk-node22-1cpu-2gb` through `csdk-node22-8cpu-16gb`. Superserve already
has its built-in 2/4 template and builds the other three sizes plus 1/256 MiB;
Mosaic builds only the 8/16 environment. E2B's standard `sizeClass` resolver uses
these team templates. Superserve, Novita, and Mosaic select them by `templateId`,
not by `sizeClass`. See [Sandbox sizes](docs/reference/sizes.md) for exact mappings.

## 11. Submit Your PR

Your PR should include:

- [ ] The new `packages/my-provider/` directory with all files listed above
- [ ] Passing `build`, `typecheck`, and `lint` checks
- [ ] Tests for all required sandbox methods
- [ ] A README with setup and usage instructions
- [ ] A docs page at `docs/providers/my-provider.md`, linked from `docs/SUMMARY.md`
- [ ] A changeset in `.changeset/` with a `patch` (or `minor`) bump -- never `major`
- [ ] **No changes outside the allowed paths** -- run `git diff --stat main` and confirm
      every file is in `packages/my-provider/`, `docs/`, `.changeset/`, or the root
      `README.md`. No edits to `packages/computesdk/` or `packages/provider/`.
      See [Scope](#scope-no-core-sdk-changes).

## Best Practices

**Validate config early.** Check API keys exist and provide helpful setup instructions in error messages:

```typescript
if (!config.apiKey) {
  throw new Error(
    'Missing API key for my-provider.\n\n' +
    'Get your key at https://my-provider.com/keys\n' +
    'Then pass it: myProvider({ apiKey: "xxx" })\n' +
    'Or set MY_PROVIDER_API_KEY in your environment.'
  );
}
```

**Handle errors gracefully.** Catch provider-specific errors and convert them to user-friendly messages.

**Use `escapeShellArg`** from `@computesdk/provider` when interpolating user input into shell commands, and always wrap it in double quotes (e.g. `` `cat "${escapeShellArg(path)}"` ``). The helper escapes `\`, `"`, `$`, and backticks but not spaces or metacharacters like `;` and `|`, so unquoted usage breaks on paths with spaces and is unsafe for user-controlled input.

**Support env var fallbacks.** Accept config via constructor params and fall back to environment variables:

```typescript
const apiKey = config.apiKey ?? process.env.MY_PROVIDER_API_KEY;
```

## Naming Conventions

| Item | Convention | Example |
|---|---|---|
| Package name | `@computesdk/{kebab-case}` | `@computesdk/my-provider` |
| Export name | camelCase, matches provider | `export const myProvider = ...` |
| Config type | `{PascalCase}Config` | `MyProviderConfig` |
| Directory | `packages/{kebab-case}` | `packages/my-provider` |

### Cloud vendors with several products

Most providers are one product, so they get one flat package (`@computesdk/e2b`,
`@computesdk/modal`). A cloud vendor that offers several compute products gets **one package
per vendor, with a subpath per product**:

```typescript
import { ec2 } from '@computesdk/aws/ec2';
import { agentcore } from '@computesdk/aws/agentcore';
import { cloudRun } from '@computesdk/gcp/cloud-run';
```

| Item | Convention | Example |
|---|---|---|
| Package | `@computesdk/{vendor}` in `packages/{vendor}` | `packages/aws` |
| Product source | `src/{product}/index.ts` (tests in `src/{product}/__tests__/`) | `src/ec2/index.ts` |
| Subpath | `./{product}` in `exports`, plus a `typesVersions` entry so `moduleResolution: "node"` consumers resolve types | `@computesdk/aws/ec2` |
| tsup entry | `'{product}/index': 'src/{product}/index.ts'` | `'ec2/index'` |
| Export name | camelCase product name | `ec2`, `cloudRun` |
| Provider `name` | Unique across all providers; `{vendor}-{product}` for new ones | `aws-ec2` |

Adding a product to an existing vendor package means adding a new `src/{product}/` directory
and its `exports`/`typesVersions`/tsup entries. Don't put more than one product behind a single
subpath. A product that already shipped as its own package keeps its old package as a deprecated
`export * from '@computesdk/{vendor}/{product}'`, and keeps its provider `name` so benchmark
and routing IDs don't change (e.g. `@computesdk/agentcore` keeps `agentcore`).

## Reference Implementations

| Provider | Path |
|---|---|
| Blaxel | [packages/blaxel](blaxel/) |
| E2B |  [packages/e2b](e2b/) |
| Modal | [packages/modal](modal/) |
| Vercel | [packages/vercel](vercel/) |

## Questions?

Open an issue at https://github.com/computesdk/computesdk/issues or check the [@computesdk/provider README](provider/README.md) for the full API reference.
