/**
 * Floo Provider - Factory-based Implementation
 *
 * Talks to Floo's sandbox API directly (the same wire protocol the
 * `floo-sandbox` Python SDK speaks): one POST per call to
 * `/v1/sandbox/<call>` on https://api.getfloo.com, authenticated with a
 * Bearer Floo API key. The request body is one line of JSON arguments
 * followed by any payload bytes; the answer has the same shape.
 */

import { defineProvider, escapeShellArg } from '@computesdk/provider';
import type { CommandResult, InstanceInfo, CreateInstanceOptions, FileEntry, RunCommandOptions } from 'computesdk';

export interface FlooConfig {
  /** Floo API key - if not provided, will use FLOO_KEY (or FLOO_API_KEY) environment variable */
  apiKey?: string;
  /** Base URL for the Floo API (default: https://api.getfloo.com, or FLOO_API_URL) */
  baseUrl?: string;
  /** Organization id to act in - if not provided, will use FLOO_ORG_ID; Floo picks one for the key otherwise */
  orgId?: string;
  /** Name of the Floo app sandboxes are created under (default: 'computesdk') */
  appName?: string;
  /** Default container image tag (e.g. 'python:3.12-slim') or Dockerfile text for new sandboxes */
  image?: string;
  /** Ports to expose through Floo tunnels at create time, so getUrl can resolve them */
  ports?: number[];
}

const WIRE_VERSION = 1;
const WAIT_SECONDS = 20;
const DEFAULT_IMAGE = 'python:3.12-slim-trixie';

type Fields = Record<string, unknown>;

interface Answer {
  fields: Fields;
  payload: Uint8Array;
}

class FlooClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly orgId?: string;

  constructor(config: FlooConfig) {
    const env = typeof process !== 'undefined' ? process.env : undefined;
    const apiKey = config.apiKey ?? env?.FLOO_KEY ?? env?.FLOO_API_KEY ?? '';
    if (!apiKey) {
      throw new Error(
        'Missing Floo API key. Provide \'apiKey\' in config or set FLOO_KEY environment variable.\n' +
        'Get a key at https://getfloo.com',
      );
    }
    this.apiKey = apiKey;
    this.baseUrl = (config.baseUrl ?? env?.FLOO_API_URL ?? 'https://api.getfloo.com').replace(/\/$/, '');
    this.orgId = config.orgId ?? env?.FLOO_ORG_ID ?? undefined;
  }

  async call(name: string, args: Fields = {}, payload?: Uint8Array): Promise<Answer> {
    const head = new TextEncoder().encode(`${JSON.stringify(args)}\n`);
    const body = new Uint8Array(head.length + (payload?.length ?? 0));
    body.set(head);
    if (payload) body.set(payload, head.length);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/octet-stream',
      'User-Agent': '@computesdk/floo',
      'Floo-Sandbox-Wire': String(WIRE_VERSION),
    };
    if (this.orgId) headers['X-Floo-Org-Id'] = this.orgId;

    const response = await fetch(`${this.baseUrl}/v1/sandbox/${name}`, {
      method: 'POST',
      headers,
      body,
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!response.ok) {
      const detail = new TextDecoder().decode(bytes.slice(0, 300));
      throw new Error(`Floo answered ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    const newline = bytes.indexOf(0x0a);
    const fields = JSON.parse(new TextDecoder().decode(newline === -1 ? bytes : bytes.slice(0, newline))) as Fields;
    const error = fields.error as { raised?: string; message?: string } | undefined;
    if (error) {
      throw new Error(error.message ?? `Floo sandbox call ${name} failed (${error.raised ?? 'Error'})`);
    }
    return { fields, payload: newline === -1 ? new Uint8Array() : bytes.slice(newline + 1) };
  }
}

export interface FlooSandbox {
  id: string;
  client: FlooClient;
  createdAt: Date;
  timeoutMs: number;
}

function dockerfileFor(image: string): string {
  // A full Dockerfile is passed through; anything else is a registry tag.
  return /^\s*FROM\s/m.test(image) ? (image.endsWith('\n') ? image : `${image}\n`) : `FROM ${image}\n`;
}

async function ensureImageBuilt(client: FlooClient, dockerfile: string): Promise<void> {
  // The first build of an image takes minutes; ask until Floo reports it built.
  for (;;) {
    const { fields } = await client.call('image', { dockerfile, seconds: WAIT_SECONDS });
    if (fields.built === true) return;
  }
}

function collectChunks(answer: Answer, stdout: string[], stderr: string[]): number {
  const chunks = (answer.fields.chunks ?? []) as Array<[number, number]>;
  let offset = 0;
  for (const [descriptor, size] of chunks) {
    const text = new TextDecoder().decode(answer.payload.slice(offset, offset + size));
    (descriptor === 1 ? stdout : stderr).push(text);
    offset += size;
  }
  return chunks.length;
}

const _provider = defineProvider<FlooSandbox, FlooConfig>({
  name: 'floo',
  methods: {
    instances: {
      create: async (config: FlooConfig, options?: CreateInstanceOptions) => {
        const client = new FlooClient(config);
        const {
          timeout, envs, templateId, snapshotId,
          name, metadata, namespace, directory: _directory,
          ...providerOptions
        } = options || {};

        const appName = namespace || config.appName || 'computesdk';
        const { fields: app } = await client.call('app', { name: appName, create_if_missing: true });

        const args: Fields = {
          app_id: app.app_id,
          timeout: timeout ? Math.ceil(timeout / 1000) : 300,
        };
        if (envs && Object.keys(envs).length > 0) args.env = envs;
        if (name) args.name = name;
        const ports = (providerOptions as Fields).ports ?? config.ports;
        if (Array.isArray(ports) && ports.length > 0) args.ports = ports;
        for (const key of ['cpu', 'memory'] as const) {
          const value = (providerOptions as Fields)[key];
          if (typeof value === 'number') args[key] = [value, value];
          else if (Array.isArray(value)) args[key] = value;
        }

        const image = snapshotId || templateId || config.image;
        if (image && /^im-[A-Za-z0-9_-]+$/.test(image)) {
          // A filesystem snapshot image id, as Floo's snapshot call returns.
          args.image_id = image;
        } else {
          const dockerfile = dockerfileFor(image || DEFAULT_IMAGE);
          await ensureImageBuilt(client, dockerfile);
          args.dockerfile = dockerfile;
        }

        const { fields } = await client.call('create', args);
        const sandbox: FlooSandbox = {
          id: String(fields.sandbox_id),
          client,
          createdAt: new Date(),
          timeoutMs: timeout ?? 300000,
        };

        if (metadata && Object.keys(metadata).length > 0) {
          const tags = Object.fromEntries(
            Object.entries(metadata).map(([k, v]) => [k, String(v)]),
          );
          await client.call('set_tags', { sandbox_id: sandbox.id, tags }).catch(() => undefined);
        }
        return { instance: sandbox, instanceId: sandbox.id };
      },

      getById: async (config: FlooConfig, sandboxId: string) => {
        try {
          const client = new FlooClient(config);
          await client.call('session', { sandbox_id: sandboxId });
          const sandbox: FlooSandbox = { id: sandboxId, client, createdAt: new Date(), timeoutMs: 300000 };
          return { instance: sandbox, instanceId: sandboxId };
        } catch {
          return null;
        }
      },

      list: async (config: FlooConfig) => {
        const client = new FlooClient(config);
        const { fields } = await client.call('list', { tags: {} });
        const ids = (fields.sandboxes ?? []) as string[];
        return ids.map((id) => ({
          instance: { id, client, createdAt: new Date(), timeoutMs: 300000 } as FlooSandbox,
          instanceId: id,
        }));
      },

      destroy: async (config: FlooConfig, sandboxId: string) => {
        try {
          const client = new FlooClient(config);
          await client.call('terminate', { sandbox_id: sandboxId });
        } catch {
          // already destroyed
        }
      },

      runCommand: async (sandbox: FlooSandbox, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const startTime = Date.now();
        try {
          let fullCommand = command;
          if (options?.background) fullCommand = `nohup sh -c "${escapeShellArg(fullCommand)}" > /dev/null 2>&1 &`;

          const { fields, payload } = await sandbox.client.call('run', {
            sandbox_id: sandbox.id,
            args: ['/bin/sh', '-c', fullCommand],
            workdir: options?.cwd ?? null,
            env: options?.env ?? {},
            timeout: options?.timeout ? Math.ceil(options.timeout / 1000) : null,
          });

          const stdout: string[] = [];
          const stderr: string[] = [];
          let taken = collectChunks({ fields, payload }, stdout, stderr);
          let last = fields;
          while (last.ended !== true) {
            const answer = await sandbox.client.call('output', {
              sandbox_id: sandbox.id,
              process_id: fields.process_id,
              after: taken,
              seconds: WAIT_SECONDS,
            });
            taken += collectChunks(answer, stdout, stderr);
            last = answer.fields;
          }
          const exitCode = typeof last.returncode === 'number' ? last.returncode : 1;
          return {
            stdout: stdout.join(''),
            stderr: stderr.join(''),
            exitCode,
            durationMs: Date.now() - startTime,
          };
        } catch (error) {
          return {
            stdout: '',
            stderr: error instanceof Error ? error.message : String(error),
            exitCode: 127,
            durationMs: Date.now() - startTime,
          };
        }
      },

      getInfo: async (sandbox: FlooSandbox): Promise<InstanceInfo> => {
        let status: InstanceInfo['status'] = 'running';
        try {
          const { fields } = await sandbox.client.call('wait', { sandbox_id: sandbox.id, seconds: 0 });
          if (typeof fields.exit_code === 'number') status = 'stopped';
        } catch {
          status = 'error';
        }
        return {
          id: sandbox.id,
          provider: 'floo',
          status,
          createdAt: sandbox.createdAt,
          timeout: sandbox.timeoutMs,
          metadata: {},
        };
      },

      getUrl: async (sandbox: FlooSandbox, urlOptions: { port: number; protocol?: string }): Promise<string> => {
        const { fields } = await sandbox.client.call('tunnels', { sandbox_id: sandbox.id });
        const tunnels = (fields.tunnels ?? {}) as Record<string, { host: string; port: number }>;
        const tunnel = tunnels[String(urlOptions.port)];
        if (!tunnel) {
          throw new Error(
            `No Floo tunnel for port ${urlOptions.port} on sandbox ${sandbox.id}. ` +
            'Declare the port at create time via the floo({ ports: [...] }) config or create({ ports: [...] }).',
          );
        }
        const protocol = urlOptions.protocol || 'https';
        const port = tunnel.port === 443 && protocol === 'https' ? '' : `:${tunnel.port}`;
        return `${protocol}://${tunnel.host}${port}`;
      },

      filesystem: {
        readFile: async (sandbox: FlooSandbox, path: string): Promise<string> => {
          const { payload } = await sandbox.client.call('read', { sandbox_id: sandbox.id, path });
          return new TextDecoder().decode(payload);
        },

        writeFile: async (sandbox: FlooSandbox, path: string, content: string): Promise<void> => {
          await sandbox.client.call(
            'write',
            { sandbox_id: sandbox.id, path, mode: null },
            new TextEncoder().encode(content),
          );
        },

        mkdir: async (sandbox: FlooSandbox, path: string): Promise<void> => {
          await sandbox.client.call('mkdir', { sandbox_id: sandbox.id, path, parents: true });
        },

        readdir: async (sandbox: FlooSandbox, path: string): Promise<FileEntry[]> => {
          const { fields } = await sandbox.client.call('children', { sandbox_id: sandbox.id, path });
          const children = (fields.children ?? {}) as Record<string, { kind: string; size?: number; is_dir?: boolean }>;
          return Object.entries(children)
            .filter(([, entry]) => entry.kind !== 'gone')
            .map(([name, entry]) => ({
              name,
              type: entry.kind === 'dir' || entry.is_dir ? 'directory' as const : 'file' as const,
              size: entry.size || 0,
              modified: new Date(),
            }));
        },

        exists: async (sandbox: FlooSandbox, path: string): Promise<boolean> => {
          const { fields } = await sandbox.client.call('lookup', { sandbox_id: sandbox.id, path });
          const entry = fields.entry as { kind?: string } | null;
          return entry !== null && entry?.kind !== 'gone';
        },

        remove: async (sandbox: FlooSandbox, path: string): Promise<void> => {
          await sandbox.client.call('remove', { sandbox_id: sandbox.id, path, recursive: true });
        },
      },

      getInstance: (sandbox: FlooSandbox): FlooSandbox => sandbox,
    },
  },
});

export const floo = (config: FlooConfig = {}) => _provider(config);
