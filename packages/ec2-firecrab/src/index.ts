// ec2-firecrab: Firecracker microVMs on self-hosted EC2, as a ComputeSDK
// sandbox provider.
//
// Lifecycle goes to the firecrab REST API on the host (default
// http://127.0.0.1:5523 — unauthenticated loopback by firecrab's design, so
// callers tunnel: SSM port-forward from the platform, `ssh -L` for dev).
// Exec rides the per-VM managed SSH key + guest sshd (firecrab has no exec
// API); computesdk-runtime guest injection is the planned upgrade — see the
// repo README.

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { defineProvider } from '@computesdk/provider';
import type {
  CommandResult,
  CreateInstanceOptions,
  DeclaredCommandLimit,
  DeclaredLifetime,
  InstanceInfo,
  PauseCapabilities,
  RunCommandOptions,
} from '@computesdk/provider';
import { runSshCommand } from './ssh.js';
import { ensureAccesses } from './transport.js';
import type { FirecrabAccess } from './transport.js';

const PROVIDER = 'ec2-firecrab' as const;
const DEFAULT_TEMPLATE = 'alpine';
const DEFAULT_NAME_PREFIX = 'csdk-fc-';
const DEFAULT_CPUS = 1;
const DEFAULT_RAM_MIB = 512;
const DEFAULT_DISK_GB = 4;
const DEFAULT_TIMEOUT_MS = 900_000;
const BOOT_POLL_INTERVAL_MS = 250;
const BOOT_TIMEOUT_MS = 120_000;
/** How long pause/resume wait for the VM to settle in `paused`/`running`. */
const PAUSE_SETTLE_TIMEOUT_MS = 60_000;

/**
 * No runtime cap: these are microVMs on the caller's own EC2 host, and firecrab
 * has no VM TTL, expiry or idle stop. The VM create body is `name, template, cpu,
 * ram, diskGb, microNetworkId, securityGroupId, egressPolicy, storageRoot,
 * shellIds, env`; the only TTL is a pool lease (`leaseTtlSeconds`), not a VM field
 * (https://github.com/SteelCrab/firecrab/blob/main/public-docs/reference/api.md).
 * A VM runs until stopped or its host goes away, so `timeout` is not sent; the
 * platform enforces its own deadline. firecrab's only idle shutdown, Sleepy, is a
 * Windows/macOS microManager setting that "defaults to off" and shuts the
 * management VM down "only when no MicroVM has a live runtime"
 * (https://github.com/SteelCrab/firecrab/blob/main/public-docs/guides/micromanager-settings.md),
 * so it never ends a running VM on an EC2 host.
 */
export const ec2FirecrabLifetime: DeclaredLifetime = { unbounded: true };

/**
 * Self-hosted: one foreground command runs over the caller's own ssh to the
 * guest (ssh.ts `runSshCommand`), with no HTTP or vendor limit. The only deadline
 * is the one the adapter sends: the caller's `timeout`, else `config.timeout`,
 * else 15 min (`DEFAULT_TIMEOUT_MS`, `execViaSsh`), enforced in the guest by
 * `timeout -s KILL`. `defaultMs` is that 15 min default for a config without `timeout`.
 */
export const ec2FirecrabCommandLimit: DeclaredCommandLimit = { unbounded: true, defaultMs: DEFAULT_TIMEOUT_MS };

/**
 * Pause keeps "the same VMM, RAM, disks, and network identity" and resume
 * continues guest execution (firecrab public-docs/reference/api.md).
 */
export const ec2FirecrabPauseCapabilities: PauseCapabilities = { memory: true };

export interface Ec2FirecrabConfig {
  /**
   * firecrab API base URL. Loopback by default — firecrab ships an
   * unauthenticated listener, so the caller owns the transport (SSM
   * port-forward, SSH tunnel, or a private subnet listener).
   * Falls back to EC2_FIRECRAB_API_URL.
   */
  apiUrl?: string;
  /** Installed image alias (M2Image or OCI-imported template).
   *  Falls back to EC2_FIRECRAB_TEMPLATE. */
  template?: string;
  /** firecrab MicroNetwork UUID the microVMs join.
   *  Falls back to EC2_FIRECRAB_MICRO_NETWORK_ID. */
  microNetworkId?: string;
  /**
   * MicroNetwork *name* (resolved to its UUID via the API) — a friendlier
   * alternative to microNetworkId. Falls back to EC2_FIRECRAB_MICRO_NETWORK.
   */
  microNetwork?: string;
  /**
   * SSH target for off-host operation, e.g. 'ubuntu@<host-ip>' or a
   * ProxyJump alias. When set, the adapter lazily spawns an SSH
   * local-forward to the host's loopback API and derives the exec
   * ProxyCommand from the same target — no manual tunnel or jumphost
   * wiring required. Falls back to EC2_FIRECRAB_SSH_TARGET.
   */
  sshTarget?: string;
  /**
   * Multiple SSH targets — a host pool. Each host gets its own API tunnel
   * and derived ProxyCommand (same key material); `create` round-robins
   * across hosts and per-instance ops route via the stamped host. Falls
   * back to EC2_FIRECRAB_SSH_TARGETS (comma-separated).
   */
  sshTargets?: string[];
  /**
   * PEM private key material for sshTarget (vault-friendly: pass the key
   * contents, the adapter writes them to a 0600 temp file). Falls back to
   * EC2_FIRECRAB_SSH_KEY. Ignored when it doesn't look like PEM.
   */
  sshIdentityPem?: string;
  /** Path to an SSH private key for sshTarget (EC2_FIRECRAB_SSH_KEY_PATH). */
  sshIdentityPath?: string;
  /** Per-microVM egress: 'internet' or 'isolated'. */
  egressPolicy?: 'internet' | 'isolated';
  /** Default vCPUs per microVM. */
  cpus?: number;
  /** Default guest memory in MiB (power of two, 128–32768). */
  memoryMib?: number;
  /** Default writable disk in GiB. */
  diskGb?: number;
  /** Prefix for generated microVM names. */
  namePrefix?: string;
  /** Guest ssh user for runCommand (default 'root'). */
  sshUser?: string;
  /**
   * OpenSSH ProxyCommand for callers that aren't on the firecrab host —
   * the guest's bridge IP is only routable from the host, so off-host exec
   * rides a jumphost, e.g. `ssh -W %h:%p ubuntu@<host-public-ip>`.
   * Omit when the adapter runs on the host itself.
   * Falls back to EC2_FIRECRAB_SSH_PROXY_COMMAND.
   */
  sshProxyCommand?: string;
  /**
   * Default command timeout in milliseconds (15 minutes). Not a sandbox
   * lifetime: microVMs run until destroyed (see `ec2FirecrabLifetime`).
   */
  timeout?: number;
  /**
   * How long create waits for a started microVM to reach `running`
   * (default 120s). Per-guest disk materialization dominates this under
   * burst concurrency on small hosts — raise it for large fan-outs.
   */
  bootTimeoutMs?: number;
}

// Verified against a live firecrab host (2026-10-23): states seen are
// created → starting → running → stopping → stopped (+ error). Newer builds
// add pause/resume (running → pausing → paused → resuming → running, per
// public-docs/reference/api.md). No snapshot endpoints.
export interface FirecrabVm {
  id: string;
  name: string;
  state: 'created' | 'starting' | 'running' | 'stopping' | 'stopped' | 'error' | 'pausing' | 'paused' | 'resuming';
  /** Guest address on the MicroNetwork bridge — only routable from the host. */
  ipv4?: string;
  ipv6?: string | null;
  mac?: string;
  hostname?: string;
  template?: string;
  cpu?: number;
  ram?: number;
  diskGb?: number;
  microNetworkId?: string;
  egressPolicy?: string;
  /** Guest sshd host-key fingerprint reported by the API ('SHA256:...'). */
  sshHostFingerprint?: string;
}

export interface Ec2FirecrabInstance {
  vm: FirecrabVm;
  apiUrl: string;
  /** Exec config resolved at create/getById/list time (methods get no config). */
  sshUser: string;
  sshProxyCommand?: string;
  timeoutMs: number;
}

interface MicroNetwork {
  id: string;
  name: string;
}

async function resolveMicroNetworkId(
  config: Ec2FirecrabConfig,
  apiUrl: string,
): Promise<string> {
  // An explicit id is used verbatim; a name is resolved via the API.
  const id =
    config.microNetworkId ?? process.env.EC2_FIRECRAB_MICRO_NETWORK_ID;
  if (id) return id;
  const name =
    config.microNetwork ?? process.env.EC2_FIRECRAB_MICRO_NETWORK;
  if (!name) {
    throw new Error(
      "ec2-firecrab requires a firecrab MicroNetwork ('microNetwork' name or 'microNetworkId' in config, or EC2_FIRECRAB_MICRO_NETWORK / EC2_FIRECRAB_MICRO_NETWORK_ID)",
    );
  }
  const nets = await firecrab<MicroNetwork[]>(apiUrl, 'GET', '/api/micro-networks');
  const match = nets.find((n) => n.name === name || n.id === name);
  if (!match) {
    const names = nets.map((n) => n.name).join(', ') || '(none)';
    throw new Error(
      `ec2-firecrab: no MicroNetwork named '${name}' on ${apiUrl} (have: ${names})`,
    );
  }
  return match.id;
}

function toInstance(vm: FirecrabVm, apiUrl: string, config: Ec2FirecrabConfig, proxyCommand?: string): Ec2FirecrabInstance {
  return {
    vm,
    apiUrl,
    sshUser: config.sshUser || process.env.EC2_FIRECRAB_SSH_USER || 'root',
    sshProxyCommand: proxyCommand,
    timeoutMs: config.timeout ?? DEFAULT_TIMEOUT_MS,
  };
}

async function firecrab<T>(
  apiUrl: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`firecrab ${method} ${path} failed: ${res.status} ${detail}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function vmId(payload: unknown): string {
  // POST /api/vms returns 201 with the VM UUID; tolerate `{id}` or a bare id.
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    for (const key of ['id', 'vmId', 'uuid']) {
      if (typeof obj[key] === 'string') return obj[key];
    }
  }
  throw new Error(`firecrab create returned an unexpected body: ${JSON.stringify(payload)}`);
}

// The API hands out private keys at /ssh-key; that material must never cross
// a plaintext listener off the host. Loopback (incl. our SSH local-forwards)
// and TLS are fine — anything else means the caller is talking to a raw
// remote http listener, which firecrab's design never intends.
function assertKeyTransport(apiUrl: string, path: string): void {
  if (!path.endsWith('/ssh-key')) return;
  try {
    const u = new URL(apiUrl);
    if (
      u.protocol === 'https:' ||
      ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)
    ) {
      return;
    }
  } catch {
    // unparsable — fall through to the throw
  }
  throw new Error(
    `ec2-firecrab: refusing to fetch microVM ssh keys over plaintext ${apiUrl} — use an SSH tunnel (sshTarget) or HTTPS`,
  );
}

async function firecrabText(apiUrl: string, method: string, path: string): Promise<string> {
  assertKeyTransport(apiUrl, path);
  const res = await fetch(`${apiUrl}${path}`, { method });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`firecrab ${method} ${path} failed: ${res.status} ${detail}`);
  }
  return res.text();
}

// instanceId is caller-supplied and lands in the URL path — reject anything
// that isn't a plain id before it can traverse to another endpoint
// (e.g. '../vms/<other>/ssh-key' reading a different VM's private key).
function vmPath(id: string, suffix = ''): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(`ec2-firecrab: invalid microVM id '${id}'`);
  }
  return `/api/vms/${id}${suffix}`;
}

async function getVm(apiUrl: string, id: string): Promise<FirecrabVm> {
  return firecrab<FirecrabVm>(apiUrl, 'GET', vmPath(id));
}

async function waitForState(
  apiUrl: string,
  id: string,
  state: FirecrabVm['state'],
  timeoutMs: number,
): Promise<FirecrabVm> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const vm = await getVm(apiUrl, id);
    if (vm.state === state) return vm;
    if (vm.state === 'error') {
      throw new Error(`microVM ${id} entered the error state`);
    }
    if (Date.now() > deadline) {
      throw new Error(`microVM ${id} did not reach ${state} within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, BOOT_POLL_INTERVAL_MS));
  }
}

function waitForRunning(apiUrl: string, id: string, bootTimeoutMs: number): Promise<FirecrabVm> {
  return waitForState(apiUrl, id, 'running', bootTimeoutMs);
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

async function execViaSsh(
  instance: Ec2FirecrabInstance,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  if (!instance.vm.ipv4) {
    throw new Error(`microVM ${instance.vm.id} has no guest IP yet`);
  }
  const pem = await firecrabText(instance.apiUrl, 'GET', vmPath(instance.vm.id, '/ssh-key'));
  return runSshCommand({
    host: instance.vm.ipv4,
    user: instance.sshUser,
    identityPem: pem,
    proxyCommand: instance.sshProxyCommand,
    vmId: instance.vm.id,
    expectedHostFingerprint: instance.vm.sshHostFingerprint,
    command,
    cwd: options?.cwd,
    env: options?.env,
    timeoutMs: options?.timeout ?? instance.timeoutMs,
    onStdout: options?.onStdout,
    onStderr: options?.onStderr,
  });
}

// Host pool: create() round-robins across resolved hosts; every instance
// carries the apiUrl + proxyCommand of the host it landed on, so exec,
// getById, and destroy route back correctly.
let hostCounter = 0;
const microNetworkCache = new Map<string, Promise<string>>();

function pickAccess(accesses: FirecrabAccess[]): FirecrabAccess {
  return accesses[hostCounter++ % accesses.length];
}

function resolveMicroNetworkIdCached(
  config: Ec2FirecrabConfig,
  apiUrl: string,
): Promise<string> {
  // Keyed on the selector too: two configs sharing an apiUrl can ask for
  // different MicroNetworks.
  const key =
    `${apiUrl}|${config.microNetworkId ?? process.env.EC2_FIRECRAB_MICRO_NETWORK_ID ?? config.microNetwork ?? process.env.EC2_FIRECRAB_MICRO_NETWORK ?? ''}`;
  let p = microNetworkCache.get(key);
  if (!p) {
    p = resolveMicroNetworkId(config, apiUrl);
    microNetworkCache.set(key, p);
  }
  return p;
}

const _ec2Firecrab = defineProvider<Ec2FirecrabInstance, Ec2FirecrabConfig, never, never>({
  name: PROVIDER,
  methods: {
    instances: {
      lifetime: ec2FirecrabLifetime,
      commandLimit: ec2FirecrabCommandLimit,
      create: async (config, options?: CreateInstanceOptions) => {
        options?.signal?.throwIfAborted();
        const access = pickAccess(await ensureAccesses(config));
        const apiUrl = access.apiUrl;
        const microNetworkId = await resolveMicroNetworkIdCached(config, apiUrl);
        const name = options?.name ?? `${config.namePrefix ?? DEFAULT_NAME_PREFIX}${randomUUID()}`;
        const created = await firecrab<unknown>(apiUrl, 'POST', '/api/vms', {
          name,
          template: options?.image ?? config.template ?? process.env.EC2_FIRECRAB_TEMPLATE ?? DEFAULT_TEMPLATE,
          cpu: config.cpus ?? DEFAULT_CPUS,
          ram: config.memoryMib ?? DEFAULT_RAM_MIB,
          diskGb: config.diskGb ?? DEFAULT_DISK_GB,
          microNetworkId,
          ...(config.egressPolicy ? { egressPolicy: config.egressPolicy } : {}),
        });
        const id = vmId(created);
        let vm: FirecrabVm;
        try {
          await firecrab(apiUrl, 'POST', vmPath(id, '/start'));
          vm = await waitForRunning(
            apiUrl,
            id,
            // A non-finite or non-positive deadline would never fire,
            // stranding the allocated VM — fall back to the default.
            Number.isFinite(config.bootTimeoutMs) && config.bootTimeoutMs! > 0
              ? config.bootTimeoutMs!
              : BOOT_TIMEOUT_MS,
          );
        } catch (err) {
          // A failed start/timeout would otherwise orphan the allocated VM
          // on the host — the caller never learns its id. Best-effort
          // stop+delete, then rethrow.
          await firecrab(apiUrl, 'POST', vmPath(id, '/stop')).catch(() => {});
          await firecrab(apiUrl, 'DELETE', vmPath(id)).catch(() => {});
          throw err;
        }
        // TODO: block until the in-guest computesdk-runtime enrolls (the
        // piece that upgrades exec/fs to the standard HTTP v1 surface),
        // then record its runtime URL on the instance.
        return { instance: toInstance(vm, apiUrl, config, access.proxyCommand), instanceId: id };
      },

      getById: async (config, instanceId: string) => {
        const accesses = await ensureAccesses(config);
        for (const access of accesses) {
          try {
            const vm = await getVm(access.apiUrl, instanceId);
            return { instance: toInstance(vm, access.apiUrl, config, access.proxyCommand), instanceId };
          } catch {
            // not on this host — try the next
          }
        }
        return null;
      },

      list: async (config) => {
        const accesses = await ensureAccesses(config);
        const perHost = await Promise.all(
          accesses.map((access) =>
            firecrab<FirecrabVm[]>(access.apiUrl, 'GET', '/api/vms').then((vms) =>
              (vms ?? [])
                .filter((vm) => vm.name?.startsWith(config.namePrefix ?? DEFAULT_NAME_PREFIX))
                .map((vm) => ({ instance: toInstance(vm, access.apiUrl, config, access.proxyCommand), instanceId: vm.id })),
            ),
          ),
        );
        return perHost.flat();
      },

      destroy: async (config, instanceId: string) => {
        const accesses = await ensureAccesses(config);
        // Find the host that owns this VM; DELETE on a running VM returns
        // 409 invalid_state — stop is mandatory, and it's a ~30s graceful
        // ACPI shutdown (no force flag in current builds).
        for (const access of accesses) {
          try {
            await getVm(access.apiUrl, instanceId);
          } catch {
            continue;
          }
          await firecrab(access.apiUrl, 'POST', vmPath(instanceId, '/stop')).catch(() => {});
          await firecrab(access.apiUrl, 'DELETE', vmPath(instanceId));
          return;
        }
        throw new Error(`ec2-firecrab: no configured host knows microVM ${instanceId}`);
      },

      runCommand: async (
        instance: Ec2FirecrabInstance,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        // Interim exec path: per-VM managed SSH key + guest sshd. The guest
        // bridge IP is only routable from the host, so off-host callers set
        // config.sshProxyCommand (host-as-jumphost). Upgrades to
        // computesdk-runtime HTTP exec once guest injection lands.
        if (options?.background) {
          // Detach fully so the ssh session closes right away.
          const detached = `nohup sh -c ${shellQuote(command)} >/dev/null 2>&1 </dev/null &`;
          return execViaSsh(instance, detached, { ...options, background: false });
        }
        return execViaSsh(instance, command, options);
      },

      streamCommand: async (
        instance: Ec2FirecrabInstance,
        command: string,
        options: RunCommandOptions,
      ): Promise<CommandResult> => {
        // SSH streams natively, so the facade takes this path instead of the
        // daemon-bootstrap fallback when callers pass onStdout/onStderr.
        if (options?.background) {
          throw new Error('ec2-firecrab streamCommand does not support background mode yet');
        }
        return execViaSsh(instance, command, options);
      },

      getInfo: async (instance: Ec2FirecrabInstance): Promise<InstanceInfo> => ({
        id: instance.vm.id,
        provider: PROVIDER,
        createdAt: new Date(),
        // No VM lifetime (ec2FirecrabLifetime is unbounded).
        timeout: 0,
        status:
          instance.vm.state === 'error'
            ? 'error'
            : instance.vm.state === 'running'
              ? 'running'
              : 'stopped',
        metadata: { name: instance.vm.name, state: instance.vm.state, isolation: 'microvm' },
      }),

      getUrl: async (_instance: Ec2FirecrabInstance, _options: { port: number; protocol?: string }) => {
        // TODO: preview URLs once guest port publishing lands (firecrab
        // port-forwards vs the house-net URL template used on whole boxes).
        throw new Error('ec2-firecrab preview URLs are not implemented yet');
      },

      // firecrab pause keeps the VMM, RAM, disks and network identity; the call
      // can return while still `pausing`/`resuming`, so both wait to settle.
      pause: async (instance: Ec2FirecrabInstance) => {
        await firecrab(instance.apiUrl, 'POST', vmPath(instance.vm.id, '/pause'));
        instance.vm = await waitForState(instance.apiUrl, instance.vm.id, 'paused', PAUSE_SETTLE_TIMEOUT_MS);
      },

      resume: async (instance: Ec2FirecrabInstance) => {
        await firecrab(instance.apiUrl, 'POST', vmPath(instance.vm.id, '/resume'));
        instance.vm = await waitForState(instance.apiUrl, instance.vm.id, 'running', PAUSE_SETTLE_TIMEOUT_MS);
      },

      pauseCapabilities: ec2FirecrabPauseCapabilities,
    },
  },
});

/** Create the ec2-firecrab sandbox provider. */
export function ec2Firecrab(config: Ec2FirecrabConfig = {}): ReturnType<typeof _ec2Firecrab> {
  return _ec2Firecrab(config);
}

export default ec2Firecrab;

// Re-exported for callers that time their own lifecycle (benchmarks).
export const __internal = { performanceNow: () => performance.now() };
