# Sandbox operating systems

`os` asks for an operating system: `linux` or `macos`. It is a requirement, not a preference: a provider that does not boot the OS refuses the create before making anything. It is not an alias for a provider's own selector, such as Tuist's `platform`.

```typescript
create({ os: 'macos' });                    // a Mac, at the provider's macOS shape
create({ os: 'macos', sizeClass: 'xl' });   // a Mac with at least the xl shape (8 vCPU / 16 GiB)
create({ os: 'linux' });                    // Linux; the same as omitting os on every Linux provider
```

Every adapter boots Linux unless it declares otherwise. An adapter that boots macOS declares it, with the native options that select it.

| Provider | Declares | macOS is |
| --- | --- | --- |
| [Tuist](../providers/tuist.md) | `linux`, `macos` | A whole macOS VM on Apple silicon with Xcode. One shape: 8 vCPU, so only `xl` |
| [Offstage](../providers/offstage.md) | `macos` | A macOS user account on an Apple silicon Mac. No sudo; one fixed shape, so no `sizeClass` |
| [Daytona](../providers/daytona.md) | `linux`, `macos` | A macOS VM (`createMacos`, image `base-macos`: Xcode, Homebrew, admin user with passwordless sudo) on a Mac the Daytona organization reserves in 24-hour or 30-day terms. `lg`, `xl`, `2xl` in Mac cores; Macs must be enabled for the organization. With auto-reserve on, a create with no free Mac buys a reservation |
| [Namespace](../providers/namespace.md) | `linux`, `macos` | A bare Mac on Apple silicon, no container, billed per minute. `lg` (6x14), `xl` (12x28), `2xl` (16x56); no size boots 6x14. Create-time envs are kept in `~/.computesdk/env` and loaded before each command |
| Every other adapter | `linux` | — |

```typescript
import { tuist } from '@computesdk/tuist';

const provider = tuist({ token: process.env.TUIST_TOKEN, accountHandle: process.env.TUIST_ACCOUNT_HANDLE });
console.log(provider.os.list());              // ['linux', 'macos']
console.log(provider.os.resolve('macos'));    // { status: 'supported', nativeOptions: { platform: 'darwin' }, ... }
const mac = await provider.instances.create({ os: 'macos' });
```

The OS is resolved before the size, so a size class resolves to the provider's macOS shape: on Tuist, `{ os: 'macos', sizeClass: 'lg' }` fails because macOS comes only as 8 vCPU. A caller that only reads declarations passes the OS to the size manager the same way, `provider.sizes.resolve('xl', { os: 'macos' })`, and gets the Mac shape; no Mac comes below 4 vCPU, so `xs` to `md` are unsupported on every Mac provider.

`os` together with a native selector that names another OS (`{ os: 'macos', platform: 'linux' }`) fails with `InstanceOsError` code `conflict`. An OS the provider does not declare fails with code `unsupported`, and a value other than `linux` or `macos` with code `invalid`.

With several providers, `compute` skips a provider that does not declare the OS and tries the next one, since nothing was created. A provider passed without an OS contract is treated as Linux.

`provider.os.list()` and `resolve(os)` are synchronous, local declarations: they do not check credentials, capacity or account enablement. Each adapter's `./metadata` entry point (`@computesdk/tuist/metadata`, `@computesdk/offstage/metadata`, `@computesdk/daytona/metadata`, `@computesdk/namespace/metadata`) carries the same declarations without the API client, for routers that only need to read them.

The hosted platform provider (`platform()`) forwards `os` and routes it: only providers that boot that OS are walked. When a create leaves `os` out, the org's Sandboxes OS rule decides (Linux unless the org set macOS; `compute sandboxes settings set --os macos`), and a create that rule makes a Mac takes a Mac size or none, never raw resources or an image, as an explicit `os: 'macos'` does. Pass `os: 'linux'` to boot Linux on such an org, unless its routing is locked. `platform({ defaults: { size } })` counts as naming a size, since the platform can't tell it from one the caller chose: on a macOS-default org, set it to a size Macs come in (`large` and up) or leave it unset. On the CLI, `--os` takes the same values on `sandboxes create`, `run` and `route`, and on `sandboxes options`, which lists only providers that boot that OS (Linux when omitted), Mac sizes at Mac prices for `macos`.

A created platform sandbox reports the OS it boots as `os` on `SandboxSummary` and `SandboxDetail` (`compute sandboxes get` and `list` say `macOS`). The platform refuses the actions that capture or restore a Linux filesystem on a Mac, with 400 `unsupported_on_macos`: move, snapshots (and checkpoints), backups and sync snapshots. macOS templates, snapshots and modules are a follow-up.
