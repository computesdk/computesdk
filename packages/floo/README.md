# @computesdk/floo

Floo sandbox adapter for ComputeSDK. Run code in isolated cloud sandboxes for agents.

[Floo](https://getfloo.com) is a platform where agents build and run production web apps: hosting, Postgres, auth, scheduled jobs and storage, plus isolated code-execution sandboxes managed through its API. This adapter runs ComputeSDK sandboxes on Floo's sandbox API, authenticated with a Floo API key.

## Install

```bash
npm install computesdk @computesdk/floo
```

Configure the `floo` adapter with `FLOO_KEY` (a Floo API key; `FLOO_API_KEY` is also accepted). Set `FLOO_ORG_ID` to choose the organization sandboxes are created in; without it, Floo picks one for the key.

```typescript
import { compute } from 'computesdk';
import { floo } from '@computesdk/floo';

compute.setConfig({
  provider: floo({ apiKey: process.env.FLOO_KEY }),
});

const sandbox = await compute.instances.create();
const result = await sandbox.runCommand('echo "Hello from Floo!"');
console.log(result.stdout);
await sandbox.destroy();
```

## Configuration

```typescript
interface FlooConfig {
  /** Floo API key - if not provided, will use FLOO_KEY (or FLOO_API_KEY) env var */
  apiKey?: string;
  /** Base URL for the Floo API (default: https://api.getfloo.com, or FLOO_API_URL) */
  baseUrl?: string;
  /** Organization id to act in (or FLOO_ORG_ID); Floo picks one for the key otherwise */
  orgId?: string;
  /** Name of the Floo app sandboxes are created under (default: 'computesdk') */
  appName?: string;
  /** Default container image tag or Dockerfile text for new sandboxes */
  image?: string;
  /** Ports to expose through Floo tunnels at create time, so getUrl can resolve them */
  ports?: number[];
}
```

Sandboxes start from a container image: the default is `python:3.12-slim-trixie`, `image`/`templateId` accept any registry tag or Dockerfile text, and a Floo filesystem snapshot id (`im-...`) can be passed as `templateId`/`snapshotId`. The first build of an image can take minutes; later creates reuse it. Ports are tunneled only when declared at create time, so list them in `ports` if you need `getUrl`.

See the [direct provider setup guide](https://github.com/computesdk/computesdk/blob/main/OPEN_SOURCE.md#direct-provider-mode) to use the adapter with `compute.setConfig()`.

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
