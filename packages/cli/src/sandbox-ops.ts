/**
 * Post-boot sandbox operations:
 * - `restart` (`POST /api/v1/sandboxes/{id}/restart`)
 * - `move` / `resize` (`POST /api/v1/sandboxes/{id}/move`)
 * - `backups` (`GET` / `PATCH` / `POST /api/v1/sandboxes/{id}/backups`)
 * - Active connection formatting for `connections get|set`
 */

import { Command } from 'commander';
import pc from 'picocolors';
import type { SandboxDetail, SandboxSnapshot } from '@computesdk/platform';
import { client, fail, output, safeTerm, usageErrorOutput, type CommonOpts } from './actions.js';
import { isUuid, orgKey, readFileCurrent, setCurrentInstance } from './current-instance.js';

export const PLATFORM_SIZES = ['xsmall', 'small', 'medium', 'large', 'xlarge', '2xlarge', '3xlarge'] as const;
export type PlatformSizeName = (typeof PLATFORM_SIZES)[number];

export const BACKUP_CADENCES = ['hourly', 'daily', 'weekly'] as const;
export type BackupCadence = (typeof BACKUP_CADENCES)[number];

export const BACKUP_VISIBILITIES = ['private', 'org'] as const;
export type BackupVisibility = (typeof BACKUP_VISIBILITIES)[number];

export interface SandboxRestartResponse {
  mode: 'compose' | 'cycle';
  services: string[];
  sandbox: SandboxDetail;
}

export interface SandboxMoveResponse {
  mode: 'snapshot' | 'agentbox';
  kind: 'move' | 'resize' | 'move-and-resize';
  sourceSandboxId: string;
  sourceDestroyed: boolean;
  snapshotId: string | null;
  sandbox: SandboxDetail;
}

export interface SandboxBackupSchedule {
  sandboxId: string;
  enabled: boolean;
  cadence: BackupCadence;
  retentionCount: number;
  utcHour: number;
  paths: string[] | null;
  lastBackupAt: string | null;
  lastSnapshotId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SandboxBackupsResponse {
  sandboxId: string;
  schedule: SandboxBackupSchedule | null;
  backups: SandboxSnapshot[];
}

export interface SandboxActiveConnection {
  id: string;
  model: string | null;
  wires: Array<'chat' | 'responses' | 'anthropic'>;
}

export interface SandboxActiveConnectionsResponse {
  sandboxId: string;
  connections: SandboxActiveConnection[];
}

export interface ResolvedSandboxTarget {
  id: string;
  clearStale: (error: unknown) => void;
}

export interface SandboxOpsDeps {
  requireUuidOrImplicit: (argId: string | undefined, opts: CommonOpts & { quiet?: boolean }) => ResolvedSandboxTarget;
  resolveTwoArgTarget: (
    argId: string | undefined,
    resourceId: string | undefined,
    opts: CommonOpts & { quiet?: boolean },
    label: string,
  ) => { resolved: ResolvedSandboxTarget; resource: string };
  checkQuietJson: (opts: CommonOpts & { quiet?: boolean }) => void;
  printSnapshot: (s: SandboxSnapshot) => void;
  formatLocalTime: (iso: string) => string;
}

export function parsePlatformSize(raw: string, flag = '--size'): PlatformSizeName {
  const size = raw.trim();
  if (!(PLATFORM_SIZES as readonly string[]).includes(size)) {
    throw new Error(`${flag} must be one of ${PLATFORM_SIZES.join(', ')} (got "${raw}").`);
  }
  return size as PlatformSizeName;
}

export function parseBackupCadence(raw: string): BackupCadence {
  const cadence = raw.trim();
  if (!(BACKUP_CADENCES as readonly string[]).includes(cadence)) {
    throw new Error(`--cadence must be one of ${BACKUP_CADENCES.join(', ')} (got "${raw}").`);
  }
  return cadence as BackupCadence;
}

export function parseIntInRange(raw: string, flag: string, min: number, max: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${flag} must be an integer between ${min} and ${max} (got "${raw}").`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max} (got "${raw}").`);
  }
  return n;
}

export function parseBackupVisibility(raw: string): BackupVisibility {
  const v = raw.trim();
  if (!(BACKUP_VISIBILITIES as readonly string[]).includes(v)) {
    throw new Error(`--visibility must be private or org (got "${raw}").`);
  }
  return v as BackupVisibility;
}

export function printRestart(res: SandboxRestartResponse): void {
  const id = pc.cyan(safeTerm(res.sandbox.id));
  if (res.mode === 'compose') {
    const svcList = res.services.length > 0 ? res.services.map(safeTerm).join(', ') : 'all compose services';
    console.log(`${id}  restarted (${svcList})  ${safeTerm(res.sandbox.status)}`);
  } else {
    console.log(`${id}  restarted (pause/resume cycle)  ${safeTerm(res.sandbox.status)}`);
  }
}

export function printMove(res: SandboxMoveResponse): void {
  const s = res.sandbox;
  const provider = safeTerm(s.placement?.box?.provider ?? s.provider ?? '—');
  const size = safeTerm(s.placement?.size ?? '—');
  const sourceState = res.sourceDestroyed ? 'source destroyed' : 'source kept';
  console.log(`${pc.cyan(safeTerm(s.id))}  ${safeTerm(res.kind)} (${safeTerm(res.mode)})  ${provider}  ${size}`);
  console.log(`  from: ${safeTerm(res.sourceSandboxId)} (${sourceState})${res.snapshotId ? `   snapshot: ${safeTerm(res.snapshotId)}` : ''}`);
}

export function printBackupSchedule(schedule: SandboxBackupSchedule | null, formatLocalTime: (iso: string) => string): void {
  if (!schedule) {
    console.log(pc.dim('Schedule: not configured (enable with `compute backups schedule --enable`)'));
    return;
  }
  const status = schedule.enabled ? pc.green('enabled') : pc.dim('disabled');
  const utcHour = safeTerm(String(schedule.utcHour)).padStart(2, '0');
  const retention = safeTerm(String(schedule.retentionCount));
  const hour = schedule.cadence === 'hourly' ? '' : ` at ${utcHour}:00 UTC`;
  console.log(`Schedule: ${status}  ${safeTerm(schedule.cadence)}${hour}  keep ${retention}`);
  if (schedule.paths && schedule.paths.length > 0) {
    console.log(`  paths: ${schedule.paths.map(safeTerm).join(', ')}`);
  }
  if (schedule.lastBackupAt) {
    const snap = schedule.lastSnapshotId ? ` (${safeTerm(schedule.lastSnapshotId)})` : '';
    console.log(`  last backup: ${safeTerm(formatLocalTime(schedule.lastBackupAt))}${snap}`);
  }
  if (schedule.lastError) {
    console.log(`  last error: ${pc.red(safeTerm(schedule.lastError))}`);
  }
}

export function printBackupsResponse(
  res: SandboxBackupsResponse,
  printSnapshot: (s: SandboxSnapshot) => void,
  formatLocalTime: (iso: string) => string,
): void {
  printBackupSchedule(res.schedule, formatLocalTime);
  if (res.backups.length === 0) {
    console.log(pc.dim('Backups: none'));
    return;
  }
  console.log('');
  console.log(pc.bold(`Backups (${res.backups.length})`));
  for (const snap of res.backups) printSnapshot(snap);
}

export function printActiveConnections(res: SandboxActiveConnectionsResponse): void {
  if (res.connections.length === 0) {
    console.log(`No connections attached to ${pc.cyan(safeTerm(res.sandboxId))}.`);
    return;
  }
  console.log(pc.bold(`Connections on ${pc.cyan(safeTerm(res.sandboxId))}`));
  for (const conn of res.connections) {
    const model = conn.model ? `  model:${safeTerm(conn.model)}` : '';
    const wires = conn.wires.length > 0 ? pc.dim(`  wires:${conn.wires.map(safeTerm).join(',')}`) : '';
    console.log(`  ${pc.cyan(safeTerm(conn.id))}${model}${wires}`);
  }
}

function addAuthFlags(c: Command): Command {
  return c
    .option('--api-key <key>', 'platform API key (or COMPUTE_API_KEY)')
    .option('--base-url <url>', 'platform base URL')
    .option('--org <slug>', 'organization slug for this command (or $COMPUTE_ORG)')
    .option('--allow-untrusted-host', 'allow non-computesdk.com base URLs')
    .option('--json', 'print the raw response');
}

function maybeFollowMovedCurrentInstance(opts: CommonOpts, sourceId: string, nextId: string): void {
  const org = orgKey(opts);
  if (readFileCurrent(org) === sourceId && nextId !== sourceId) {
    setCurrentInstance(nextId, org);
  }
}

interface MoveOpts extends CommonOpts {
  provider?: string;
  size?: string;
  region?: string;
  keepSource?: boolean;
  quiet?: boolean;
}

/**
 * Registers direct-child sandbox operations (`restart`, `move`, `resize`).
 * Must be called before the `--org` pass in `registerSandboxOperations`.
 */
export function registerSandboxDirectOpsCommands(cmd: Command, deps: SandboxOpsDeps): void {
  cmd
    .command('restart [sandboxId]')
    .description('Restart a running sandbox (Compose service(s) in place, or pause/resume cycle on standard sandboxes)')
    .option('--service <name>', 'restart only this Compose service in place (e.g. hermes, openclaw, n8n, nanobot)')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: CommonOpts & { service?: string }) => {
      try {
        const resolved = deps.requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c
          .post<SandboxRestartResponse>(
            `/api/v1/sandboxes/${resolved.id}/restart`,
            opts.service ? { service: opts.service } : {},
          )
          .catch((e) => {
            resolved.clearStale(e);
            throw e;
          });
        output(opts, res, printRestart);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('move [sandboxId]')
    .description('Move a running sandbox to another provider/region and/or resize it via a portable OCI snapshot')
    .option('--provider <id>', 'target provider id (omit to stay on the current provider when resizing)')
    .option('--size <size>', `target platform size (${PLATFORM_SIZES.join(', ')})`)
    .option('--region <region>', 'target region on the destination provider')
    .option('--keep-source', 'keep the source sandbox running after the replacement is live (destroySource: false)')
    .option('-q, --quiet', 'print only the replacement sandbox ID')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, opts: MoveOpts) => {
      try {
        deps.checkQuietJson(opts);
        if (!opts.provider && !opts.size && !opts.region) {
          throw new Error('Specify at least one of --provider, --size, or --region.');
        }
        const resolved = deps.requireUuidOrImplicit(argId, opts);
        const body: Record<string, unknown> = {};
        if (opts.provider) body.provider = opts.provider;
        if (opts.size) body.size = parsePlatformSize(opts.size, '--size');
        if (opts.region) body.region = opts.region;
        if (opts.keepSource) body.destroySource = false;

        const c = await client(opts);
        const res = await c
          .post<SandboxMoveResponse>(`/api/v1/sandboxes/${resolved.id}/move`, body)
          .catch((e) => {
            resolved.clearStale(e);
            throw e;
          });
        maybeFollowMovedCurrentInstance(opts, resolved.id, res.sandbox.id);
        if (opts.quiet) {
          console.log(safeTerm(res.sandbox.id));
          return;
        }
        output(opts, res, printMove);
      } catch (e) {
        fail(e, opts);
      }
    });

  cmd
    .command('resize [sizeOrSandboxId] [size]')
    .description('Resize a running sandbox via a portable OCI snapshot (shorthand for `move --size`)')
    .option('--size <size>', `target platform size (${PLATFORM_SIZES.join(', ')})`)
    .option('--provider <id>', 'also move to this target provider id')
    .option('--region <region>', 'target region on the destination provider')
    .option('--keep-source', 'keep the source sandbox running after the replacement is live (destroySource: false)')
    .option('-q, --quiet', 'print only the replacement sandbox ID')
    .option('--api-key <key>').option('--base-url <url>').option('--allow-untrusted-host')
    .option('--json', 'print the raw response')
    .action(async (argId: string | undefined, sizeArg: string | undefined, opts: MoveOpts) => {
      try {
        deps.checkQuietJson(opts);
        let resolved: ResolvedSandboxTarget;
        let rawSize: string;
        if (opts.size !== undefined) {
          if (sizeArg !== undefined) {
            throw new Error('Pass the target size either positionally or with --size, not both.');
          }
          if (argId !== undefined && !isUuid(argId)) {
            throw new Error(`"${argId}" is not a sandbox ID — expected a UUID.`);
          }
          resolved = deps.requireUuidOrImplicit(argId, opts);
          rawSize = opts.size;
        } else {
          const pair = deps.resolveTwoArgTarget(argId, sizeArg, opts, 'size');
          resolved = pair.resolved;
          rawSize = pair.resource;
        }

        const size = parsePlatformSize(rawSize, 'size');
        const body: Record<string, unknown> = { size };
        if (opts.provider) body.provider = opts.provider;
        if (opts.region) body.region = opts.region;
        if (opts.keepSource) body.destroySource = false;

        const c = await client(opts);
        const res = await c
          .post<SandboxMoveResponse>(`/api/v1/sandboxes/${resolved.id}/move`, body)
          .catch((e) => {
            resolved.clearStale(e);
            throw e;
          });
        maybeFollowMovedCurrentInstance(opts, resolved.id, res.sandbox.id);
        if (opts.quiet) {
          console.log(safeTerm(res.sandbox.id));
          return;
        }
        output(opts, res, printMove);
      } catch (e) {
        fail(e, opts);
      }
    });
}

/**
 * Registers the `backups` command group (`list`, `schedule`, `create`).
 * Must be called after the `--org` pass in `registerSandboxOperations`.
 */
export function registerBackupsCommand(parent: Command, deps: SandboxOpsDeps): void {
  const backups = addAuthFlags(
    parent
      .command('backups')
      .description('Inspect, schedule, and trigger OCI backups for a sandbox'),
  )
    .enablePositionalOptions()
    .configureOutput({ outputError: usageErrorOutput });

  const runList = async (argId: string | undefined, opts: CommonOpts) => {
    try {
      const resolved = deps.requireUuidOrImplicit(argId, opts);
      const c = await client(opts);
      const res = await c
        .get<SandboxBackupsResponse>(`/api/v1/sandboxes/${resolved.id}/backups`)
        .catch((e) => {
          resolved.clearStale(e);
          throw e;
        });
      output(opts, res, (r) => printBackupsResponse(r, deps.printSnapshot, deps.formatLocalTime));
    } catch (e) {
      fail(e, opts);
    }
  };

  backups.action((opts: CommonOpts) => runList(undefined, opts));

  addAuthFlags(
    backups
      .command('list [sandboxId]')
      .alias('ls')
      .description('Show a sandbox\'s backup schedule and list its backup snapshots'),
  ).action((argId: string | undefined, opts: CommonOpts) => runList(argId, opts));

  addAuthFlags(
    backups
      .command('schedule [sandboxId]')
      .alias('set')
      .description('Enable, update, or disable automatic scheduled OCI backups for a sandbox')
      .option('--enable', 'enable automatic scheduled backups')
      .option('--disable', 'disable automatic scheduled backups')
      .option('--cadence <cadence>', 'backup frequency: hourly, daily, or weekly')
      .option('--retention <n>', 'number of newest scheduled backups to retain (1-30)')
      .option('--utc-hour <hour>', 'preferred UTC hour (0-23) for daily and weekly backups')
      .option('--path <path>', 'capture scope path forwarded to OCI snapshot capture (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--clear-paths', 'reset capture scope paths to the platform default'),
  ).action(
    async (
      argId: string | undefined,
      opts: CommonOpts & {
        enable?: boolean;
        disable?: boolean;
        cadence?: string;
        retention?: string;
        utcHour?: string;
        path?: string[];
        clearPaths?: boolean;
      },
    ) => {
      try {
        if (opts.enable && opts.disable) {
          throw new Error('--enable and --disable cannot be combined.');
        }
        if (opts.clearPaths && opts.path && opts.path.length > 0) {
          throw new Error('--clear-paths cannot be combined with --path.');
        }

        const body: Record<string, unknown> = {};
        if (opts.enable) body.enabled = true;
        if (opts.disable) body.enabled = false;
        if (opts.cadence !== undefined) body.cadence = parseBackupCadence(opts.cadence);
        if (opts.retention !== undefined) body.retentionCount = parseIntInRange(opts.retention, '--retention', 1, 30);
        if (opts.utcHour !== undefined) body.utcHour = parseIntInRange(opts.utcHour, '--utc-hour', 0, 23);
        if (opts.clearPaths) body.paths = null;
        else if (opts.path && opts.path.length > 0) body.paths = opts.path;

        if (Object.keys(body).length === 0) {
          throw new Error('Pass at least one schedule flag (e.g. --enable, --disable, --cadence, --retention, --utc-hour, --path).');
        }

        const resolved = deps.requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c
          .patch<{ schedule: SandboxBackupSchedule }>(`/api/v1/sandboxes/${resolved.id}/backups`, body)
          .catch((e) => {
            resolved.clearStale(e);
            throw e;
          });
        output(opts, res, (r) => printBackupSchedule(r.schedule, deps.formatLocalTime));
      } catch (e) {
        fail(e, opts);
      }
    },
  );

  addAuthFlags(
    backups
      .command('create [sandboxId]')
      .alias('now')
      .description('Trigger an immediate on-demand OCI backup snapshot for a running sandbox')
      .option('--path <path>', 'capture scope path forwarded to OCI snapshot capture (repeatable)', (v, a: string[]) => a.concat(v), [] as string[])
      .option('--visibility <visibility>', 'snapshot visibility within the organization: private or org'),
  ).action(
    async (
      argId: string | undefined,
      opts: CommonOpts & { path?: string[]; visibility?: string },
    ) => {
      try {
        const body: Record<string, unknown> = {};
        if (opts.path && opts.path.length > 0) body.paths = opts.path;
        if (opts.visibility !== undefined) body.visibility = parseBackupVisibility(opts.visibility);

        const resolved = deps.requireUuidOrImplicit(argId, opts);
        const c = await client(opts);
        const res = await c
          .post<{ snapshot: SandboxSnapshot }>(`/api/v1/sandboxes/${resolved.id}/backups`, body)
          .catch((e) => {
            resolved.clearStale(e);
            throw e;
          });
        output(opts, res, (r) => deps.printSnapshot(r.snapshot));
      } catch (e) {
        fail(e, opts);
      }
    },
  );
}
