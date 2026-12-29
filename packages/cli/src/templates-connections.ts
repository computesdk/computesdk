/**
 * `compute templates` / `compute instances templates` — manage reusable
 * sandbox templates (`/api/v1/sandbox-templates`) and trigger OCI cache builds.
 * `compute connections` / `compute instances connections` — list configured
 * org model gateway connections and connected GitHub repositories
 * (`/api/v1/sandboxes/connections`).
 */

import * as fs from 'node:fs';
import { Command } from 'commander';
import pc from 'picocolors';
import type {
  SandboxConnectionCatalog,
  SandboxConnectionEntry,
  SandboxConnectionInput,
  SandboxTemplate,
} from '@computesdk/platform';
import { client, fail, output, safeTerm, usageErrorOutput, type CommonOpts } from './actions.js';
import { formatDuration, parseDuration, parseTimeoutMs } from './lifetime.js';
import {
  printActiveConnections,
  type ResolvedSandboxTarget,
  type SandboxActiveConnectionsResponse,
} from './sandbox-ops.js';

/** Parse `--connection <id[:model]>` into a connection entry. */
export function parseConnectionFlag(raw: string): SandboxConnectionEntry {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--connection cannot be empty (e.g. openrouter or anthropic:claude-sonnet-4-6).');
  const colon = trimmed.indexOf(':');
  if (colon === -1) return { id: trimmed };
  const id = trimmed.slice(0, colon).trim();
  const model = trimmed.slice(colon + 1).trim();
  if (!id || !model) {
    throw new Error(`--connection "${raw}" must be "<id>" or "<id>:<model>" (e.g. anthropic:claude-sonnet-4-6).`);
  }
  return { id, model };
}

/** Support inline setup scripts or `@path/to/script.sh` file references. */
export function resolveScriptInput(raw: string): string {
  if (!raw.startsWith('@')) return raw;
  const filePath = raw.slice(1);
  if (!filePath) throw new Error('--setup-script "@" must name a file path.');
  return fs.readFileSync(filePath, 'utf-8');
}

function parseEnvEntries(entries: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf('=');
    if (eq <= 0) throw new Error(`--env "${entry}" must be KEY=VALUE.`);
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

function parsePortList(entries: string[]): number[] {
  return entries.map((raw) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(`--port "${raw}" must be an integer between 1 and 65535.`);
    }
    return n;
  });
}

function parseNonNegativeInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} "${raw}" must be a non-negative integer.`);
  return n;
}

function formatConnection(c: SandboxConnectionInput): string {
  if (typeof c === 'string') return c;
  return c.model ? `${c.id}:${c.model}` : c.id;
}

function addAuthFlags(c: Command): Command {
  return c
    .option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
    .option('--base-url <url>', 'platform base URL')
    .option('--org <slug>', 'organization slug for this command (or $COMPUTE_ORG)')
    .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
    .option('--json', 'print the raw response');
}

function printTemplateRow(t: SandboxTemplate): void {
  const kind = t.builtIn ? pc.dim('starter') : pc.cyan('org');
  const size = safeTerm(t.size ?? 'medium');
  const mods = t.modules.length > 0 ? t.modules.join(',') : '—';
  const cache = t.cacheStatus !== 'none' ? `  cache:${safeTerm(t.cacheStatus)}` : '';
  const pool = t.warmPoolTarget > 0 ? `  pool:${t.warmPoolBanked}/${t.warmPoolTarget}` : '';
  console.log(`${pc.cyan(safeTerm(t.slug))}  ${kind}  ${size}  modules:${safeTerm(mods)}${cache}${pool}`);
  if (t.description) console.log(`  ${pc.dim(safeTerm(t.description))}`);
}

function printTemplateList(data: { starters: SandboxTemplate[]; templates: SandboxTemplate[] }): void {
  if (data.templates.length > 0) {
    console.log(pc.bold('Organization templates'));
    for (const t of data.templates) printTemplateRow(t);
    if (data.starters.length > 0) console.log('');
  }
  if (data.starters.length > 0) {
    console.log(pc.bold('Platform starters'));
    for (const t of data.starters) printTemplateRow(t);
  }
  if (data.templates.length === 0 && data.starters.length === 0) {
    console.log('No templates found.');
  }
}

function printTemplateDetail(t: SandboxTemplate): void {
  printTemplateRow(t);
  console.log(`  id: ${safeTerm(t.id)}   name: ${safeTerm(t.name)}`);
  if (t.baseImage) console.log(`  image: ${safeTerm(t.baseImage)}`);
  if (t.timeoutMs !== null) console.log(`  timeoutMs: ${t.timeoutMs}`);
  if (t.connections.length > 0) {
    console.log(`  connections: ${t.connections.map((c) => safeTerm(formatConnection(c))).join(', ')}`);
  }
  if (t.ports.length > 0) console.log(`  ports: ${t.ports.join(', ')}`);
  if (t.secretNames.length > 0) console.log(`  secrets: ${t.secretNames.map(safeTerm).join(', ')}`);
  const envKeys = Object.keys(t.env);
  if (envKeys.length > 0) console.log(`  env: ${envKeys.map(safeTerm).join(', ')}`);
  if (t.cacheError) console.log(`  cacheError: ${pc.red(safeTerm(t.cacheError))}`);
}

function printConnectionsCatalog(catalog: SandboxConnectionCatalog): void {
  console.log(pc.bold('Model gateways (org)'));
  if (catalog.gateways.length === 0) {
    console.log('  none');
  } else {
    for (const g of catalog.gateways) {
      const status = g.connected ? pc.green('connected') : pc.dim('not connected');
      const models = g.defaultModels.length > 0 ? pc.dim(`  models: ${g.defaultModels.slice(0, 3).map(safeTerm).join(', ')}`) : '';
      console.log(`  ${pc.cyan(safeTerm(g.id))}  ${safeTerm(g.name)}  ${status}${models}`);
    }
  }
  console.log('');
  console.log(pc.bold('GitHub repositories'));
  if (!catalog.github.connected || catalog.github.repos.length === 0) {
    console.log(`  ${pc.dim('not connected (install the ComputeSDK GitHub App to pass --repo)')}`);
  } else {
    for (const repo of catalog.github.repos) {
      console.log(`  ${pc.cyan(safeTerm(repo))}`);
    }
  }
  if (catalog.subscriptions.length > 0) {
    console.log('');
    console.log(pc.bold('Personal subscriptions (private AgentBoxes only)'));
    for (const s of catalog.subscriptions) {
      const status = s.connected ? pc.green('connected') : pc.dim('not connected');
      const acct = s.account ? pc.dim(` (${safeTerm(s.account)})`) : '';
      console.log(`  ${safeTerm(s.id)}  ${safeTerm(s.name)}  ${status}${acct}`);
    }
  }
}

interface TemplateWriteOpts extends CommonOpts {
  slug?: string;
  name?: string;
  description?: string;
  clearDescription?: boolean;
  image?: string;
  clearImage?: boolean;
  size?: string;
  timeoutMs?: string;
  module?: string[];
  clearModules?: boolean;
  connection?: string[];
  clearConnections?: boolean;
  secret?: string[];
  clearSecrets?: boolean;
  port?: string[];
  clearPorts?: boolean;
  env?: string[];
  clearEnv?: boolean;
  setupScript?: string;
  clearSetupScript?: boolean;
  warmPool?: string;
  sourceSnapshotId?: string;
  quiet?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function registerTemplatesCommand(parent: Command): void {
  const tpl = addAuthFlags(
    parent
      .command('templates')
      .description('Manage reusable sandbox templates and built-in platform starters'),
  )
    .enablePositionalOptions()
    .configureOutput({ outputError: usageErrorOutput });

  addAuthFlags(
    tpl
      .command('list')
      .alias('ls')
      .description('List organization sandbox templates and built-in platform starters')
      .option('-q, --quiet', 'print only template slugs'),
  ).action(async (opts: CommonOpts & { quiet?: boolean }) => {
    try {
      const c = await client(opts);
      const data = await c.get<{ starters: SandboxTemplate[]; templates: SandboxTemplate[] }>('/api/v1/sandbox-templates');
      if (opts.quiet) {
        const slugs = [...data.templates, ...data.starters].map((t) => safeTerm(t.slug));
        if (slugs.length > 0) console.log(slugs.join('\n'));
        return;
      }
      output(opts, data, printTemplateList);
    } catch (e) {
      fail(e, opts);
    }
  });

  addAuthFlags(
    tpl
      .command('get <id>')
      .alias('show')
      .description('Show one sandbox template (org template or platform starter) by UUID or slug'),
  ).action(async (id: string, opts: CommonOpts) => {
    try {
      const c = await client(opts);
      const data = await c.get<{ template: SandboxTemplate }>(`/api/v1/sandbox-templates/${encodeURIComponent(id)}`);
      output(opts, data, (d) => printTemplateDetail(d.template));
    } catch (e) {
      fail(e, opts);
    }
  });

  addAuthFlags(
    tpl
      .command('create <slug>')
      .description('Create an organization sandbox template')
      .option('--name <name>', 'display name (defaults to slug)')
      .option('--description <text>', 'short description')
      .option('--image <image>', 'base container image')
      .option('--size <size>', 'default platform size (xsmall, small, medium, large, xlarge, 2xlarge, 3xlarge)')
      .option('--timeout-ms <ms>', 'default sandbox timeout (ms or duration like 2h)')
      .option('--module <id>', 'software module to install (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--connection <id[:model]>', 'default org model gateway connection (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--secret <name>', 'vault secret name to inject on boot (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--port <n>', 'default exposed port (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('-e, --env <key=value>', 'default non-secret environment variable (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--setup-script <script>', 'setup shell script (prefix with @ to read a file)')
      .option('--warm-pool <n>', 'target count of warm pooled sandboxes (0 disables)')
      .option('--source-snapshot-id <uuid>', 'seed cached OCI snapshot from an existing platform snapshot UUID')
      .option('-q, --quiet', 'print only the created template ID'),
  ).action(async (slug: string, opts: TemplateWriteOpts) => {
    try {
      const body: Record<string, unknown> = {
        slug,
        name: opts.name ?? slug,
      };
      if (opts.description !== undefined) body.description = opts.description;
      if (opts.image !== undefined) body.baseImage = opts.image;
      if (opts.size !== undefined) body.size = opts.size;
      if (opts.timeoutMs !== undefined) body.timeoutMs = parseTimeoutMs(opts.timeoutMs);
      if (opts.module && opts.module.length > 0) body.modules = opts.module;
      if (opts.connection && opts.connection.length > 0) body.connections = opts.connection.map(parseConnectionFlag);
      if (opts.secret && opts.secret.length > 0) body.secretNames = opts.secret;
      if (opts.port && opts.port.length > 0) body.ports = parsePortList(opts.port);
      if (opts.env && opts.env.length > 0) body.env = parseEnvEntries(opts.env);
      if (opts.setupScript !== undefined) body.setupScript = resolveScriptInput(opts.setupScript);
      if (opts.warmPool !== undefined) body.warmPoolTarget = parseNonNegativeInt(opts.warmPool, '--warm-pool');
      if (opts.sourceSnapshotId !== undefined) body.sourceSnapshotId = opts.sourceSnapshotId;

      const c = await client(opts);
      const data = await c.post<{ template: SandboxTemplate }>('/api/v1/sandbox-templates', body);
      if (opts.quiet) {
        console.log(safeTerm(data.template.id));
        return;
      }
      output(opts, data, (d) => printTemplateDetail(d.template));
    } catch (e) {
      fail(e, opts);
    }
  });

  addAuthFlags(
    tpl
      .command('update <id>')
      .description('Update an organization sandbox template by UUID or slug')
      .option('--slug <slug>', 'new template slug')
      .option('--name <name>', 'new display name')
      .option('--description <text>', 'new description')
      .option('--clear-description', 'clear description')
      .option('--image <image>', 'new base container image')
      .option('--clear-image', 'clear base image')
      .option('--size <size>', 'new default platform size')
      .option('--timeout-ms <ms>', 'new default sandbox timeout (ms or duration like 2h)')
      .option('--module <id>', 'replace modules list (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--clear-modules', 'clear modules list')
      .option('--connection <id[:model]>', 'replace connections list (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--clear-connections', 'clear connections list')
      .option('--secret <name>', 'replace vault secret names list (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--clear-secrets', 'clear vault secret names list')
      .option('--port <n>', 'replace exposed ports list (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--clear-ports', 'clear exposed ports list')
      .option('-e, --env <key=value>', 'replace default env map (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--clear-env', 'clear default env map')
      .option('--setup-script <script>', 'replace setup script (prefix with @ to read a file)')
      .option('--clear-setup-script', 'clear setup script')
      .option('--warm-pool <n>', 'set warm pool target (0 disables)'),
  ).action(async (id: string, opts: TemplateWriteOpts) => {
    try {
      const body: Record<string, unknown> = {};
      if (opts.slug !== undefined) body.slug = opts.slug;
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.clearDescription) body.description = null;
      else if (opts.description !== undefined) body.description = opts.description;
      if (opts.clearImage) body.baseImage = null;
      else if (opts.image !== undefined) body.baseImage = opts.image;
      if (opts.size !== undefined) body.size = opts.size;
      if (opts.timeoutMs !== undefined) body.timeoutMs = parseTimeoutMs(opts.timeoutMs);
      if (opts.clearModules) {
        if (opts.module && opts.module.length > 0) throw new Error('--clear-modules cannot be combined with --module.');
        body.modules = [];
      } else if (opts.module && opts.module.length > 0) {
        body.modules = opts.module;
      }
      if (opts.clearConnections) {
        if (opts.connection && opts.connection.length > 0) throw new Error('--clear-connections cannot be combined with --connection.');
        body.connections = [];
      } else if (opts.connection && opts.connection.length > 0) {
        body.connections = opts.connection.map(parseConnectionFlag);
      }
      if (opts.clearSecrets) {
        if (opts.secret && opts.secret.length > 0) throw new Error('--clear-secrets cannot be combined with --secret.');
        body.secretNames = [];
      } else if (opts.secret && opts.secret.length > 0) {
        body.secretNames = opts.secret;
      }
      if (opts.clearPorts) {
        if (opts.port && opts.port.length > 0) throw new Error('--clear-ports cannot be combined with --port.');
        body.ports = [];
      } else if (opts.port && opts.port.length > 0) {
        body.ports = parsePortList(opts.port);
      }
      if (opts.clearEnv) {
        if (opts.env && opts.env.length > 0) throw new Error('--clear-env cannot be combined with --env.');
        body.env = {};
      } else if (opts.env && opts.env.length > 0) {
        body.env = parseEnvEntries(opts.env);
      }
      if (opts.clearSetupScript) body.setupScript = null;
      else if (opts.setupScript !== undefined) body.setupScript = resolveScriptInput(opts.setupScript);
      if (opts.warmPool !== undefined) body.warmPoolTarget = parseNonNegativeInt(opts.warmPool, '--warm-pool');
      if (Object.keys(body).length === 0) {
        throw new Error('Pass at least one field to update (e.g. --name, --module, --connection, --warm-pool).');
      }

      const c = await client(opts);
      const data = await c.patch<{ template: SandboxTemplate }>(`/api/v1/sandbox-templates/${encodeURIComponent(id)}`, body);
      output(opts, data, (d) => printTemplateDetail(d.template));
    } catch (e) {
      fail(e, opts);
    }
  });

  addAuthFlags(
    tpl
      .command('delete <id>')
      .alias('rm')
      .description('Delete an organization sandbox template by UUID or slug'),
  ).action(async (id: string, opts: CommonOpts) => {
    try {
      const c = await client(opts);
      const data = await c.del<{ deleted: true; id: string }>(`/api/v1/sandbox-templates/${encodeURIComponent(id)}`);
      output(opts, data, (d) => console.log(`Deleted template ${safeTerm(d.id)}.`));
    } catch (e) {
      fail(e, opts);
    }
  });

  addAuthFlags(
    tpl
      .command('build <id>')
      .description('Trigger an asynchronous Stage-2 OCI cache build for an organization template')
      .option('--wait', 'poll until the cache build reaches ready or failed')
      .option('--wait-timeout <duration>', 'maximum time to wait with --wait (default 30m)', '30m'),
  ).action(async (id: string, opts: CommonOpts & { wait?: boolean; waitTimeout?: string }) => {
    try {
      const waitTimeoutMs = opts.wait ? parseDuration(opts.waitTimeout ?? '30m', '--wait-timeout') : undefined;
      const c = await client(opts);
      const encoded = encodeURIComponent(id);
      let data = await c.post<{ template: SandboxTemplate }>(`/api/v1/sandbox-templates/${encoded}/build`, {});
      if (opts.wait && waitTimeoutMs !== undefined) {
        const deadline = Date.now() + waitTimeoutMs;
        while (data.template.cacheStatus === 'building') {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(
              `Template ${safeTerm(id)} is still building after ${formatDuration(waitTimeoutMs)}; check later with \`compute templates get ${safeTerm(id)}\`.`,
            );
          }
          await sleep(Math.min(2_000, remaining));
          data = await c.get<{ template: SandboxTemplate }>(`/api/v1/sandbox-templates/${encoded}`);
        }
      }
      output(opts, data, (d) => printTemplateDetail(d.template));
      if (opts.wait && data.template.cacheStatus === 'failed') {
        process.exitCode = 1;
      }
    } catch (e) {
      fail(e, opts);
    }
  });
}

export function registerConnectionsCommand(
  parent: Command,
  resolveTarget?: (argId: string | undefined, opts: CommonOpts & { quiet?: boolean }) => ResolvedSandboxTarget,
): void {
  const conn = addAuthFlags(
    parent
      .command('connections')
      .description('List available org connections or inspect and swap brokered connections on a running sandbox')
      .option('-q, --quiet', 'print only connected gateway ids'),
  )
    .enablePositionalOptions()
    .configureOutput({ outputError: usageErrorOutput });

  const runList = async (opts: CommonOpts & { quiet?: boolean }) => {
    try {
      const c = await client(opts);
      const catalog = await c.get<SandboxConnectionCatalog>('/api/v1/sandboxes/connections');
      if (opts.quiet) {
        const ids = catalog.gateways.filter((g) => g.connected).map((g) => safeTerm(g.id));
        if (ids.length > 0) console.log(ids.join('\n'));
        return;
      }
      output(opts, catalog, printConnectionsCatalog);
    } catch (e) {
      fail(e, opts);
    }
  };

  conn.action(runList);

  addAuthFlags(
    conn
      .command('list')
      .alias('ls')
      .description('List available model gateway connections and GitHub repositories')
      .option('-q, --quiet', 'print only connected gateway ids'),
  ).action(runList);

  if (resolveTarget) {
    addAuthFlags(
      conn
        .command('get [sandboxId]')
        .description('Show brokered connections currently attached to a sandbox (never prints secrets)'),
    ).action(async (argId: string | undefined, opts: CommonOpts) => {
      try {
        const resolved = resolveTarget(argId, opts);
        const c = await client(opts);
        const res = await c
          .get<SandboxActiveConnectionsResponse>(`/api/v1/sandboxes/${resolved.id}/connections`)
          .catch((e) => {
            resolved.clearStale(e);
            throw e;
          });
        output(opts, res, printActiveConnections);
      } catch (e) {
        fail(e, opts);
      }
    });

    addAuthFlags(
      conn
        .command('set [sandboxId]')
        .description('Swap or clear the brokered inference connection and model on a running sandbox live')
        .option('--connection <id[:model]>', 'org model gateway connection to attach (repeatable, e.g. anthropic:claude-sonnet-4-6)', (v, a: string[]) => a.concat(v), [] as string[])
        .option('--clear', 'detach all brokered connections on a standard sandbox'),
    ).action(async (argId: string | undefined, opts: CommonOpts & { connection?: string[]; clear?: boolean }) => {
      try {
        const hasConns = Boolean(opts.connection && opts.connection.length > 0);
        if (opts.clear && hasConns) {
          throw new Error('--clear cannot be combined with --connection.');
        }
        if (!opts.clear && !hasConns) {
          throw new Error('Pass at least one --connection <id[:model]> or --clear.');
        }
        const connections = opts.clear ? [] : opts.connection!.map(parseConnectionFlag);
        const resolved = resolveTarget(argId, opts);
        const c = await client(opts);
        const res = await c
          .patch<SandboxActiveConnectionsResponse>(`/api/v1/sandboxes/${resolved.id}/connections`, { connections })
          .catch((e) => {
            resolved.clearStale(e);
            throw e;
          });
        output(opts, res, printActiveConnections);
      } catch (e) {
        fail(e, opts);
      }
    });
  }
}
