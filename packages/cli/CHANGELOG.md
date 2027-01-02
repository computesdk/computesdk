# @computesdk/cli

## 2.9.2

### Patch Changes

- d2562b8: Exact sizes on the hosted platform. `sizeMatch: 'exact'` (or `defaults.sizeMatch`) on a `platform()` create or plan places only on providers whose box is exactly the size's vCPU and memory, where a size is otherwise a minimum; `PlatformSizeMatch` is exported. The CLI adds `--size-exact` to `new`, `sandboxes create`, `run`, `route`/`quote`, group creates and `tasks start`, its help lists each size's exact shape, and `route` prints the platform's size note when a minimum pick boots a bigger shape.
- Updated dependencies [d2562b8]
  - computesdk@4.2.11
  - @computesdk/platform@0.2.40

## 2.9.1

### Patch Changes

- 4b76e63: `compute agents` now drives the canonical `/api/v1/agents` API: agents on sandboxes (Claude Code, OpenCode, Pi, Hermes, …) with `list`, `create <kind>` (`--prompt`, `--subscription`, `--gateway`/`--model`, `--repo`, `--env`, `--body`, `--wait`), `get --wait`, `destroy`, `pause`, `resume`, `prompt [--new] [--wait]`, `replies [--turn] [--wait] [--wait-timeout]`, `model-sources` and `routing`. The legacy managed-agents commands (`run`, `session`, `send`, `events`, `stop`, `sessions`, `update`) and their `/api/v1/agent-sessions` API are removed. New `compute tasks` drives coding tasks over `/api/v1/tasks` (`start` one or a fleet with `--tasks-file`, `list --fleet --state`, `get --wait`, `answer`, `revise`, `cancel`, `files -o`), and `compute sandboxes prompt|replies|fleet` prompt any sandbox with a harness module and create up to 50 at once.

## 2.9.0

### Minor Changes

- 82581e6: Add `compute init`: one command that sets ComputeSDK up for the agents on this machine. It signs in with the device flow (or reuses a stored login or `COMPUTE_API_KEY`), detects Claude Code, Codex, Cursor and Factory Droid and adds the ComputeSDK MCP server to each (through `claude mcp add` / `droid mcp add`, or a merge into Cursor's `mcp.json` and Codex's `config.toml` that touches only the `computesdk` entry), and installs the `sandbox-router`, `compute-sandboxes-cli` and `compute-actions-cli` skills. Agents can run it too: `--yes`, `--client`, `--scope user|project`, `--auth oauth|api-key`, `--no-login` / `--no-mcp` / `--no-skills`, `--dry-run` and `--json`. With `--json` it never prompts; a sign-in it can't finish alone answers `auth.status: "pending"` with the URL and code, and `compute init --json --wait` completes it.

### Patch Changes

- 11fef54: A platform sandbox's `os` (`linux` or `macos`) is on `SandboxSummary` and `SandboxDetail`, as the platform now reports it on every sandbox; it is absent from older servers. On the CLI, `compute sandboxes options --os macos` lists only providers that boot macOS, with Mac sizes at Mac prices (`--os linux`, or none, lists Linux), size columns run smallest first including `2xlarge` and `3xlarge`, and `sandboxes get` and `list` say `macOS` on a Mac.
- 37831bf: Windows sandboxes: `os: 'windows'` is a standard OS. AWS EC2 boots it from a Windows Server AMI and runs commands through SSM `AWS-RunPowerShellScript`; Namespace boots bare Windows Server machines on amd64 (`shape.os: "windows"`). Windows instances run PowerShell, with a PowerShell filesystem fallback (`PowerShellFileSystem`) and the new `InstanceMethods.shell` hook. The CLI takes `--os windows`.
- Updated dependencies [11fef54]
- Updated dependencies [37831bf]
  - computesdk@4.2.10
  - @computesdk/platform@0.2.39

## 2.8.9

### Patch Changes

- 24ff1e6: Sizes take either spelling everywhere, in any case: a size class (`lg`) and its platform name (`large`) are the same size.

  - `sizeClass: 'large'` is `sizeClass: 'lg'`, and adapters and size resolvers still only see `lg`. New exports: `INSTANCE_SIZE_NAMES` and `canonicalInstanceSizeClass`.
  - The hosted `platform()` provider takes `size: 'lg'` as well as `size: 'large'`, and gains the missing `xsmall`. It now also takes `sizeClass`, sent as the platform `size`.
  - The CLI's `--size` (create, route, move, resize) and `--cap` take either spelling and send the platform name. Their help lists both spellings and says that a Mac with no size gets each provider's smallest Mac, not `medium`.

- Updated dependencies [24ff1e6]
  - computesdk@4.2.9
  - @computesdk/platform@0.2.38

## 2.8.8

### Patch Changes

- Updated dependencies [2244ef3]
- Updated dependencies [2244ef3]
- Updated dependencies [2244ef3]
  - computesdk@4.2.8
  - @computesdk/platform@0.2.37

## 2.8.7

### Patch Changes

- Updated dependencies [b78ab4f]
  - computesdk@4.2.7
  - @computesdk/platform@0.2.36

## 2.8.6

### Patch Changes

- 93b483c: Daytona and Namespace boot macOS through the standard `os` option. Daytona creates Macs with `createMacos` from `base-macos` (or a captured macOS image named as `templateId`) on Macs the organization reserves, sized `lg`, `xl` and `2xl` in Mac cores, always with an explicit lifetime; a create with no reserved Mac free fails naming Daytona's code (`NO_FREE_SLOT`, `NO_ACTIVE_RESERVATION`, …). Namespace boots bare Apple silicon Macs with no container, sized `lg` (6x14), `xl` (12x28) and `2xl` (16x56), runs commands on the Mac through `/bin/sh` with a usable `PATH`, keeps create-time envs in `~/.computesdk/env`, and refuses the Linux container's options on a Mac. Both declare `os` in `./metadata`, and their size resolvers read `os: 'macos'` so metadata callers get Mac shapes. `applyOsPatch` merges nested native OS options (Namespace's `instanceOptions.shape.os`) beside a caller's own instead of refusing them. The CLI's `--os` help describes Mac sizes.
- Updated dependencies [93b483c]
  - computesdk@4.2.6
  - @computesdk/platform@0.2.35

## 2.8.5

### Patch Changes

- Updated dependencies [2986d38]
  - computesdk@4.2.5
  - @computesdk/platform@0.2.34

## 2.8.4

### Patch Changes

- ebfa1a0: Add the standard `os` create option (`linux` or `macos`) and the `provider.os` declaration. Adapters boot Linux unless they declare otherwise; Tuist declares Linux and macOS (`os: 'macos'` sets `platform: 'darwin'`) and Offstage declares macOS only. The OS is resolved before the size, `compute` skips providers that cannot boot it, and the hosted platform forwards it. Tuist and Offstage gain `./metadata` entry points; Tuist now declares `getExpiresAt` and its command limit, without which it could not be constructed. The CLI takes `--os` on `create`, `run` and `route`, and `sandboxes settings set --os` sets the org's Sandboxes OS rule (what a create that names no OS boots), which `sandboxes settings` shows.
- Updated dependencies [ebfa1a0]
  - computesdk@4.2.4
  - @computesdk/platform@0.2.33

## 2.8.3

### Patch Changes

- 91aa6ad: Add sandbox post-boot operations to `@computesdk/cli`: `compute restart`, `compute move`, `compute resize`, per-sandbox `compute connections get|set`, and `compute backups list|schedule|create` (all available both at top level and under `compute instances`).
- Updated dependencies [67caf06]
  - computesdk@4.2.3
  - @computesdk/platform@0.2.32

## 2.8.2

### Patch Changes

- Updated dependencies [93c4a41]
  - computesdk@4.2.2
  - @computesdk/platform@0.2.31

## 2.8.1

### Patch Changes

- 042a9e6: Fix `--org <slug>` flag handling on `compute templates` and `compute connections` (and their `compute instances` aliases) so `--org` works both before and after subcommands without being silently dropped.
- 24f2d0e: Add sandbox compose options (`template`, `modules`, `connections`, `repos`, `prompt`, `setupScript`) to the platform SDK and `compute new` / `compute instances create`, and add `templates` (CRUD + `build`) and `connections` commands under both `compute instances` and top-level `compute`.
- Updated dependencies [24f2d0e]
  - computesdk@4.2.1
  - @computesdk/platform@0.2.30

## 2.8.0

### Minor Changes

- 1d795be: Sandbox groups: create N sandboxes together and get them back once all are ready.

  - SDK: `compute.instances.createMany({ count, spares, readyTimeoutMs, deadlineMs, maxAttempts, ...createOptions })` creates a group through the ComputeSDK platform router (`POST /api/v1/sandboxes/groups`), waits until it is ready, and returns ordinary instance handles plus `release()`. `spares` starts extras and keeps the first `count` ready; with `deadlineMs`, slow and failed creates are replaced until then. A group with nothing ready throws `InstanceGroupError` with the reason. Other providers refuse `createMany`.
  - CLI: `compute new --count N [--spares --ready-timeout --deadline --max-attempts]` creates a group and prints the ready sandbox IDs (`-q` prints only the IDs); `compute sandboxes group <id> [--wait | --release]` reads, waits for, or releases one.

### Patch Changes

- Updated dependencies [1d795be]
  - computesdk@4.2.0
  - @computesdk/platform@0.2.29

## 2.7.19

### Patch Changes

- c742c3c: `extendLifetime(ms)` now moves an instance's deadline `ms` later on every adapter: a sandbox due at 3pm, extended by 1h, is due at 4pm. Before, some adapters set the deadline to now + ms (which could shorten it) and others only lengthened it to now + ms.

  - New `instance.getExpiresAt()`: the current deadline, read fresh from the provider (`null` when there is none). Every adapter with `extendLifetime` has it, and the factory refuses one without it, so a caller can bring a deadline to a target by extending `target - getExpiresAt()`.
  - Adapters read the current deadline fresh at extend time and never add a deadline to a sandbox that has none. beam, isorun, run-cloud and sandbox0 can't report or move their deadline by an amount, so they no longer offer `extendLifetime`.
  - The platform provider adds to the sandbox's current timeout, so paused time no longer inflates an extension, and gains `pause()`/`resume()` and the `requirePause` create option.
  - Adapters with plan-dependent limits take an optional `lifetimePlan` config; with it, `minLifetimeMs` is checked against that plan's limit instead of the lowest one. New core helpers `lifetimeForPlan` and `extendFromNowMs`.
  - CLI: `sandboxes extend --for` adds to the timeout; `--timeout-ms` is validated (and accepts `2h`) and must cover `--min-lifetime`.
  - Removed unused `extensionBasis`, the never-thrown `exceeds` error code and `lifetimeCeilingMs`.

- Updated dependencies [c742c3c]
  - computesdk@4.1.40
  - @computesdk/platform@0.2.28

## 2.7.18

### Patch Changes

- Updated dependencies [8f589e5]
- Updated dependencies [70490b6]
- Updated dependencies [ff04748]
  - computesdk@4.1.39
  - @computesdk/platform@0.2.27

## 2.7.17

### Patch Changes

- 34e2008: Add sandbox pause and resume to the CLI. `compute instances pause [id]` and `compute instances resume [id]` pause a running instance (no compute billed, timeout stopped) and bring it back. `--pause files|memory` on `new`, `create`, `run` and `route` places only on providers that can pause, and `compute {instances,actions} settings set --pause files|memory|none` sets the org's routing rule, which `settings` shows. `get` and `list` show a paused instance, `list --status paused` filters to them, and `extend --for` counts running time, so paused time no longer shortens an extension. `SandboxSummary` gains the optional `pausedAt`, `pausedMs` and `pausedStorageUsd` fields.
- Updated dependencies [34e2008]
  - computesdk@4.1.38
  - @computesdk/platform@0.2.26

## 2.7.16

### Patch Changes

- computesdk@4.1.37
- @computesdk/platform@0.2.25

## 2.7.15

### Patch Changes

- 530537c: Add sandbox lifetimes to the CLI. `compute instances extend [id] --for 2h | --to 6h` keeps a running instance alive longer. `--min-lifetime <duration>` on `new`, `create`, `run` and `route` places only on providers that keep a sandbox running that long. `compute {instances,actions} settings set --min-lifetime <duration|none>` sets the org's routing rule, and `settings` shows it. `settings` also labels the promo pool's `free` strategy, and `route` prints the hold's duration as `72h` instead of raw ms.

## 2.7.14

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/platform@0.2.24

## 2.7.13

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/platform@0.2.23

## 2.7.12

### Patch Changes

- 23afe8c: Add `compute byok concurrency set|clear` to set the most sandboxes an org runs on its own provider key at once, and show the limit and live count in `compute byok show`. A full key routes creates to the next provider instead of failing.

## 2.7.11

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/platform@0.2.22

## 2.7.10

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/platform@0.2.21

## 2.7.9

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/platform@0.2.20

## 2.7.8

### Patch Changes

- be68291: Remove `--resources` from `compute actions settings set` and `compute instances settings set`, and the `resources` rows from `settings`. The platform dropped per-provider BYOK sizes: the org's own keys boot the routed size, as managed accounts do.
  - computesdk@4.1.31
  - @computesdk/platform@0.2.19

## 2.7.7

### Patch Changes

- d59b289: `compute {sandboxes,actions} settings set` gains `--weights`, `--fallback-strategy none|auto|cheapest`, `--[no-]byok-only` and `--byok-provider <provider>=first|fallback|only`, and `--routing custom`. `settings` prints the provider order, the custom split and each provider's BYOK mode from newer servers.

## 2.7.6

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/platform@0.2.18

## 2.7.5

### Patch Changes

- 1458aba: Raise the hosted buffered command timeout to 790 seconds. Longer SDK requests automatically follow a tracked sandbox process, and timed CLI jobs have a sandbox-side deadline if the CLI disconnects. On images that can't run tracked processes (bare Alpine without Node.js), long SDK commands warn and run once with a 790-second timeout. A long SDK command whose job can no longer be followed is killed instead of left running.
- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/platform@0.2.17

## 2.7.4

### Patch Changes

- 315fe3d: Add sandbox create dry runs. `compute new --dry-run` and `compute instances create --dry-run` send the create with `dryRun: true` and print the plan (placement, rate, estimated cost, hold against balance, the router walk with each entry's verdict, how `auto`/`cheapest` spread creates across managed accounts and at what rate, cooling providers, warm-pool eligibility and replay) without creating anything; `--json` prints the plan and the command exits 1 when it cannot place. The SDK adds `compute.instances.plan(options)` (also `compute.sandbox.plan` and the platform provider's `instances.plan`), taking the same options as create and resolving with a typed `SandboxPlan`; the plan types are exported from `computesdk` and `@computesdk/platform`. Against a server that does not yet support `dryRun`, a plan that comes back as a created sandbox destroys that sandbox and fails with `dry_run_unsupported`.
- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/platform@0.2.16

## 2.7.3

### Patch Changes

- 76ebcb7: Managed routing strategy `computesdk` is now `auto` (`--routing auto`, `--strategy auto`); `computesdk` is still accepted, and both display as Auto.

## 2.7.2

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/platform@0.2.15

## 2.7.1

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/platform@0.2.14

## 2.7.0

### Minor Changes

- d34915b: `compute sandboxes create`, `run` and `route` take `--strategy <computesdk|cheapest|custom>` to order managed accounts for one create, and `--ignore <providers>` to never place on those providers.

## 2.6.24

### Patch Changes

- 5c1f183: `--region` on sandbox create, run, new and route takes standard areas (`us-west,us-east`, any case) or, with one `--provider`, that provider's own region id (`--provider vercel --region sfo1`). `--region-class` stays as a hidden alias. Areas are strict unless you add `--region-prefer`, which falls back to any region; `--region-only` is now hidden, since strict is the default.

## 2.6.23

### Patch Changes

- 27e07f6: `compute sandboxes create`, `run`, `new` and `route` take `--region-class <areas>` (standard areas in preference order, e.g. `us-west,us-east`) and `--region-only` (strict: fail if no listed area fits), matching the API's and MCP's `regionClass` and `regionMode`.

## 2.6.22

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/platform@0.2.13

## 2.6.21

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/platform@0.2.12

## 2.6.20

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/platform@0.2.11

## 2.6.19

### Patch Changes

- 9099e19: `--size` help now lists `3xlarge` as 32 vCPU / 64 GiB, matching the platform's sizes.

## 2.6.18

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/platform@0.2.10

## 2.6.17

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/platform@0.2.9

## 2.6.16

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/platform@0.2.8

## 2.6.15

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/platform@0.2.7

## 2.6.14

### Patch Changes

- 6b5e70b: Expose everyday sandbox commands directly under compute, guide users with shorter
  first-workload examples, and open browser-assisted device login for interactive
  creation with an empty credential store before continuing the requested command.
  Keep existing command paths, version shorthand and noninteractive auth behavior.

  Match the familiar exec command pattern: interpret a single argument as a remote
  shell command, preserve multi-argument quoting, and support --detach, --stream,
  and --timeout in seconds while keeping spawn and --timeout-ms compatible.

  Add read-only status diagnostics, resumable device login with explicit JSON and
  wait modes, root-level kill/wait, and run completion summaries with confirmed
  cleanup and settled cost when available. Machine-readable runs emit JSON Lines.

  Support provider-first project creation (`compute new e2b .`) and one-way sync
  between local directories and sandboxes, including sandbox relays, gitignore
  filtering, incremental copies, dry runs, explicit deletion, and polling watch mode.

  Reuse the pinned platform OCI checkpoint engine for sync scanning, diffing,
  capture and integrity-checked restore, with selected-layer transfers and guarded
  destination updates instead of a separate snapshot implementation.

  Retain full sync captures in platform-managed storage for 30 days before applying
  destination changes, and report snapshot IDs and expiry while cleaning only
  filesystem staging. Storage billing is unchanged.

## 2.6.13

### Patch Changes

- computesdk@4.1.18
- @computesdk/platform@0.2.6

## 2.6.12

### Patch Changes

- Updated dependencies [a995462]
  - @computesdk/platform@0.2.5

## 2.6.11

### Patch Changes

- 83f77cb: `compute sandboxes|actions settings` shows the managed routing strategy (ComputeSDK recommended, Cheapest or Custom) and its order; `settings set --routing` takes `computesdk`, `cheapest` or a provider order. `compute sandboxes options` says how managed accounts are ordered.

## 2.6.10

### Patch Changes

- 73d7ed4: `compute sandboxes create` / `compute new` now say how to use the sandbox next — exec a command, start a server, get its public URL, destroy it — and that it bills until it's destroyed (on stderr; skipped with `-q`/`--json`).
- 0343caf: Support the platform 2xlarge (16 vCPU / 32 GiB) and 3xlarge (32 vCPU / 128 GiB) sizes in help and per-size price caps.

## 2.6.9

### Patch Changes

- 42d7e47: Add `compute sandboxes options` (and `compute new --list`): everything you can create sandboxes on, in your Sandboxes router's order — each ComputeSDK managed account with its price per size (billed from credit) and each BYOK provider (billed by the provider) — plus where a plain `compute new` would land.

## 2.6.8

### Patch Changes

- 52c6a6f: Fix flags given before a subcommand being silently dropped: `compute credits --org team-b topup 50` now tops up team-b instead of your active org. Applies to every command group that declares shared flags on the parent and its subcommands (`credits`, `byok`, `actions runs|workflows|providers|repos|installations|slack|settings`, `sandboxes settings`, `invitations`, `org invitations`). A flag given to the subcommand itself still wins.

## 2.6.7

### Patch Changes

- 4c627af: Add `compute credits` — your prepaid credit, which managed accounts bill from: `compute credits` (balance and holds), `compute credits ledger`, and `compute credits topup <usd>` (prints the Stripe checkout link, and the credit you'll receive after the top-up fee when the platform reports it). These lived under the hidden `compute market`, where they still work.

## 2.6.6

### Patch Changes

- da83167: Make the CLI router-first. `compute sandboxes settings` / `compute actions settings` show the router: managed routing (ComputeSDK default or your own managed order) and BYOK use, and `settings set` takes `--routing`, `--byok off|first|fallback|only` and `--byok-order` (`--order` stays as a hidden alias). New `compute sandboxes route` shows where a create would land, whether it's billed from ComputeSDK credit (managed) or by your provider (BYOK), the price and the router's walk; `quote` remains as a hidden alias. Sandbox output labels each placement managed or BYOK. Market commands and flags are hidden from help. `compute sandboxes create|route --provider daytona[,e2b]` narrows the router to those providers for one request, keeping its BYOK mode and order. Add `--byok` (only your own keys) or `--managed` (only ComputeSDK managed accounts) to override the router's BYOK mode for that request. `create --order` is hidden (still accepted). New `compute new` is short for `compute sandboxes create`; `compute new vercel` or `compute new --vercel` picks the provider (same as `--provider vercel`). `create` / `new` print where the router will place the sandbox (provider, managed or BYOK, size, who bills it) before waiting for it to boot.
- Updated dependencies [da83167]
  - @computesdk/platform@0.2.4

## 2.6.5

### Patch Changes

- 9e83843: Actions parity with the dashboard:

  - `compute actions runs` works without a repo argument (every repo the org has) and takes the platform's run filters: `--event`, `--workflow` (path, name or file name), `--search`, `--archived` and `--reliability`. `--day <YYYY-MM-DD>` lists one day's runs page by page (`--time-zone`, `--cursor`, `--all` to follow every page). New `compute actions runs days` prints how many runs each day holds, and `compute actions runs archive|unarchive <run-id...>` archives or restores runs.
  - New `compute actions workflows [repo]` lists workflows with their controls (on/off, provider order, snapshot cap) and latest run; `--all` adds user-disabled workflows and those on disabled repos, and `--ref <ref>` lists the workflow files only that branch or tag has, with their inputs. `compute actions workflows enable|disable|set <repo> <workflow>` changes a workflow's controls. `compute actions dispatch --ref <ref>` now also finds a workflow that exists only on that ref and dispatches it by path.
  - `compute actions repos` rows show each repo's run count, latest run and next poll. New `compute actions branches <repo>` lists a repo's refs (`--search`, `--archived`), `compute actions repos poll <repo>` polls it now (one poll per 30 s; a second prints when to retry), and `compute actions repos set <repo> --fork-prs allow|refuse` sets whether fork pull requests run CI.

  Archive/unarchive, workflow enable/disable/set, repos poll and repos set need an owner or admin, ask for confirmation on a terminal, and need `-y` elsewhere (they exit 1 without it).

- b122dd2: Depend on `@benchsdk/cli` ^0.9.5 and `@benchsdk/runner` ^0.8.6, the releases carrying the bench commands `compute bench` now bundles (benchmark management, the org run feed, daily run again, run analytics) and the `providers` login scopes `compute byok` needs.
- ccbe8e4: `compute bench` forwards `COMPUTE_PLATFORM_URL`, `COMPUTE_API_KEY` and `COMPUTE_ORG` (or a leading `compute --org <slug> bench …`) to bench as `BENCHMARKS_PLATFORM_URL`, `BENCHMARKS_PLATFORM_API_KEY` and `--org`, without overriding bench's own settings, and a refused connection names the URL it tried. `compute whoami` and `compute org current` read `COMPUTE_API_KEY`; with an org API key they print the key's organization and no user instead of "No credentials found".
- 27a2166: `compute bench` exposes the newer bench commands: `benchmarks archive|restore|describe|mute|unmute|pause|resume`, `benchmarks list --status`, `runs archive|unarchive`, `runs feed|days|day`, `reliability`, `reliability cards`, `activity`, and `run-again [--wait]` / `run-again status` (the daily Run again, next to the released `runs run-again`). `cli-manifest.json` marks the bundled `@benchsdk/runner` / `@benchsdk/cli` with `"linked": true, "released": false` while they resolve to a local benchmarks checkout instead of an npm install.
- 3ab2f31: New `compute byok` commands for the org's BYOK providers over `/api/v1/providers`: `compute byok [list]`, `show`, `configure [--verify]`, `verify`, `remove [-y]`, and `rate set <provider> <usd> [--per]` / `rate clear` for custom rates. A custom rate is for the org's own cost reporting only — it never changes billing. `compute actions providers configure|verify|remove` are deprecated in favour of `compute byok`. User logins need `compute login` once more to pick up the `providers` scopes.
- 02f2189: Add a hidden `compute __manifest` command that prints the CLI's command tree (commands, aliases, arguments, flags, global flags, and the bundled `@benchsdk/runner` / `@benchsdk/cli` versions behind `compute bench`) as JSON. The package now ships the generated `cli-manifest.json`; regenerate it with `pnpm --filter @computesdk/cli run manifest`.
- 280c4b4: `compute instances list` takes the dashboard's filters and sort: `--customer-only` (leave out idle platform sandboxes), `--search <text>` (label, id, provider, provider sandbox id or product), `--sort created|name|cost|runtime` and `--direction asc|desc`. `--status` help now names `active` (every status but destroyed), which the API already accepted.
- d9949d5: Sandbox spend and routing on the CLI:

  - New `compute instances costs [--customer-only]` shows the org's sandbox spend (running, settled, total and per provider) from `GET /api/v1/sandboxes/costs`.
  - `compute instances settings set` takes `--resources <provider>=<preset|none>` and `--warm-pool <provider[:region]>=<0..16>` (both repeatable), and `compute instances settings` prints the resources and warm-pool rows (a provider's size shows only the fields it sets, e.g. `blaxel  2048 MB`).

- 19fcf13: Org members and invitations on the CLI:

  - New `compute org members` lists the organization's members (email, role, name, member id); `--org <slug>` picks the org for a user login.
  - New `compute org invitations` lists pending invitations with their links, and `compute org invitations cancel <invitationId>` cancels one.
  - New `compute org invite <email> [--role member|admin]` creates an invitation and prints its link, noting when the email was not sent. Owner invitations are refused (they stay in the web app).
  - New `compute org member set-role <member> <member|admin>` and `compute org member remove <member>` take a member id or email.
  - New `compute org leave` leaves the organization; it needs a user login (`compute login`).
  - New `compute invitations` lists your own pending invitations, with `show <id>`, `accept <id>` and `decline <id>`; they need a user login, and an org API key is refused with `user_credential_required`.
  - Invite, cancel, set-role, remove, leave and decline ask for confirmation on a terminal and need `-y` elsewhere (they exit 1 without it); accept does not ask.
  - These commands call `/api/v1/organizations/current/{members,invitations,leave}`, `/api/v1/me/invitations` and `/api/v1/invitations/{id}[/accept|/decline]`, and print the platform's error `hint`.

## 2.6.4

### Patch Changes

- 86a24e9: Add `compute actions schedule` for timezone-aware upcoming fires and paginated past runs, with filters, JSON output and next-page hints.
- 7b74e97: Bump @benchsdk/runner to 0.8.3 for `compute bench runs run-again`.
- Updated dependencies [8e11040]
- Updated dependencies [7b74e97]
  - computesdk@4.1.17
  - @computesdk/platform@0.2.3

## 2.6.3

### Patch Changes

- 74f256d: Add `compute agents run <agent> --resume <sessionId>` to restore a stopped conversation on a replacement sandbox with its persistent agent disk.

## 2.6.2

### Patch Changes

- b897c18: Add `compute agents` (alias `ag`): managed agents on the platform's `/api/v1/agents` API — `list`, `create`, `describe`, `update`, `delete`, `sessions`, `run`, `session`, `send`, `events` (`--follow` polls), `stop`.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - computesdk@4.1.16
  - @computesdk/platform@0.2.2

## 2.6.1

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/platform@0.2.1

## 2.6.0

### Minor Changes

- 0a54571: New `@computesdk/platform` provider: hosted ComputeSDK Platform sandboxes behind the same `compute`/`sandbox` interface — market placement, own-keys provider orders, quotes and org billing handled server-side. The shared transport (`PlatformClient`, `PlatformApiError`, `PlatformClientError`, `resolvePlatformAuth`, SSE readers) moved out of the CLI into this package; the CLI imports it and keeps the old `actions-client` names re-exported for one release. `compute sandboxes exec` gains `--cwd` and `-e/--env` like `spawn`. In `computesdk`, `createWithFallback` now rethrows immediately on an error flagged `fallback: false`, and the all-failed error keeps the original errors on `.errors`.

### Patch Changes

- Updated dependencies [0a54571]
  - @computesdk/platform@0.2.0
  - computesdk@4.1.14

## 2.5.8

### Patch Changes

- 4e05572: `compute actions benchmarks <run-id>` — the benchmark runs an Actions run produced (per-provider composite score, success rate, metrics; `--json` for agents), and `compute actions run` shows a one-line `benchmarks:` digest when the run carried a benchmark.

## 2.5.7

### Patch Changes

- 854e118: `run -d`/Ctrl-C-`d` summary: print the full instance id and a bare `destroy` hint (the short `3f2a…` form was not accepted back by the command). `snapshot-delete <id>` on the implicit instance now logs the resolved id instead of "undefined".
- e5e1bea: instances UX: compact human output for create/get/list (`--verbose` for the old detail view), `-q/--quiet` for script-friendly IDs and URLs, a per-directory current instance (`use`, `COMPUTE_INSTANCE`, implicit ID resolution across all commands), and `run` (create + spawn + wait + destroy in one command, with `--keep` and `-d` modes and an interactive Ctrl-C prompt).
- 81c38d5: `compute instances cp` — copy files and directories between the local filesystem and a sandbox through the platform transfers API (`POST /sandboxes/{id}/transfers` + `/complete`). Remote side is `[id:]/abs/path` (omitted id = current instance); upload tars locally, PUTs to a presigned URL, and the box extracts; download reverses it. Prints `copied N files (size) → dest` (`-q` prints nothing; TTY progress past 10 MB).
- f22f0a8: `compute instances serve` — spawn a server, wait for its port to listen on a public address (via the platform `/ports` endpoint), and print the provider URL. Loopback-only binds fail with the 0.0.0.0 bind hint; a server that exits first reports its exit code and last log lines. `-q` prints only the URL.

## 2.5.6

### Patch Changes

- c50c46e: `compute actions dispatch --with-changes`: a workflow file that exists only in your working tree can now be dispatched. The CLI computes the diff before the catalog lookup and, when the diff creates the requested workflow, dispatches it by `repoFullName + workflowPath` so the platform builds the run from the diff. Dispatching a missing `.github/workflows/*` path from a dirty tree without the flag now hints at `--with-changes`.
- c93d05b: `compute market` now covers the buyer side: `cap` (show/set/clear the org market cap), `bids`, `bid`, `cancel-bid`, `purchases`, `credits`, `ledger`, and `topup` (prints a Stripe checkout link).

## 2.5.5

### Patch Changes

- 7028949: `compute actions dispatch --with-changes`: run your local changes without committing. Everything the working tree has beyond `origin/<ref>` (local commits, edits, untracked files) is sent as a unified diff via `POST /api/v1/actions/patches` and applied after checkout; `--ref` defaults to the current branch. Dispatching from a dirty tree without the flag prints a hint.
- cfbe401: `compute actions dispatch --with-changes`: fix untracked files being dropped or misplaced when run from a subdirectory — `ls-files --others` and the `diff --no-index` for each untracked file now run from the repository root so patch paths stay repo-relative.

## 2.5.4

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13

## 2.5.3

### Patch Changes

- 90bbdd1: Add `compute actions repos sync`: re-reads the GitHub App installation so repos granted after install show up.

## 2.5.2

### Patch Changes

- Updated dependencies [ef8770f]
  - computesdk@4.1.12

## 2.5.1

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11

## 2.5.0

### Minor Changes

- 797a67d: Add `compute sandboxes settings` and `compute actions settings` (plus `settings set`) — read and update the org's per-lane routing policy over `GET/PATCH /api/v1/{lane}/settings`: provider `--order`, `--order-type` (sandbox lane supports `inherit`), whole-lane `--general-cap`, and per-size `--cap <size>=<usd>/<unit>` (or `=none` to clear). Prices require a unit, same as `--max-price`.

## 2.4.0

### Minor Changes

- 1d028e3: Print every human-readable rate in all three units, per hour first (`$0.1008/hr · $0.00168/min · $0.000028/s`). Covers `sandboxes create/get/list/quote` (placement rate, cap, protection limit, cheapest live, reference), `market book/listings/sell/price` (asks, bids, fills, queued rates). Rates print with up to 4 significant decimals, never scientific notation; money amounts (balances, costs, holds, credits, settlements) print as `formatMoney` — always 2 decimals with thousands separators (`$1,234.56`), keeping 4 significant digits only for non-zero amounts under $0.01.

### Patch Changes

- 90bd5ee: `compute actions vault`: `--proxy`/`--inject`/`--hosts` delivery flags on `vault set`, a `vault delivery` command that reclassifies an existing secret's labels via PATCH without its value, and labels shown in `vault ls` output.

## 2.3.2

### Patch Changes

- d15f73b: Market book privacy: the order book no longer exposes buyer org ids — `MarketBook` bids carry `mine` instead of `organizationId`, and `market book` prints "(yours)" on your own open offers.

## 2.3.1

### Patch Changes

- 7ae8617: Exit quietly on EPIPE when stdout/stderr closes early (e.g. piping into `jq`), and add `--json`/`--base-url` to `whoami`/`org current`, and `--json` to `logout` for consistency with the rest of the CLI.

## 2.3.0

### Minor Changes

- 4306699: Sell into the sandbox market lane: `compute market sell --use-case <actions|sandbox>` (default `actions`) posts a listing into that lane — the principal must be approved for it (`market_lane_not_approved`); `market book --use-case` filters the book to one lane; `market listings` shows each listing's lane column and `market status` shows the principal's approved lanes. `sell`/`price` now require a unit on `--price` — `--price 0.12/hour` or `--price 0.12 --per hour` — matching `--max-price`.

## 2.2.0

### Minor Changes

- 7c14764: `compute sandboxes`: add `quote` (`size`/resources, region, timeout, order type, max price) and `create --size <small|medium|large|xlarge>` plus `--max-price`/`--max-price-per`, `--order-type`/`--market`, mirroring the platform-sizes API.

## 2.1.1

### Patch Changes

- a0b4dae: fix(cli): pass flags inside `sandboxes exec`/`spawn` commands through to the sandbox. `exec <id> uname -a` and `spawn <id> node -e "…"` no longer get eaten as CLI options; CLI options go before the command and `--` still works.

## 2.1.0

### Minor Changes

- 8cd26d2: Add `compute org` and a one-off org override.

  - `compute org list` / `compute org use <slug>` / `compute org current` (alias:
    `compute whoami`), backed by `GET`/`POST /api/v1/organizations` and
    `GET /api/v1/me` via `@benchsdk/cli` — mirrors `bench org`. The active org is
    stored per user and client on the platform, so `org use` applies everywhere
    the login is shared.
  - `--org <slug>` (root flag, or on any `sandboxes` / `actions` / `market`
    subcommand) and the `COMPUTE_ORG` env var send `X-Org-Slug` on requests.
    Precedence: `--org` > `COMPUTE_ORG` > the stored login's org. The platform
    ignores the header for org API keys.
  - `compute login` now prints the active org after authenticating:
    "Logged in as you@… — active org: acme (change with `compute org use <slug>`)".

  Requires `@benchsdk/cli@^0.7.1` (org/credentials helpers are exported there).

### Patch Changes

- a6c94b9: Remove the gateway `COMPUTESDK_API_KEY` entry from `compute providers` — the CLI no longer uses it for anything.

## 2.0.0

### Major Changes

- d05ef7c: Remove the legacy console auth and its commands. `compute create`,
  `compute sandbox`, `compute connect`, `compute workspace`, `compute run`, and
  the interactive REPL are gone — sandbox management lives under
  `compute sandboxes` (the platform `/api/v1/sandboxes` API).

  Auth now follows the Actions CLI: `compute login` / `compute logout` /
  `compute --login` / `compute --logout` run the platform OAuth device flow
  through `@benchsdk/cli` and share `~/.benchsdk/credentials.json` with
  `compute bench auth login` (which still works). The browser flow to
  console.computesdk.com and the `~/.computesdk/credentials.json` store were
  deleted — run `compute login` once after upgrading.

## 1.0.16

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10

## 1.0.15

### Patch Changes

- bc6f23e: `compute sandboxes` covers the new `/v1` surface: `spawn --stdin` keeps a job's stdin pipe open, `stdin`/`close-stdin` write and close it (`--data`, `--file`, or piped; `--base64` for binary), `snapshots`/`snapshot`/`snapshot-delete` wrap the snapshot CRUD, and `get`/`list`/`attach` now show the effective image and attach region.

## 1.0.14

### Patch Changes

- 9e17bee: `compute actions dispatch` gains `--max-bid <usd>` and `--max-bid-per <second|minute|hour>`: an optional per-dispatch market price ceiling sent as `maxPriceUsd`/`maxPricePer`. Jobs that can't be filled at the price fall through to the next provider-order entry.
- 5cfe41c: cli(market): refuse `market credential connect` to untrusted hosts — the credential field metadata a host returns selects which local env vars get read and posted back, so `--allow-untrusted-host` no longer extends to it (same guard as vault values)
- 68475a8: cli(market): `compute market replace <listing-id>` pauses a listing and evicts every live sale on it; `compute market replace --fill <fill-id>` evicts one sale. Evicted sales settle for seconds lived and an Actions job on the capacity re-places on the buyer's next provider. Replaced sales now show their state in `market book`.
- abdaf3e: `compute market` — the sell side of the compute market, for orgs the platform flags `market_provider` (same org API key as `compute actions`). Post listings with `market sell --price` (`--per` defaults to second), manage them with `listings`/`price`/`pause`/`resume`/`withdraw`, read the book with `market book`, payouts with `market settlements`, seller identity with `market status`, and connect the executor credential listings fill under with `market credential connect` (fields resolved from `<PROVIDER>_<FIELD>` env vars, e.g. `TENSORLAKE_API_KEY`).
- 0d238ab: `compute sandboxes` (`sbx`) — drive sandboxes through the platform's `/v1` API: create/list/get/destroy, `exec` one-shot commands, `spawn`/`ps`/`logs`/`wait`/`kill` detached daemon processes, `ls`/`cat`/`write`/`mkdir`/`rm` filesystem ops, and `url` port resolution.
- Updated dependencies [f1a8578]
  - computesdk@4.1.9

## 1.0.13

### Patch Changes

- 81c7153: Add `compute actions vault ls|set|get|rm` for the org vault (secrets and variables) over `/api/v1/vault`. `set` reads the value from stdin or `--from-file` and sends it exactly as read; `get` prints a variable or a secret created `--revealable`.

## 1.0.12

### Patch Changes

- 1718c06: Harden `compute actions`: structured JSON error envelope under `--json`, stored `compute bench auth login` platform credentials as an auth fallback (flag > env > stored), HTTPS required for non-loopback base URLs, and an explicit `--manual` dispatch option.

## 1.0.11

### Patch Changes

- c77a730: feat(cli): `compute actions inspect <run-id>` — run introspection

  Reads `GET /api/v1/actions/runs/{runId}/state` and prints the context that
  decided how the run behaved: each job's declared vs resolved `runs-on`
  labels and the runner image actually used, `container:` pins, cache keys
  saved/restored in the run window, the names (never values) of secrets
  bound, concurrency groups, timeout/fetch-depth overrides, and placement
  attempts with the winning provider:region. `--json` prints the raw
  inspection document.

- d52afb5: feat(cli): `compute actions summary` + inline failure digest in `compute actions run`

  Reads `GET /api/v1/actions/runs/{runId}/summary` and prints each failed job
  with its failed steps and a bounded, secret-redacted tail of the failing
  output — so debugging a red run does not mean paging the full log. `compute
actions run <id>` prints the same digest inline for failed runs when the
  deployment serves the summary route; `--json` carries it as `summary`.

  - computesdk@4.1.8

## 1.0.10

### Patch Changes

- f0a227a: `compute actions history <repo> --workflow <path|name>` — recent run history with per-job/step failure rates (the flakiness signal from `GET /api/v1/actions/history`), with `--branch`, `--job`, `--limit`, and `--json`.
- b3020fb: feat(cli): `compute actions providers` gains `configure`, `verify`, `remove`

  `configure <provider>` saves the org's provider credential via
  `PUT /api/v1/actions/providers/{provider}/key` (`--key` or `--field
name=value`), `--verify` runs the placement probe,
  `verify <provider>` re-runs it, and `remove <provider>` deletes the stored
  key. Requires an owner/admin-level org API key.

- 4c9bf19: feat(cli): `compute actions providers` lists the org's registered providers

  Reads `GET /api/v1/actions/providers` and prints each registered ComputeSDK
  provider with its credential state, act capability, selectable regions, and
  position in the org's provider order — so CI tooling can enumerate provider
  ids instead of hardcoding them. `--json` prints the raw response.

- 1067ad4: feat(cli): `compute actions dispatch` accepts `--provider`/`--provider-region`

  Passes the run's provider override through to the v1 dispatch API (`provider`,
  `providerRegion`) so a manually dispatched run can be pinned to one provider
  (and optionally one region) instead of following the org provider order.
  `compute actions run` also prints `dispatched to: provider[:region]` when the
  run carries an override.

## 1.0.9

### Patch Changes

- 866ef0b: Add `compute actions` command group — drive the benchmarks-platform Actions v1 API end-to-end:

  - `actions dispatch <repo> --workflow <path|name> [--ref <ref>] [--inputs k=v...]` — resolves the workflow via `/workflows`, dispatches, prints run id + dashboard URL
  - `actions runs <repo> [--status ...] [--branch ...]` — recent run list
  - `actions run <run-id>` — full detail incl. jobs, provider:region placement, placement attempts
  - `actions logs <run-id> [--job] [--step] [--follow]` — byte-offset resumable slices; `--follow` uses SSE (single job) or the multiplexed run stream (all jobs), resuming cursors on reconnect
  - `actions cancel|rerun <run-id>`
  - `actions artifacts <run-id> [--job] [--out <dir>]` — list or download

  Auth via `COMPUTE_API_KEY` or `--api-key`; `--base-url` overrides the platform.computesdk.com default; every subcommand supports `--json`.

  Fold the bench CLI under compute: `compute bench <args>` dispatches to `@benchsdk/runner`'s `run()`, covering the full `bench` surface (`run`, `check`, `auth`, `org`, `benchmarks`, `runs`, `results`, `iterations`, `artifacts`, `logs`, `export`) — one implementation, both bins.

  Also fixes `@computesdk/cli` failing to start at all: `providers.ts` imported `PROVIDER_NAMES`/`isProviderAuthComplete`/etc. from `computesdk`, which no longer exports them — provider detection is now env-var based, and `installer.ts` had an undefined `resolveApiKey` reference.

- 04b5ac9: Rename the `compute actions` env vars to `COMPUTE_API_KEY` and `COMPUTE_PLATFORM_URL` (the `BENCHMARKS_PLATFORM_*` names remain as fallback aliases).
  - computesdk@4.1.7

## 1.0.8

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6

## 1.0.7

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5

## 1.0.6

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4

## 1.0.5

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3

## 1.0.4

### Patch Changes

- computesdk@4.1.2

## 1.0.3

### Patch Changes

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1

## 1.0.2

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0

## 1.0.1

### Patch Changes

- Updated dependencies [aa4ca58]
  - computesdk@4.0.0

## 1.0.0

### Major Changes

- 371f667: Remove the legacy daemon/client subsystem.

  **Breaking changes (`computesdk`):**

  - Removed the `Sandbox` client class and its entire `src/client/` subsystem (WebSocket protocol, resources, terminal/run/server/watcher/file/env/sessionToken/magicLink/signal/auth/child namespaces).
  - Removed re-exports: `Sandbox`, `SandboxStatus`, `ProviderSandboxInfo`, `CommandExitError`, `isCommandExitError`, `TerminalInstance`, `FileWatcher`, `SignalService`, `WebSocketConstructor`, `encodeBinaryMessage`, `decodeBinaryMessage`, `MessageType`, `buildSetupPayload`, `encodeSetupPayload`, `SetupPayload`, `SetupOverlayConfig`.
  - Removed the 11 optional advanced namespaces (`terminal?`, `run?`, `server?`, `watcher?`, `file?`, `env?`, `sessionToken?`, `magicLink?`, `signal?`, `auth?`, `child?`) from the `SandboxInterface`.
  - Removed `SandboxOverlayConfig`, `SandboxServerConfig`, `SandboxHealthCheckConfig` types.
  - Removed `overlays` and `servers` fields from `CreateSandboxOptions`.

  These APIs were only wired against the daemon transport, which was removed from the published package earlier. No shipped provider implemented them.

  **Breaking changes (`@computesdk/workbench`):**

  - Removed `workbench connect <url> [token]` (required the deleted `Sandbox` client class).
  - Removed `workbench provider local` and local-daemon auto-attach (required the deleted `Sandbox` client class).
  - Removed `mode gateway|direct` toggle and `provider direct <name>` / `provider gateway <name>` aliases.
  - Dropped the `child`, `server`, and `terminal` REPL bindings — they delegated to daemon-only namespaces.
  - Dropped `ws` runtime dependency.

  **Breaking changes (`@computesdk/cli`):**

  - Removed `pty` mode. `compute connect`, `compute sandbox connect`, `workspace attach`, and `sandbox create --connect` now drop into the REPL (`runCommand`-based) instead of an interactive PTY shell.
  - Removed the `/shell` REPL command that dropped into PTY.

  **Other:**

  - `@computesdk/provider` drops the optional `findOrCreate` / `find` / `extendTimeout` fields from `SandboxMethods` (matching the earlier compute-wrapper cleanup).
  - 14 provider packages get a patch bump for internal destructuring cleanup (removed unused `overlays` / `servers` destructure targets).

### Patch Changes

- Updated dependencies [371f667]
  - computesdk@3.0.0

## 0.1.2

### Patch Changes

- Updated dependencies [a321f01]
  - computesdk@2.6.0

## 0.1.1

### Patch Changes

- Updated dependencies [3e6a91a]
  - computesdk@2.5.4

## 0.1.1

### Patch Changes

- Updated dependencies [9a312d2]
  - computesdk@2.5.4

## 0.1.1

### Patch Changes

- Updated dependencies [b34d97f]
  - computesdk@2.5.4
