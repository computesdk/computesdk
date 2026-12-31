# Open-source SDK and provider development

This guide covers applications that call provider APIs directly and contributors building provider adapters. For hosted sandboxes, start with the [ComputeSDK CLI and Platform SDK](README.md). The platform manages routing, organization credentials and sandbox activity.

Direct adapter availability does not imply hosted platform availability.

Install the direct SDK agent skill with
`npx skills add computesdk/computesdk --skill computesdk`.
Use `--list` to find skills for individual adapters.

## Features

- 🧪 **Public benchmarks** - Compare sandbox providers and explore the workloads, results, and methodology ([ComputeSDK Benchmarks](https://www.computesdk.com/benchmarks))
- 🔄 **Multi-provider support** - E2B, Modal, Daytona, Vercel, and more
- 📁 **Filesystem operations** - Read, write, create directories across providers
- 🖥️ **Command execution** - Run shell commands in sandboxes
- 🧵 **Terminals** - Interactive (PTY) and exec-mode command tracking
- 🛡️ **Type-safe** - Full TypeScript support with comprehensive error handling
- 🔧 **Extensible** - Easy to add custom providers via [@computesdk/provider](./packages/provider)

## Supported Providers

Install provider packages and pass instances into `compute.setConfig`:

| Provider | Environment Variables | Use Cases |
|----------|----------------------|-----------|
| **Agent37** | `AGENT37_API_KEY` | Persistent agent sandboxes, signed port URLs, dedicated-core VMs |
| **Archil** | `ARCHIL_API_KEY` | Disk-attached command execution |
| **Arker** | `ARKER_API_KEY` | Sandboxed VMs with persistent filesystems, forked from golden images |
| **AWS Bedrock AgentCore** | `AWS_REGION` + AWS SDK credential chain (or `profile` / `credentials`) | Managed Code Interpreter sessions, no infrastructure to provision |
| **AWS EC2** | `AWS_REGION` + AWS SDK credential chain (or a `credentials` provider) | On-demand or Spot instances from a launch template; commands over SSM |
| **bead** | `BEAD_API_KEY` | E2B-compatible Firecracker microVMs with standard sizes, streaming, files, preview URLs, pause/resume and snapshots |
| **Beam** | `BEAM_TOKEN`, `BEAM_WORKSPACE_ID` | Serverless cloud sandboxes |
| **Blaxel** | `BL_API_KEY`, `BL_WORKSPACE` | Agent sandboxes with custom images |
| **Boat** | `BOAT_API_KEY` | Ubuntu cloud sandboxes with command streaming, named snapshots, file transfers, and protected preview URLs |
| **BoxLite** | `BOXLITE_API_KEY` | Hardware-isolated microVMs (any OCI image, 0.125–16 vCPU / ≥128 MiB) with synchronous exec and lazy boot |
| **Brezel** | `BREZEL_API_KEY`, `BREZEL_API_URL`, `BREZEL_PROJECT_ID`, `BREZEL_ENVIRONMENT_REVISION` | Self-hosted Firecracker sandboxes |
| **Briq** | `BRIQ_API_KEY` | Sandboxes on microVMs with streaming commands, files, previews and interactive processes |
| **Cloud Run** | `CLOUD_RUN_SANDBOX_URL`, `CLOUD_RUN_SANDBOX_SECRET` | Google Cloud Run sandboxes |
| **Cloudflare** | `CLOUDFLARE_SANDBOX_URL`, `CLOUDFLARE_SANDBOX_API_KEY` | Edge computing |
| **Cocoon Stack** | `COCOONSTACK_API_URL`, `COCOONSTACK_API_KEY` | Self-hosted microVM sandboxes from warm pools |
| **CodeSandbox** | `CSB_API_KEY` | Collaborative development |
| **Corevelos** | `COREVELOS_API_KEY` (+ optional `COREVELOS_API_URL`) | Hardware-isolated MicroVM sandboxes with streaming commands, native files, preview URLs, memory-preserving pause/resume, snapshots, templates, and volumes |
| **CreateOS** | `CREATEOS_SANDBOX_API_KEY`, `CREATEOS_SANDBOX_BASE_URL` | VM sandboxes with pause/resume/fork snapshots |
| **Daytona** | `DAYTONA_API_KEY` | Development workspaces |
| **DigitalOcean** | `DIGITALOCEAN_ACCESS_TOKEN` (+ optional `DIGITALOCEAN_API_URL`) | Hardware-isolated microVM sandboxes with native exec and `/workspace` files |
| **E2B** | `E2B_API_KEY` | Data science, Python/Node.js, interactive terminals |
| **EC2 Firecrab** | `EC2_FIRECRAB_MICRO_NETWORK_ID` (+ `EC2_FIRECRAB_API_URL`, `EC2_FIRECRAB_TEMPLATE`, `EC2_FIRECRAB_SSH_PROXY_COMMAND`) | Self-hosted Firecracker microVMs on EC2 |
| **floo** | `FLOO_API_KEY` | Firecracker micro-VM sandboxes with persistent processes, pause/resume, memory snapshots, volumes and tunnel URLs |
| **Freestyle** | `FREESTYLE_API_KEY` | Full Linux VMs for long-running agent tasks, with snapshots and persistence |
| **getrollouts.dev** | `GETROLLOUTS_API_KEY` | E2B-compatible Firecracker sandboxes in Switzerland with files, preview URLs and pause/resume, over one shared HTTP/2 connection |
| **GravixLayer** | `GRAVIXLAYER_API_KEY` | Cloud runtimes with filesystem, port publishing, and snapshots |
| **Groundbox** | `GROUNDBOX_API_KEY` | Firecracker VM sandboxes with command streaming, files, preview URLs, pause and resume, snapshots, templates and volumes |
| **Heaven** | `HEAVEN_API_KEY`, `HEAVEN_POOL` | Persistent Linux VMs with root access, command streaming, file transfer, HTTPS ports, snapshots and pause with memory kept |
| **HopX** | `HOPX_API_KEY` | Fast ephemeral sandboxes |
| **inis.run** | `INIS_API_KEY` | Firecracker microVMs in the EU with command streaming, files, port URLs, pause with memory kept, checkpoints, templates and volumes |
| **InstaBox** | `INSTABOX_API_KEY` | Firecracker Linux machines with pause/resume, disk snapshots, and public or private port URLs |
| **Isorun** | `ISORUN_API_KEY` | Code execution with snapshot support |
| **Kedge** | `KEDGE_API_KEY` | Sandbox VMs with port previews, templates, pause and resume, live snapshots and persistent volumes |
| **kosa8** | `KOSA8_API_KEY` | Sandboxes that each run in their own microVM with its own kernel, per-second billing, sleep and wake |
| **Lightning** | `LIGHTNING_API_KEY` | Cloud sandboxes for command execution and filesystem access |
| **Lizard** | `LIZARD_API_KEY`, `LIZARD_PROJECT_ID` | Lizard Sandboxes with native command streaming, files and authenticated port URLs |
| **LumiCage** | `LUMICAGE_API_KEY` | E2B-compatible sandboxes in Singapore with files, preview URLs, pause/resume and snapshots |
| **Maritime** | `MARITIME_API_KEY` | Firecracker microVM sandboxes with streaming output, files, port URLs, snapshots and templates |
| **MeDo** | `MEDO_API_KEY` | Fast, open microVM sandboxes (Firecracker, QEMU/KVM, gVisor; multi-cloud) with dynamic sizing (`xs`–`xl`), streaming commands, direct files, memory/disk snapshots, pause/resume, and OCI image boot |
| **Modal** | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | GPU computing, ML inference |
| **Microsandbox** | `MSB_API_KEY` or `MSB_PROFILE` for cloud; none for explicit local mode | Hardware-isolated microVMs on local machines or microsandbox cloud |
| **MIOSA** | `MIOSA_API_KEY` | Snapshot-backed Firecracker microVM sandboxes with native filesystem and preview URLs |
| **Mosaic** | `MOSAIC_API_URL`, `MOSAIC_API_TOKEN` | Firecracker microVMs with preview URLs, snapshots, and container-image environments |
| **NeevCloud** | `NEEV_API_KEY`, `NEEV_ORG_ID`, `NEEV_PROJECT_ID` | Cloud sandboxes with snapshots, streaming exec and preview URLs |
| **Northflank** | `NORTHFLANK_TOKEN`, `NORTHFLANK_PROJECT_ID` | Cloud sandboxes with preview URLs |
| **Novita** | `NOVITA_API_KEY` | Cloud sandboxes with native command streaming, filesystem access, snapshots, and template builds |
| **Offbox** | `OFFBOX_API_KEY` | Sandboxes that sleep with their memory and wake on the next command, with streamed commands, files, share links and disk snapshots |
| **Offstage** | `OFFSTAGE_API_KEY` | Real macOS sandboxes on Apple silicon for AI agents and CI, with commands, files, Xcode, iOS simulators and GUI sessions |
| **OpenComputer** | `OPENCOMPUTER_API_KEY` | Persistent cloud VMs with checkpoints and preview URLs |
| **Orble** | `ORBLE_API_KEY` | Linux VMs with sudo and Docker, memory snapshots, pause/resume, and port URLs |
| **PC Place** | `PCPLACE_API_KEY` | Always-on Linux VMs with their own kernel, pause/resume with memory, and public HTTPS port URLs |
| **Pethost** | `PETHOST_TOKEN` | Firecracker microVM sandboxes with native commands and files, port URLs, pause with memory kept, and templates |
| **Platinum** | `PLATINUM_API_KEY` | MicroVM sandboxes with per-create CPU and memory and preview URLs |
| **Promigence** | `PROMIGENCE_API_KEY` | Production-grade sandboxes for AI agents, with filesystem and streaming output |
| **Render** | `RENDER_API_KEY`, `RENDER_WORKSPACE_ID` | Render Sandboxes (beta) with native command streaming, file transfer and snapshots |
| **Runloop** | `RUNLOOP_API_KEY` | Code execution, automation |
| **Runtime** | `RUNTIME_API_KEY` | Firecracker microVM sandboxes with streaming, previews and snapshots |
| **Sail** | `SAIL_API_KEY` | Cost-effective Firecracker microVM sandboxes for long-horizon agents. |
| **sandbox-cli** | `SANDBOX_ENDPOINT`, `SANDBOX_TOKEN` | MicroVM sandboxes with their own kernel, one API on a Mac, a self-hosted Linux machine or the cloud |
| **Sandbox0** | `SANDBOX0_TOKEN` | Fast persistent sandboxes with native filesystem access |
| **Styne** | `STYNE_API_KEY` | MicroVM sandboxes with streaming commands, memory snapshots, templates and volumes |
| **Superserve** | `SUPERSERVE_API_KEY` | Firecracker microVM sandboxes |
| **Tangle Sandbox** | `TANGLE_API_KEY`, `TANGLE_SANDBOX_BASE_URL` (optional) | Isolated Linux sandboxes with command execution and filesystem access |
| **Tensorlake** | `TENSORLAKE_API_KEY` | Stateful MicroVM sandboxes |
| **Uno** | `UNO_API_KEY` (optional `UNO_REGION`) | Full Linux Firecracker microVMs for agents and builds, US High-end region |
| **Upstash** | `UPSTASH_BOX_API_KEY` | Ephemeral and persistent sandboxes |
| **Vercel** | `VERCEL_TOKEN` or `VERCEL_OIDC_TOKEN` | Serverless functions |

## Configuration

### Direct Provider Mode

Pass a provider instance directly to `setConfig()`:

```typescript
import { compute } from 'computesdk';
import { e2b } from '@computesdk/e2b';

compute.setConfig({
  provider: e2b({ apiKey: process.env.E2B_API_KEY }),
});

const sandbox = await compute.instances.create();
```

### Multi-Provider Configuration

Configure multiple providers for resilience and routing:

```typescript
import { compute } from 'computesdk';
import { e2b } from '@computesdk/e2b';
import { modal } from '@computesdk/modal';

compute.setConfig({
  providers: [
    e2b({ apiKey: process.env.E2B_API_KEY }),
    modal({
      tokenId: process.env.MODAL_TOKEN_ID,
      tokenSecret: process.env.MODAL_TOKEN_SECRET,
    }),
  ],
  providerStrategy: 'priority', // or 'round-robin'
  fallbackOnError: true,
});

// Uses configured strategy
const sandbox = await compute.instances.create();

// Force a specific provider for one call
const modalSandbox = await compute.instances.create({ provider: 'modal' });
```

### Switching Providers at Runtime

```typescript
import { compute } from 'computesdk';
import { e2b } from '@computesdk/e2b';
import { modal } from '@computesdk/modal';

// Use E2B for data science
compute.setConfig({
  provider: e2b({ apiKey: process.env.E2B_API_KEY }),
});

const e2bSandbox = await compute.instances.create();
await e2bSandbox.runCommand('python -c "import pandas as pd"');
await e2bSandbox.destroy();

// Switch to Modal for GPU workloads
compute.setConfig({
  provider: modal({
    tokenId: process.env.MODAL_TOKEN_ID,
    tokenSecret: process.env.MODAL_TOKEN_SECRET,
  }),
});

const modalSandbox = await compute.instances.create();
await modalSandbox.runCommand('python -c "import torch; print(torch.cuda.is_available())"');
await modalSandbox.destroy();
```

## Core API

### Sandbox Management

```typescript
// Create sandbox
const sandbox = await compute.instances.create();

// Create with options
const sandbox = await compute.instances.create({
  runtime: 'python',
  timeout: 300000,
  metadata: { userId: '123' }
});

// Get existing sandbox
const sandbox = await compute.instances.getById('sandbox-id');

// List sandboxes
const sandboxes = await compute.instances.list();

// Destroy sandbox
await sandbox.destroy();
```

### Command Execution

```typescript
// Execute Python code
const result = await sandbox.runCommand('python -c "print(\'Hello\')"');
console.log(result.stdout);
console.log(result.exitCode);

// Run shell commands
const cmd = await sandbox.runCommand('npm install express');
console.log(cmd.stdout);
console.log(cmd.exitCode);
```

### Filesystem Operations

```typescript
// Write file
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello")');

// Read file
const content = await sandbox.filesystem.readFile('/tmp/hello.py');

// Create directory
await sandbox.filesystem.mkdir('/tmp/data');

// List directory
const files = await sandbox.filesystem.readdir('/tmp');

// Check if exists
const exists = await sandbox.filesystem.exists('/tmp/hello.py');

// Remove
await sandbox.filesystem.remove('/tmp/hello.py');
```

## Example: Data Science Workflow

```typescript
import { compute } from 'computesdk';

const sandbox = await compute.instances.create({ runtime: 'python' });

// Create project structure
await sandbox.filesystem.mkdir('/analysis');
await sandbox.filesystem.mkdir('/analysis/data');

// Write input data
const csvData = `name,age,city
Alice,25,New York
Bob,30,San Francisco`;

await sandbox.filesystem.writeFile('/analysis/data/people.csv', csvData);

// Write the analysis script
await sandbox.filesystem.writeFile('/analysis/analyze.py', `
import json
import pandas as pd

df = pd.read_csv('/analysis/data/people.csv')
print(f"Average age: {df['age'].mean()}")

results = {'average_age': df['age'].mean()}
with open('/analysis/results.json', 'w') as f:
    json.dump(results, f)
`);

// Run it
const result = await sandbox.runCommand('python /analysis/analyze.py');
console.log(result.stdout);

// Read results
const results = await sandbox.filesystem.readFile('/analysis/results.json');
console.log('Results:', JSON.parse(results));

await sandbox.destroy();
```

## Provider Packages

Install the provider packages you need and pass their instances into `compute.setConfig`:

```bash
npm install @computesdk/agent37          # Agent37 provider
npm install @computesdk/archil           # Archil provider
npm install @computesdk/aws              # AWS providers (@computesdk/aws/ec2, @computesdk/aws/agentcore)
npm install @computesdk/bead             # bead provider
npm install @computesdk/beam             # Beam provider
npm install @computesdk/blaxel           # Blaxel provider
npm install @computesdk/boat             # Boat Ubuntu cloud sandboxes
npm install @computesdk/boxlite          # BoxLite provider
npm install @computesdk/brezel           # Brezel provider
npm install @computesdk/briq            # Briq provider
npm install @computesdk/buddy            # Buddy provider
npm install @computesdk/gcp              # Google Cloud providers (Cloud Run: @computesdk/gcp/cloud-run)
npm install @computesdk/cloudflare       # Cloudflare provider
npm install @computesdk/cocoonstack      # Cocoon Stack provider
npm install @computesdk/codesandbox      # CodeSandbox provider
npm install @computesdk/corevelos        # Corevelos MicroVM sandbox provider
npm install @computesdk/createos-sandbox # CreateOS VM sandbox provider
npm install @computesdk/cubicle          # Cubicle provider
npm install @computesdk/daytona          # Daytona provider
npm install @computesdk/digitalocean     # DigitalOcean Sandboxes provider
npm install @computesdk/e2b              # E2B provider
npm install @computesdk/ec2-firecrab     # Firecracker microVMs on self-hosted EC2
npm install @computesdk/floo             # floo provider
npm install @computesdk/freestyle        # Freestyle provider
npm install @computesdk/getrollouts      # getrollouts.dev provider
npm install @computesdk/givemeanode      # givemeanode provider
npm install @computesdk/gravixlayer      # GravixLayer provider
npm install @computesdk/groundbox        # Groundbox provider
npm install @computesdk/heaven           # Heaven provider
npm install @computesdk/hopx             # HopX provider
npm install @computesdk/inis             # inis.run provider
npm install @computesdk/instabox         # InstaBox provider
npm install @computesdk/isorun           # Isorun provider
npm install @computesdk/kedge            # Kedge sandbox VMs
npm install @computesdk/kosa8            # kosa8 microVM sandboxes
npm install @computesdk/lightning        # Lightning AI provider
npm install @computesdk/lizard           # Lizard Sandboxes provider
npm install @computesdk/lumicage         # LumiCage provider
npm install @computesdk/maritime         # Maritime provider
npm install @computesdk/medo             # MeDo provider
npm install @computesdk/modal            # Modal provider
npm install @computesdk/microsandbox     # Local and cloud microsandbox provider
npm install @computesdk/miosa            # MIOSA provider
npm install @computesdk/mosaic           # Mosaic provider
npm install @computesdk/northflank       # Northflank provider
npm install @computesdk/novita           # Novita Sandbox provider
npm install @computesdk/offbox           # Offbox sandboxes
npm install @computesdk/offstage         # Offstage macOS sandboxes
npm install @computesdk/orble            # Orble provider
npm install @computesdk/pcplace          # PC Place Linux VMs
npm install @computesdk/pethost          # Pethost Agent Sandboxes provider
npm install @computesdk/platform         # ComputeSDK Platform hosted sandboxes (managed compute or own keys)
npm install @computesdk/platinum         # Platinum provider
npm install @computesdk/promigence       # Promigence provider
npm install @computesdk/render           # Render Sandboxes provider
npm install @computesdk/runloop          # Runloop provider
npm install @computesdk/runtime          # Runtime provider
npm install @computesdk/sail             # Sail provider
npm install @computesdk/sandbox-cli      # sandbox-cli provider
npm install @computesdk/sandbox0         # Sandbox0 provider
npm install @computesdk/styne            # Styne provider
npm install @computesdk/superserve       # Superserve provider
npm install @computesdk/tangle           # Tangle Sandbox provider
npm install @computesdk/tensorlake       # Tensorlake provider
npm install @computesdk/uno              # Uno provider
npm install @computesdk/upstash          # Upstash provider
npm install @computesdk/vercel           # Vercel provider
```

You can also use a provider's callable form directly, bypassing `compute.setConfig`:

```typescript
import { e2b } from '@computesdk/e2b';

const e2bCompute = e2b({ apiKey: process.env.E2B_API_KEY });
const sandbox = await e2bCompute.sandbox.create();
```

See individual provider READMEs for details:
- **[@computesdk/agent37](./packages/agent37)** - Persistent agent sandboxes with signed URLs for any port, plus dedicated-core VMs
- **[@computesdk/archil](./packages/archil)** - Disk-attached command-execution sandboxes
- **[@computesdk/aws](./packages/aws)** - AWS providers; `@computesdk/aws/ec2`: on-demand or Spot EC2 instances, commands over SSM Run Command; `@computesdk/aws/agentcore`: Bedrock AgentCore Code Interpreter sessions
- **[@computesdk/bead](./packages/bead)** - E2B-compatible Firecracker microVMs with standard sizes, streaming, files, preview URLs, pause/resume and snapshots
- **[@computesdk/beam](./packages/beam)** - Serverless cloud sandboxes
- **[@computesdk/blaxel](./packages/blaxel)** - Agent sandboxes with custom images
- **[@computesdk/boat](./packages/boat)** - Boat Ubuntu cloud sandboxes with reconnecting command streams, named snapshots/templates, signed file transfers, and HTTPS previews
- **[@computesdk/boxlite](./packages/boxlite)** - BoxLite hardware-isolated microVMs over the BoxLite REST API, with synchronous exec and lazy VM boot
- **[@computesdk/brezel](./packages/brezel)** - Self-hosted Firecracker sandboxes with immutable environments
- **[@computesdk/briq](./packages/briq)** - Sandboxes on microVMs with streaming commands, files, previews and interactive processes
- **[@computesdk/buddy](./packages/buddy)** - Persistent Ubuntu sandboxes for agents, booting in milliseconds, with preview URLs and snapshots
- **[@computesdk/gcp](./packages/gcp)** - Google Cloud providers: Cloud Run sandboxes via `@computesdk/gcp/cloud-run`
- **[@computesdk/cloudflare](./packages/cloudflare)** - Edge computing sandboxes
- **[@computesdk/cocoonstack](./packages/cocoonstack)** - Self-hosted microVM sandboxes served from warm pools by sandboxd
- **[@computesdk/codesandbox](./packages/codesandbox)** - Collaborative development
- **[@computesdk/corevelos](./packages/corevelos)** - Hardware-isolated MicroVM sandboxes with streaming commands, native files, preview URLs, memory-preserving pause/resume, snapshots, templates, and volumes
- **[@computesdk/createos-sandbox](./packages/createos-sandbox)** - NodeOps VM sandboxes, with pause/resume/fork snapshots and a native-handle escape hatch
- **[@computesdk/cubicle](./packages/cubicle)** - QEMU/KVM microVM sandboxes with native command streaming, filesystem operations, memory-preserving pause/resume, and decoupled snapshots
- **[@computesdk/daytona](./packages/daytona)** - Development workspaces
- **[@computesdk/digitalocean](./packages/digitalocean)** - DigitalOcean Sandboxes: hardware-isolated microVMs with native exec and `/workspace` files
- **[@computesdk/e2b](./packages/e2b)** - Data science, Python/Node.js, terminals
- **[@computesdk/floo](./packages/floo)** - Firecracker micro-VM sandboxes with persistent processes, pause/resume, memory snapshots, volumes and tunnel URLs
- **[@computesdk/freestyle](./packages/freestyle)** - Full Linux VMs for long-running agent tasks, with snapshots and persistence
- **[@computesdk/getrollouts](./packages/getrollouts)** - E2B-compatible Firecracker sandboxes in Switzerland with files, preview URLs and pause/resume
- **[@computesdk/givemeanode](./packages/givemeanode)** - Very fast microVM sandboxes, from any container image
- **[@computesdk/groundbox](./packages/groundbox)** - Firecracker VM sandboxes with command streaming, files, preview URLs, pause and resume, snapshots, templates and volumes
- **[@computesdk/heaven](./packages/heaven)** - Persistent Linux VMs with root access, command streaming, file transfer, HTTPS ports and pause with memory kept
- **[@computesdk/hopx](./packages/hopx)** - Fast ephemeral sandboxes
- **[@computesdk/inis](./packages/inis)** - Isolated Linux VMs in the EU, with a median start under a second
- **[@computesdk/instabox](./packages/instabox)** - Firecracker Linux machines with pause/resume, disk snapshots, and public or private port URLs
- **[@computesdk/isorun](./packages/isorun)** - Code execution with snapshot support
- **[@computesdk/kedge](./packages/kedge)** - Sandbox VMs with port previews, templates, pause and resume, live snapshots and persistent volumes
- **[@computesdk/kosa8](./packages/kosa8)** - Sandboxes that each run in their own microVM with its own kernel, with sleep and wake
- **[@computesdk/lightning](./packages/lightning)** - Lightning AI cloud sandboxes for command execution and filesystem access
- **[@computesdk/lizard](./packages/lizard)** - Lizard Sandboxes with command streaming, files and authenticated port URLs
- **[@computesdk/lumicage](./packages/lumicage)** - E2B-compatible sandboxes in Singapore with files, preview URLs, pause/resume and snapshots
- **[@computesdk/maritime](./packages/maritime)** - Firecracker microVM sandboxes with streaming output, files, port URLs, snapshots and templates
- **[@computesdk/medo](./packages/medo)** - Fast, open MeDo microVM sandboxes (multi-runtime, multi-cloud) with dynamic sizing (`xs`–`xl`), streaming commands, direct files, memory/disk snapshots, pause/resume, and OCI image boot
- **[@computesdk/modal](./packages/modal)** - GPU computing, ML inference
- **[@computesdk/miosa](./packages/miosa)** - Snapshot-backed Firecracker microVMs with native filesystem, preview URLs, and checkpoints
- **[@computesdk/mosaic](./packages/mosaic)** - Firecracker microVMs with preview URLs, snapshots, and container-image environments
- **[@computesdk/neevcloud](./packages/neevcloud)** - Secure cloud sandboxes with command execution, filesystem, snapshots, and preview URLs
- **[@computesdk/novita](./packages/novita)** - Novita cloud sandboxes with native streaming, filesystem access, snapshots, and template management
- **[@computesdk/northflank](./packages/northflank)** - Cloud sandboxes with preview URLs
- **[@computesdk/offbox](./packages/offbox)** - Sandboxes that sleep with their memory and wake on the next command, with streamed commands, files, share links and disk snapshots
- **[@computesdk/offstage](./packages/offstage)** - Real macOS sandboxes on Apple silicon for AI agents and CI, with commands, files, Xcode, iOS simulators and GUI sessions
- **[@computesdk/orble](./packages/orble)** - Linux VMs with sudo and Docker, memory snapshots, pause/resume, and port URLs
- **[@computesdk/pcplace](./packages/pcplace)** - Always-on Linux VMs with their own kernel, pause/resume with memory, and public HTTPS port URLs
- **[@computesdk/pethost](./packages/pethost)** - Pethost Agent Sandboxes: Firecracker microVMs with native commands and files, port URLs, pause with memory kept, and templates
- **[@computesdk/platform](./packages/platform)** - ComputeSDK Platform hosted sandboxes: managed compute or your own provider keys, one API and sandbox ID space
- **[@computesdk/platinum](./packages/platinum)** - MicroVM sandboxes with per-create CPU and memory and preview URLs
- **[@computesdk/promigence](./packages/promigence)** - Production-grade sandboxes for AI agents, with filesystem and streaming output
- **[@computesdk/render](./packages/render)** - Render Sandboxes (beta) with native command streaming, file transfer and snapshots
- **[@computesdk/runloop](./packages/runloop)** - Code execution, automation
- **[@computesdk/runtime](./packages/runtime)** - Firecracker microVM sandboxes for AI agents, with native command streaming, private preview URLs and snapshots
- **[@computesdk/sandbox0](./packages/sandbox0)** - Fast persistent sandboxes with native filesystem access
- **[@computesdk/styne](./packages/styne)** - MicroVM sandboxes with streaming commands, memory snapshots, templates and volumes
- **[@computesdk/superserve](./packages/superserve)** - Firecracker microVM sandboxes
- **[@computesdk/tangle](./packages/tangle)** - Isolated Linux sandboxes with command execution and filesystem access
- **[@computesdk/tensorlake](./packages/tensorlake)** - Stateful MicroVM sandboxes for agentic applications, with snapshot support
- **[@computesdk/uno](./packages/uno)** - Full Linux Firecracker microVMs (systemd, apt, sudo) for agents and builds, with a US High-end region
- **[@computesdk/upstash](./packages/upstash)** - Ephemeral and persistent sandboxes
- **[@computesdk/vercel](./packages/vercel)** - Serverless functions

## Building Custom Providers

Want to add support for a new compute provider? See **[@computesdk/provider](./packages/provider)** for the provider framework:

```typescript
import { defineProvider } from '@computesdk/provider';

export const myProvider = defineProvider({
  name: 'my-provider',
  defaultMode: 'direct',
  methods: {
    sandbox: {
      create: async (config, options) => {
        // Your implementation
      },
      // ... other methods
    }
  }
});
```

## Documentation

- 📖 **[Full Documentation](https://docs.computesdk.com)** - Complete guides and API reference
- 🚀 **[Getting Started](https://docs.computesdk.com/start-here/sdk-quick-start)** - Quick setup guide
- 🎯 **[Providers](./packages)** - Provider-specific documentation

## TypeScript Support

Full TypeScript support with comprehensive type definitions:

```typescript
import type { 
  InstanceInterface,
  InstanceInfo,
  CodeResult,
  CommandResult,
  CreateInstanceOptions
} from 'computesdk';
```

## Contributing

ComputeSDK is open source and welcomes contributions!

Building and developing this repository from source requires **Node.js 22.19.0 or later** and **pnpm 9 or later**. For published npm packages, check the requirements for the package version you install.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## Community & Support

- 💬 **[GitHub Discussions](https://github.com/computesdk/computesdk/discussions)** - Ask questions and share ideas
- 🐛 **[GitHub Issues](https://github.com/computesdk/computesdk/issues)** - Report bugs and request features

## License

MIT License - see the [LICENSE](LICENSE) file for details.

---

<div align="center">

**Built with ❤️ by the ComputeSDK team**

[computesdk.com](https://computesdk.com)

</div>
