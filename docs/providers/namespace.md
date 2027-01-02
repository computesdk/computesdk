---
description: >-
  Namespace provider for ComputeSDK - Deploy and manage containerized sandboxes
  on Namespace's cloud infrastructure.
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

# Namespace

Namespace provider for ComputeSDK - Deploy and manage containerized sandboxes on Namespace's cloud infrastructure.

## Start with the router

The fastest way to try Namespace is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create namespace
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Namespace. You do not need a local Namespace SDK. If you already have the CLI, run `compute new namespace` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Namespace key.

To call Namespace directly from your own code with your own credentials, use the adapter package below.

## Standard sizes

Set `sizeClass` when creating a Linux AMD64 sandbox. The adapter sends CPU and RAM through `instanceOptions.shape.virtual_cpu` and `instanceOptions.shape.memory_megabytes`. Namespace provisions ephemeral disk from the shape, and the SDK reports it in `sizing.resolved.diskMiB`.

| Size | vCPU | RAM (MiB) | Ephemeral disk (MiB) |
| --- | ---: | ---: | ---: |
| `xs` | 1 | 2,048 | 40,960 |
| `sm` | 1 | 2,048 | 40,960 |
| `md` | 2 | 4,096 | 49,152 |
| `lg` | 4 | 8,192 | 65,536 |
| `xl` | 8 | 16,384 | 98,304 |
| `2xl` | 16 | 32,768 | 163,840 |
| `3xl` | 32 | 65,536 | 294,912 |

`xs` boots the minimum listed Linux shape, 1 vCPU / 2 GiB: vCPU picks the size and the extra RAM is recorded in `sizing.resolved`. [Namespace machine shapes](https://namespace.so/docs/architecture/compute/machine-shapes)

Native per-create CPU or RAM fields conflict with `sizeClass`. The class takes precedence over the provider's factory defaults and also applies when restoring a volume with `snapshotId`. Linux ARM64 resolutions are `unknown` because the architecture alone does not distinguish Ampere from Apple Silicon. Non-Linux instances are `unsupported` on this container create path. [Sandbox sizes](../reference/sizes.md)

## macOS

`os: 'macos'` boots a bare Mac on Apple silicon, billed per minute like Linux. There is no container: commands run on the Mac itself through `/bin/sh`, with Homebrew, `/usr/bin` and `/bin` on `PATH` (a Namespace Mac's own `PATH` is only `/opt/nsc/bin`).

```typescript
const mac = await compute.sandbox.create({ os: 'macos', sizeClass: 'xl' });
```

- Sizes map to Namespace's macOS shapes: `lg` 6 vCPU / 14 GiB, `xl` 12 / 28, `2xl` 16 / 56. No size boots 6x14. Below 4 vCPU there is no Mac.
- macOS version and Xcode are shape selectors, passed through `instanceOptions.shape.selectors` (`macos.version` `26.x`, `image.with` `xcode-26`).
- Create-time `envs` are written to `~/.computesdk/env` on the Mac and loaded before every command, since there is no container environment to hold them.
- `image`, `volumes`, `snapshotVolume`, `snapshotId`, `dockerSockPath` and `containerOptions` belong to the Linux container and are refused on a Mac.
- Your workspace's plan caps Mac vCPUs running at once and how long an instance may live.

## Windows

`os: 'windows'` boots a bare Windows Server 2022 machine on amd64 (`shape.os: "windows"`), billed at twice the Linux rate. There is no container: commands run on the machine itself as Windows PowerShell 5.1 scripts (`powershell.exe -EncodedCommand`), and `filesystem` works through PowerShell.

```typescript
const win = await compute.sandbox.create({ os: 'windows', sizeClass: 'lg' });
await win.runCommand('git --version; $PSVersionTable.PSVersion');
```

- Sizes map to Namespace's Windows shapes, the smallest in each class: `xs`/`sm` 1x2, `md` 2x4, `lg` 4x8, `xl` 8x16, `2xl` 16x32, `3xl` 32x64. No size boots 4x8.
- Create-time `envs` are written to `%USERPROFILE%\.computesdk\env.ps1` and dot-sourced before every command; a command's own `env` wins.
- `image`, `volumes`, `snapshotVolume`, `snapshotId`, `dockerSockPath` and `containerOptions` belong to the Linux container and are refused on Windows.
- One command, once encoded, must fit a Windows command line (32,767 characters); write a longer script to a file and run that.
- Windows needs a Team, Business or Business+ plan. Namespace documents Windows instances and PowerShell `RunCommand` examples but not the literal `shape.os` value, so `windows` is unverified until a live run.

## Snapshots

Snapshots preserve **only** the persistent snapshot volume, not the rootfs or memory. Create the source with `snapshotVolume: true` (provider config or create option), and write state under `/workspace` by default. Snapshot-volume options can set a different mount path. `snapshot.create()` shuts down and destroys the source so the volume generation can be captured (`destroysSource: true`, implicit `source: 'destroyed'`). Restore with `snapshotId`; list/delete use the volume-backed snapshot identity. Do not expect running processes or files outside the volume to survive.

## Installation & Setup

```bash
npm install @computesdk/namespace
```

Add your Namespace credentials to a `.env` file:

```bash
NSC_TOKEN=your_namespace_nsc_token
```

## Usage

```typescript
import { namespace } from '@computesdk/namespace';

const compute = namespace({
  token: process.env.NSC_TOKEN,
});

// Create a new sandbox
const sandbox = await compute.instances.create();
console.log(`Sandbox created: ${sandbox.instanceId}`);

// Get sandbox info
const info = await sandbox.getInfo();
console.log(`Sandbox status: ${info.status}`);

// Clean up when done
await sandbox.destroy();
```

### Customizing Instance Resources

You can customize the compute resources allocated to your sandboxes:

```typescript
const compute = namespace({
  token: process.env.NSC_TOKEN,
  virtualCpu: 4,
  memoryMegabytes: 8192,
});

const sandbox = await compute.instances.create();
```

### Configuration Reference

| Option                | Environment Variable | Required | Description                                                                 |
| --------------------- | -------------------- | -------- | --------------------------------------------------------------------------- |
| `token`               | `NSC_TOKEN`          | Yes\*    | Your Namespace API token                                                    |
| `tokenFile`           | `NSC_TOKEN_FILE`     | Yes\*    | Path to a JSON token file (e.g. from `nsc login`) containing `bearer_token` |
| `virtualCpu`          | -                    | No       | Number of virtual CPU cores (default: 2)                                    |
| `memoryMegabytes`     | -                    | No       | Memory allocation in MB (default: 4096)                                     |
| `machineArch`         | -                    | No       | Machine architecture (default: 'amd64')                                     |
| `os`                  | -                    | No       | Operating system (default: 'linux')                                         |
| `documentedPurpose`   | -                    | No       | Documented purpose for the instance                                         |
| `destroyReason`       | -                    | No       | Reason recorded when destroying instances (default: 'ComputeSDK cleanup')   |
| `targetContainerName` | -                    | No       | Target container name for command execution (default: 'main-container')     |

\* Provide either `token` (or `NSC_TOKEN`) or `tokenFile` (or `NSC_TOKEN_FILE`).

```typescript
interface NamespaceConfig {
  /** Namespace API token - if not provided, uses NSC_TOKEN env var */
  token?: string;
  /** Path to a JSON token file (e.g. from `nsc login`) containing bearer_token - falls back to NSC_TOKEN_FILE */
  tokenFile?: string;
  /** Virtual CPU cores for the instance (default: 2) */
  virtualCpu?: number;
  /** Memory in megabytes for the instance (default: 4096) */
  memoryMegabytes?: number;
  /** Machine architecture (default: 'amd64') */
  machineArch?: string;
  /** Operating system (default: 'linux') */
  os?: string;
  /** Documented purpose for the instance */
  documentedPurpose?: string;
  /** Reason for destroying instances (default: 'ComputeSDK cleanup') */
  destroyReason?: string;
  /** Target container name for command execution (default: 'main-container') */
  targetContainerName?: string;
}
```

Every instance has a deadline (`timeout`, one hour by default). `extendLifetime(ms)` moves it `ms` later. `getExpiresAt()` returns it, read fresh.

## Next Steps

* Learn about [sandbox lifecycle management](../reference/compute.instances)
* Explore [Instance methods](../reference/Instance.md)
* View the [@computesdk/namespace package](https://github.com/computesdk/computesdk/blob/main/packages/namespace/README.md)
