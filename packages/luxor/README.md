# @computesdk/luxor

[Luxor](https://luxor.ai) provider for ComputeSDK - run code in fast microVM sandboxes with native filesystem operations, public preview URLs, snapshots, volumes, and SSH. Tenki Cloud is now Luxor; see [Migrating from `@computesdk/tenki`](#migrating-from-computesdktenki).

## Installation

```bash
npm install @computesdk/luxor
```

Requires Node.js 20 or later (the Luxor Sandbox SDK's gRPC transport depends on it).

## Setup

1. Sign up at [luxor.ai](https://luxor.ai)
2. Create an API key in your workspace settings
3. Set it as an environment variable:

```bash
export LUXOR_API_KEY=lx_your_api_key
```

`LUXORAI_*` and `TENKI_*` variables remain accepted as fallbacks.

## Usage

### With ComputeSDK

```typescript
import { compute } from 'computesdk';
import { luxor } from '@computesdk/luxor';

compute.setConfig({ provider: luxor({ apiKey: process.env.LUXOR_API_KEY }) });

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('echo "Hello from Luxor!"');
console.log(result.stdout);

await sandbox.destroy();
```

### Boot from an OCI image

Build a workspace template once, then use its id to boot sandboxes.

```typescript
const provider = luxor({ apiKey: process.env.LUXOR_API_KEY });
const template = await provider.template.create({ name: 'ubuntu-2404', image: 'ubuntu:24.04' });
const sandbox = await provider.instances.create({ templateId: template.id });
```

Use `replaceExisting: true` to replace the recipe of a same-named workspace template and rebuild it. `templateId` also accepts `template.imageRef`, which saves the id lookup. Use `template.id` with `provider.template.delete()`.

### Filesystem operations

Luxor exposes native file primitives over its data plane, so filesystem operations do not go through shell commands (no escaping hazards, works with any path or content):

```typescript
await sandbox.filesystem.writeFile('/home/tenki/app.py', 'print("hi")');
const content = await sandbox.filesystem.readFile('/home/tenki/app.py');
const entries = await sandbox.filesystem.readdir('/home/tenki');
await sandbox.filesystem.mkdir('/home/tenki/data');
const exists = await sandbox.filesystem.exists('/home/tenki/app.py');
await sandbox.filesystem.remove('/home/tenki/app.py');
```

### Public preview URLs

```typescript
// Start a server (background commands are detached automatically)
await sandbox.runCommand('python3 -m http.server 3000', { background: true });

// Expose the port at a public URL
const url = await sandbox.getUrl({ port: 3000 });
// => https://<slug>.sb.tenki.sh
```

## Configuration

| Option | Env var | Default | Description |
|---|---|---|---|
| `apiKey` | `LUXOR_API_KEY` / `LUXOR_AUTH_TOKEN`, then `LUXORAI_API_KEY` / `LUXORAI_AUTH_TOKEN`, then `TENKI_API_KEY` / `TENKI_AUTH_TOKEN` | required | Luxor API key (`lx_...`; `tk_...` remains accepted) |
| `baseUrl` | `LUXOR_API_ENDPOINT` / `LUXOR_API_URL`, then `LUXORAI_API_ENDPOINT` / `LUXORAI_API_URL`, then `TENKI_API_ENDPOINT` / `TENKI_API_URL` | `https://api.luxor.ai` | API endpoint |
| `workspaceId` | `LUXOR_WORKSPACE_ID` / `LUXORAI_WORKSPACE_ID` / `TENKI_WORKSPACE_ID` | inferred from workspace API key | Explicit workspace for trusted service credentials |
| `projectId` | - | ignored | Deprecated; Luxor no longer scopes sandboxes by project |
| `timeout` | - | none | Default `runCommand` timeout (ms) |
| `cpuCores` / `memoryMb` / `diskSizeGb` | - | Luxor defaults | Default sandbox resources |
| `user` | - | image default user | Guest account that commands and file calls act as, such as `"root"` (see below) |

Workspace API keys infer their workspace server-side. Set `workspaceId`, or `LUXOR_WORKSPACE_ID` / `LUXORAI_WORKSPACE_ID` / `TENKI_WORKSPACE_ID`, only when using trusted service credentials that require explicit scope.

Per-sandbox resource overrides are accepted on `create`:

```typescript
await compute.instances.create({ cpuCores: 4, memoryMb: 8192 });
```

### Running as another user

By default, commands run as the image's default user (`tenki`), and the native file API is scoped to the workdir (`/home/tenki`); other paths fall back to shell commands as that user. Set `user` to act as another guest account for the whole provider:

```typescript
const provider = luxor({ apiKey: process.env.LUXOR_API_KEY, user: 'root' });
```

- `runCommand`, including background commands, runs as that account, with its uid, groups, `HOME`, `USER` and `LOGNAME`. `"root"` gets uid 0 with full capabilities.
- File calls (`readFile`, `writeFile`, `mkdir`, `readdir`, `remove`) have exactly that account's permissions and reach any path it can, not only the workdir. Files they create are owned by that account. `exists` runs `test -e` as that account.
- Commands still start in the sandbox workdir (`/home/tenki`) unless you pass `cwd`, so the account must be able to enter it; `root` always can. A command that cannot start returns a negative exit code with an explanation in `stderr`.
- An unknown account fails the call. A Luxor host or guest that does not support running as another user rejects the call instead of falling back to the default user.
- Unset or empty keeps the default behavior.

## Migrating from `@computesdk/tenki`

`@computesdk/tenki` is deprecated and re-exports this adapter. To move:

1. Replace the package with `@computesdk/luxor` and import `luxor`, `LuxorConfig` and `luxorMetadata` (`tenki`, `TenkiConfig` and `tenkiMetadata` are not exported here).
2. The provider id is `luxor` instead of `tenki`. Update code that compares `provider.name` or a handle's `provider`, or that passes `provider: 'tenki'` to `compute`.

API keys, environment variables, sandboxes, templates and snapshots stay the same.

## Feature support

| Feature | Supported |
|---|---|
| Commands (`runCommand`) | Yes - via `sh -lc`, so pipes, globs, and env expansion work |
| Filesystem | Yes - native data-plane file API |
| Public URLs (`getUrl`) | Yes - per-port preview URLs |
| List / getById / destroy | Yes |
| Background commands | Yes - `{ background: true }` detaches stdio automatically |
| Custom images | Via Luxor templates (`templateId` takes a template id or a Luxor image ref) |
| Pause / resume | Yes - `sandbox.pause()` / `sandbox.resume()`; memory, processes and files (including `/tmp`) survive |
| Snapshots | Yes - `compute.snapshot.create(id)`, restore with `create({ snapshotId })`; memory snapshots that keep the rootfs except `/tmp` (emptied on the source too), source keeps running |

## Notes

- `runCommand` wraps the command in `sh -lc` because Luxor's exec runs argv directly (execve, no shell).
- A long-running process started with a bare `&` would hold the exec output stream open; use `{ background: true }`, which detaches stdio for you.
- For advanced features (SSH, tunnels, git operations), use the underlying SDK directly via `sandbox.getInstance()`, which returns the Luxor Sandbox SDK `Session`.
- Lifetime: a session times out 30 minutes after creation unless `timeout` is set (it then pauses, or ends if never used); there is no total cap. `sandbox.extendLifetime(ms)` moves its deadline `ms` later.

## License

MIT

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
