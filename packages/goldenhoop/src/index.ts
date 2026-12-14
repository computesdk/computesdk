import { posix } from 'node:path';
import { defineProvider } from '@computesdk/provider';
import type { InstanceInfo, RunCommandOptions } from 'computesdk';
import {
  collected,
  decodeBase64,
  GoldenHoopClient,
  GoldenHoopHttpError,
  MAX_FILE_BYTES,
  milliseconds,
  sandboxPath,
  wholeSeconds,
} from './client';

export interface GoldenHoopConfig {
  /** GoldenHoop API base URL, without /v1. Defaults to GOLDENHOOP_ENDPOINT. */
  baseUrl?: string;
  /** Bearer credential. Defaults to GOLDENHOOP_API_TOKEN. */
  apiToken?: string;
  /** Runtime profile on the selected server. Defaults to GOLDENHOOP_PROFILE. */
  profile?: string;
  /** Workload image admitted by that profile. Defaults to GOLDENHOOP_IMAGE. */
  image?: string;
  requestTimeoutMs?: number;
  waitTimeoutMs?: number;
}

interface Connection {
  client: GoldenHoopClient;
  profile: string;
  image: string;
}

interface GoldenHoopSandbox {
  id: string;
  client: GoldenHoopClient;
}

interface DirectoryEntry {
  path: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
}

function workspacePath(path: string): string {
  const local = path === '/workspace' || path === '/workspace/' ? '.' : path.replace(/^\/workspace\//, '');
  if (!local || local.startsWith('/') || local.includes('\0') || local.split('/').includes('..')) {
    throw new Error('GoldenHoop filesystem paths must stay in /workspace');
  }
  return posix.normalize(local);
}

function filePath(sandbox: GoldenHoopSandbox, path?: string): string {
  const route = `${sandboxPath(sandbox.id)}/files`;
  return path === undefined ? route : `${route}?${new URLSearchParams({ path })}`;
}

function readDirectory(sandbox: GoldenHoopSandbox, path: string): Promise<DirectoryEntry[]> {
  const query = new URLSearchParams({ path });
  return sandbox.client.json('GET', `${sandboxPath(sandbox.id)}/directories?${query}`);
}

function execute(sandbox: GoldenHoopSandbox, command: string, options?: RunCommandOptions) {
  const cwd = options?.cwd === undefined ? undefined : posix.join('/workspace', workspacePath(options.cwd));
  // Pass the SDK shell command as one literal argv entry. The server invokes the shell in the sandbox.
  return sandbox.client.run(sandbox.id, ['/bin/sh', '-c', command], { ...options, cwd });
}

const provider = defineProvider<GoldenHoopSandbox, Connection>({
  name: 'goldenhoop',
  methods: {
    instances: {
      create: async ({ client, profile, image }, options) => {
        if (options?.egress) throw new Error('egress: GoldenHoop uses the selected server profile network policy');
        if (options?.snapshotId || options?.templateId || options?.volumes?.length || options?.envs) {
          throw new Error('GoldenHoop create accepts a workload image and does not support snapshot IDs, template IDs, volume mounts, or sandbox envs');
        }
        if (options?.metadata && Object.values(options.metadata).some((value) => typeof value !== 'string')) {
          throw new Error('GoldenHoop sandbox metadata values must be strings');
        }
        const ttl = options?.timeout === undefined
          ? undefined
          : wholeSeconds(options.timeout, 'sandbox timeout');
        const sandbox = await client.create({
          profile,
          image: options?.image ?? image,
          ttl_seconds: ttl,
          metadata: options?.metadata,
        }, options?.signal);
        return { instance: { id: sandbox.id, client }, instanceId: sandbox.id };
      },

      getById: async ({ client }, id) => {
        try {
          const sandbox = await client.inspect(id);
          return collected(sandbox) ? null : { instance: { id: sandbox.id, client }, instanceId: sandbox.id };
        } catch (error) {
          if (error instanceof GoldenHoopHttpError && error.status === 404) return null;
          throw error;
        }
      },

      list: async ({ client }) => (await client.list()).map(({ id }) => ({
        instance: { id, client },
        instanceId: id,
      })),

      destroy: ({ client }, id) => client.destroy(id),
      runCommand: execute,
      streamCommand: execute,

      getInfo: async (instance): Promise<InstanceInfo> => {
        const sandbox = await instance.client.inspect(instance.id);
        const createdAt = new Date(sandbox.created_at);
        const status = sandbox.state === 'running'
          ? 'running'
          : sandbox.state === 'failed' || sandbox.state === 'unknown' ? 'error' : 'stopped';
        return {
          id: sandbox.id,
          provider: 'goldenhoop',
          status,
          createdAt,
          timeout: Date.parse(sandbox.expires_at) - createdAt.getTime(),
          metadata: { profile: sandbox.profile, image: sandbox.image, state: sandbox.state, cleanup: sandbox.cleanup },
        };
      },

      getUrl: async () => {
        throw new Error('GoldenHoop does not support published port URLs');
      },

      filesystem: {
        readFile: async (sandbox, path) => {
          const query = new URLSearchParams({ path: workspacePath(path), max_bytes: String(MAX_FILE_BYTES) });
          const result = await sandbox.client.json<{ data_base64: string }>(
            'GET', `${filePath(sandbox)}?${query}`,
          );
          return decodeBase64(result.data_base64, MAX_FILE_BYTES).toString('utf8');
        },

        writeFile: async (sandbox, path, content) => {
          const data = Buffer.from(content, 'utf8');
          if (data.length > MAX_FILE_BYTES) throw new Error('GoldenHoop file exceeds 16 MiB');
          await sandbox.client.send('PUT', filePath(sandbox), {
            path: workspacePath(path),
            data_base64: data.toString('base64'),
          });
        },

        mkdir: async (sandbox, path) => {
          const result = await sandbox.client.run(sandbox.id, ['mkdir', '-p', '--', workspacePath(path)]);
          if (result.exitCode !== 0) throw new Error(`GoldenHoop mkdir exited with code ${result.exitCode}`);
        },

        readdir: async (sandbox, path) => {
          const entries = await readDirectory(sandbox, workspacePath(path));
          return entries.flatMap(({ path: entry, kind, size }) => {
            if (kind !== 'file' && kind !== 'directory') return [];
            return [{ name: posix.basename(entry), type: kind, size }];
          });
        },

        exists: async (sandbox, path) => {
          const local = workspacePath(path);
          try {
            const entries = await readDirectory(sandbox, posix.dirname(local));
            return local === '.' || entries.some((entry) => posix.basename(entry.path) === posix.basename(local));
          } catch (error) {
            if (error instanceof GoldenHoopHttpError && error.status === 404) return false;
            throw error;
          }
        },

        remove: (sandbox, path) => sandbox.client.send('DELETE', filePath(sandbox, workspacePath(path))),
      },
    },
  },
});

/** Connect ComputeSDK directly to a GoldenHoop server. */
export function goldenhoop(config: GoldenHoopConfig = {}): ReturnType<typeof provider> {
  const endpoint = config.baseUrl ?? process.env.GOLDENHOOP_ENDPOINT;
  const token = config.apiToken ?? process.env.GOLDENHOOP_API_TOKEN;
  const profile = config.profile ?? process.env.GOLDENHOOP_PROFILE;
  const image = config.image ?? process.env.GOLDENHOOP_IMAGE;
  if (!endpoint || !token || !profile || !image) {
    throw new Error('GoldenHoop requires GOLDENHOOP_ENDPOINT, GOLDENHOOP_API_TOKEN, GOLDENHOOP_PROFILE, and GOLDENHOOP_IMAGE or their config equivalents');
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('GoldenHoop requires a valid API base URL');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && (url.protocol !== 'http:' || !loopback)) {
    throw new Error('GoldenHoop requires HTTPS for remote endpoints');
  }
  if (url.username || url.password || url.search || url.hash || /\/v1\/?$/.test(url.pathname)) {
    throw new Error('GoldenHoop expects an API base URL without credentials, query, fragment, or /v1');
  }
  const client = new GoldenHoopClient(
    url.toString().replace(/\/+$/, ''),
    token,
    milliseconds(config.requestTimeoutMs ?? 15_000, 'requestTimeoutMs'),
    milliseconds(config.waitTimeoutMs ?? 60_000, 'waitTimeoutMs'),
  );
  return provider({ client, profile, image });
}

export default goldenhoop;
export { GoldenHoopMutationUnknownError } from './client';
