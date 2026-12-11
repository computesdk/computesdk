/**
 * `@computesdk/givemeanode` - the givemeanode provider for ComputeSDK.
 *
 * Very fast microVM sandboxes. `./client` carries the signed credential
 * that keeps the authentication cost off the path.
 *
 * There is no npm SDK to wrap - the API is a small JSON HTTP surface and
 * this package talks to it with `fetch`, which is also one fewer layer
 * between a caller and the measurement.
 *
 * THIS FILE IS ONLY THE MAPPING. Every behaviour lives in `./operations`
 * and `./client`, both dependency-free and both tested on their own; what
 * is here is the translation between ComputeSDK's interface and them.
 *
 * @see https://givemeanode.com/docs
 */

import { defineProvider, InstanceSizeError } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
  InstanceInfo,
  InstanceSizeClass,
  InstanceSizeResources,
} from '@computesdk/provider'

import { GmnClient, type GmnClientOptions } from './client.js'
import * as ops from './operations.js'
import type { SandboxHandle, SnapshotShape } from './operations.js'

export {
  GmnClient,
  GmnError,
  DEFAULT_BASE_URL,
  FAST_TOKEN_HEADER,
  FAST_TOKEN_EXPIRES_HEADER,
  resetFastTokenCache,
  type FastTokenMode,
} from './client.js'

export {
  exposePort,
  unexposePort,
  plainSandboxId,
  sameSandbox,
  isImageReference,
  prepareImage,
  resetPreparedImageCache,
  CREATE_IMAGE_EXPIRY,
  PREPARE_IMAGE_TIMEOUT_MS,
} from './operations.js'

export interface GivemeanodeConfig extends GmnClientOptions {
  /**
   * Guest memory in GiB. Defaults to 2. The
   * shared ComputeSDK resource options are in MB or MiB, so `memoryMiB`,
   * `memMiB` and `memory` on `create` are read too and rounded up to whole
   * GiB.
   */
  ramGib?: number
  /**
   * `open` or `none`. Decided when the guest image is prepared rather
   * than per command. Omitted means the account default.
   */
  egress?: 'open' | 'none'
  /**
   * How many times to retry an exec whose host RPC did not complete.
   * Default 1: the connection to a sandbox is re-established on demand,
   * so a redial is the documented answer to that one error. Set 0 for a
   * workload where a command running twice would be worse than failing,
   * since a dropped connection cannot say whether the sandbox received
   * the request.
   */
  execRetries?: number
}

export type GivemeanodeSandbox = SandboxHandle
export type GivemeanodeSnapshot = SnapshotShape

/**
 * A prepared container image, ready to start sandboxes from.
 *
 * `id` is what to pass back as `templateId` on a create. It is the same
 * kind of id a snapshot has, because for givemeanode a prepared image and
 * a snapshot are the same thing: something a sandbox can start from
 * immediately.
 */
export interface GivemeanodeTemplate {
  id: string
  provider: string
  createdAt: Date
  metadata?: Record<string, unknown>
}

/**
 * `create` takes a container image reference and prepares it.
 *
 * ComputeSDK's `CreateTemplateOptions` is `{ name, description?,
 * metadata? }`, which is about naming a template rather than saying what
 * goes in it, so the reference is read from `image` (or `fromImage`).
 * `name` is accepted and ignored: givemeanode names a prepared image by
 * its own id, and inventing an alias that only this client knows about
 * would be a mapping with nothing on the other side of it.
 */
export interface GivemeanodeCreateTemplateOptions {
  name?: string
  description?: string
  metadata?: Record<string, string>
  /** The container image, digest-pinned. */
  image?: string
  /** Alias for `image`. */
  fromImage?: string
  /** Guest memory for every sandbox started from this template. */
  ramGib?: number
  /** Network posture for every sandbox started from this template. */
  egress?: 'open' | 'none'
  /** `"24h"`, `"7d"`, `"never"`. Omitted keeps it until deleted. */
  expiresAfter?: string
}

/** The shared `egress` option is now a union (router options | legacy forms);
 *  givemeanode only honors its own 'open' | 'none' strings. */
function asGmnEgress(value: unknown): 'open' | 'none' | undefined {
  return value === 'open' || value === 'none' ? value : undefined
}

type ConfigWithClient = GivemeanodeConfig & { __client?: GmnClient }

/**
 * Standard sizes on givemeanode's listed instance types (docs: "Sizes").
 * vCPU picks the class and each class takes the smallest type in it (extra RAM
 * is recorded), so xs and sm share sandbox-sm. The door has no per-sandbox CPU
 * field, so classes with no type of their own (md: no 2 vCPU type; 3xl:
 * nothing past 16 vCPU / 64 GiB) are refused.
 */
export const GIVEMEANODE_SIZE_TYPES: Readonly<Partial<Record<InstanceSizeClass, { size: string; resolved: InstanceSizeResources }>>> = Object.freeze({
  xs: { size: 'sandbox-sm', resolved: { vcpus: 1, memoryMiB: 2048 } },
  sm: { size: 'sandbox-sm', resolved: { vcpus: 1, memoryMiB: 2048 } },
  lg: { size: 'sandbox-md', resolved: { vcpus: 4, memoryMiB: 8192 } },
  xl: { size: 'sandbox-lg', resolved: { vcpus: 8, memoryMiB: 32768 } },
  '2xl': { size: 'sandbox-xl', resolved: { vcpus: 16, memoryMiB: 65536 } },
})

const UNSIZED_REASONS: Readonly<Partial<Record<InstanceSizeClass, string>>> = {
  md: 'givemeanode has no 2 vCPU type; sandbox-sm is 1 vCPU / 2 GiB and sandbox-md (4 vCPU / 8 GiB) is the lg size.',
  '3xl': 'givemeanode tops out at sandbox-xl (16 vCPU / 64 GiB, the 64 GiB platform RAM cap); there is no 32 vCPU type.',
}

function getClient(config: ConfigWithClient): GmnClient {
  if (!config.__client) config.__client = new GmnClient(config)
  return config.__client
}

type FsRunCommand = (
  sandbox: GivemeanodeSandbox,
  command: string,
  options?: RunCommandOptions,
) => Promise<CommandResult>

const provider = defineProvider<
  GivemeanodeSandbox,
  ConfigWithClient,
  GivemeanodeTemplate,
  GivemeanodeSnapshot
>({
  name: 'givemeanode',
  regions: {
    support: config => ({
      placement: 'per-account',
      regions: (config.baseUrl ?? process.env.GMN_API_HOST)?.replace(/\/+$/, '') === 'https://api.use1.givemeanode.com'
        ? { 'us-east': ['use1'] }
        : {},
    }),
    catalog: () => ({ placement: 'per-account', regions: { 'us-east': ['use1'] } }),
  },
  sizes: (_config, profile, options) => {
    const native = options as (CreateInstanceOptions & { ramGib?: unknown; ram_gib?: unknown }) | undefined
    if (native?.ramGib !== undefined || native?.ram_gib !== undefined) {
      throw new InstanceSizeError('conflict', 'cannot combine sizeClass with native givemeanode ramGib/ram_gib')
    }
    // A fork inherits the size its snapshot was baked with; the door takes no size on a fork.
    const templateId = typeof options?.templateId === 'string' ? options.templateId : undefined
    if (options?.snapshotId !== undefined || templateId?.startsWith('env-')) {
      return {
        status: 'unsupported',
        reason: 'A givemeanode snapshot fixes its size at the bake and every fork inherits it; drop snapshotId (or the env- templateId) to boot a standard size.',
      }
    }
    const type = GIVEMEANODE_SIZE_TYPES[profile.sizeClass]
    if (!type) {
      return { status: 'unsupported', reason: UNSIZED_REASONS[profile.sizeClass] ?? `givemeanode has no type for ${profile.sizeClass}.` }
    }
    const exact = type.resolved.vcpus === profile.vcpus && type.resolved.memoryMiB === profile.memoryMiB
    return { status: 'supported', nativeOptions: { size: type.size }, ...(exact ? {} : { resolved: type.resolved }) }
  },
  methods: {
    instances: {
      create: async (config: ConfigWithClient, options?: CreateInstanceOptions) => {
        const sandbox = await ops.createSandbox(
          getClient(config),
          config.ramGib,
          config.egress,
          options && { ...options, egress: asGmnEgress(options.egress) },
          config.execRetries,
        )
        return { instance: sandbox, instanceId: sandbox.id }
      },

      getById: async (config: ConfigWithClient, sandboxId: string) => {
        const sandbox = await ops.getSandbox(getClient(config), sandboxId, config.execRetries)
        return sandbox ? { instance: sandbox, instanceId: sandboxId } : null
      },

      list: async (config: ConfigWithClient) => {
        const all = await ops.listSandboxes(getClient(config), config.execRetries)
        return all.map(sandbox => ({ instance: sandbox, instanceId: sandbox.id }))
      },

      destroy: async (config: ConfigWithClient, sandboxId: string) => {
        await ops.destroySandbox(getClient(config), sandboxId)
      },

      runCommand: (sandbox: GivemeanodeSandbox, command: string, options?: RunCommandOptions) =>
        ops.runCommand(sandbox, command, options) as Promise<CommandResult>,

      getInfo: (sandbox: GivemeanodeSandbox) => ops.sandboxInfo(sandbox) as Promise<InstanceInfo>,

      // A public HTTPS URL for a port inside the sandbox. The request
      // never arrives as a packet on the guest's interface: the host
      // connects INTO the guest over vsock and the guest's agent dials
      // its own loopback, which is why this works even for a sandbox
      // prepared with `egress: 'none'`.
      getUrl: (sandbox: GivemeanodeSandbox, options: { port: number; protocol?: string }) =>
        ops.exposePort(sandbox, options),

      getInstance: (sandbox: GivemeanodeSandbox) => sandbox,

      filesystem: {
        readFile: (sandbox: GivemeanodeSandbox, path: string, run: FsRunCommand) =>
          ops.filesystem.readFile(sandbox, path, run),
        writeFile: (sandbox: GivemeanodeSandbox, path: string, content: string, run: FsRunCommand) =>
          ops.filesystem.writeFile(sandbox, path, content, run),
        mkdir: (sandbox: GivemeanodeSandbox, path: string, run: FsRunCommand) =>
          ops.filesystem.mkdir(sandbox, path, run),
        readdir: (sandbox: GivemeanodeSandbox, path: string, run: FsRunCommand) =>
          ops.filesystem.readdir(sandbox, path, run) as Promise<FileEntry[]>,
        exists: (sandbox: GivemeanodeSandbox, path: string, run: FsRunCommand) =>
          ops.filesystem.exists(sandbox, path, run),
        remove: (sandbox: GivemeanodeSandbox, path: string, run: FsRunCommand) =>
          ops.filesystem.remove(sandbox, path, run),
      },
    },

    // A TEMPLATE is a container image prepared once so that starting
    // sandboxes from it is fast (docs: "Container images"). Preparing is
    // the slow part and it happens here, deliberately, so a caller who
    // knows the image up front never pays it inside a create.
    template: {
      create: async (
        config: ConfigWithClient,
        options: GivemeanodeCreateTemplateOptions,
      ): Promise<GivemeanodeTemplate> => {
        const reference = options?.image ?? options?.fromImage
        if (!reference) {
          throw new Error(
            'givemeanode builds a template from a container image: pass ' +
              "image: '<registry>/<repo>@sha256:<64 hex>'. To snapshot a RUNNING sandbox instead, use " +
              'compute.snapshot.create(sandboxId).',
          )
        }
        const id = await ops.prepareImage(
          getClient(config),
          reference,
          options.ramGib ?? config.ramGib,
          options.egress ?? config.egress,
          // No expiry: a caller who asked for a template asked to keep it.
          options.expiresAfter,
        )
        return {
          id,
          provider: 'givemeanode',
          createdAt: new Date(),
          metadata: { fromImage: reference, ...(options.metadata ?? {}) },
        }
      },

      // Templates and snapshots are one kind of thing here, so these are
      // the same two calls. A template made from a container image carries
      // no marker distinguishing it, which is honest rather than lossy:
      // what a caller can do with either is identical.
      list: (config: ConfigWithClient, options?: { limit?: number }) =>
        ops.listSnapshots(getClient(config), options),
      delete: (config: ConfigWithClient, templateId: string) =>
        ops.deleteSnapshot(getClient(config), templateId),
    },

    // `snapshot_sandbox` captures a running sandbox without stopping it,
    // and a fork resumes that exact state: the whole disk (`/tmp` is on
    // it), memory, and running processes. There is no pause call to map:
    // an idle sandbox parks itself and wakes on the next command.
    snapshot: {
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },
      create: (config: ConfigWithClient, sandboxId: string) => ops.createSnapshot(getClient(config), sandboxId),
      list: (config: ConfigWithClient, options?: { sandboxId?: string; limit?: number }) =>
        ops.listSnapshots(getClient(config), options),
      delete: (config: ConfigWithClient, snapshotId: string) => ops.deleteSnapshot(getClient(config), snapshotId),
    },
  },
})


/**
 * The provider, opening its connection as it is constructed.
 *
 * `GmnClient.warm` does what `warm` in the config names - by default it
 * opens the HTTP/2 session and sends nothing on it, so the handshake is
 * paid while the caller is still setting up and the credential first
 * leaves the process with the first operation; `warm: 'prime'` also pays
 * the fast-token prime up front, whatever `fastToken` says short of `off`; `warm: 'off'` does nothing here. It is
 * fire-and-forget: a burst that starts a moment later finds the work done,
 * and one that starts before it lands simply waits on the same work. The
 * open session does not keep the process alive between requests. A config
 * the client refuses (no token, an insecure base URL) is reported by the
 * first operation exactly as before, not here.
 */
export const givemeanode = (config: ConfigWithClient) => {
  const built = provider(config)
  try {
    void getClient(config).warm()
  } catch {
    // The first operation surfaces the same error with its own context.
  }
  return built
}

export default givemeanode
