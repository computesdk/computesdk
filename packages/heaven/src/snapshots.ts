import { randomBytes } from 'node:crypto';
import type { CreateSnapshotOptions, Snapshot } from 'computesdk';
import { call, change, finished, HeavenError, organizationOf, sleep } from './client';
import type { HeavenConfig, Operation } from './client';

/** How long a snapshot is waited for. A disk snapshot takes under a second; one with memory writes the RAM out first. */
const SNAPSHOT_TIMEOUT_MS = 300_000;

/** A snapshot as Heaven's API answers it (https://heaven.dev/docs/reference/snapshots/view). */
interface SnapshotRecord {
  id: string;
  computer: { id: string; name: string };
  name: string;
  note: string;
  automatic: boolean;
  state: string;
  requested_at: string;
  taken_at: string | null;
  expires_at: string | null;
  /** `memory` with CPU and RAM; `flushed`, `unflushed` or `stopped` for a disk snapshot; null while pending. */
  saved: string | null;
  size_bytes: string | null;
}

interface SnapshotRemovals {
  results: { snapshot: { name: string }; error?: { kind: string; message: string } }[] | null;
}

export interface HeavenSnapshotOptions extends CreateSnapshotOptions {
  /** Kept with the snapshot, for people. */
  note?: string;
  /** Whole days from `1d` to `365d`, or `never`. Heaven deletes a snapshot after 7 days unless told otherwise. */
  expires?: string;
}

export interface HeavenSnapshot extends Snapshot {
  /** `COMPUTER/NAME`: the Computer the snapshot is of, and its name there. */
  id: string;
  metadata: {
    computer: string;
    name: string;
    /** Heaven's own ID for the snapshot. */
    snapshotId: string;
    state: string;
    /** `memory` when processes and RAM were saved with the disk. */
    saved: string | null;
    note: string;
    automatic: boolean;
    expiresAt: string | null;
  };
}

export interface HeavenTemplate {
  /** The template's name: pass it as `templateId` to `create`. */
  id: string;
  name: string;
  label: string;
  image: string;
  provider: 'heaven';
}

/**
 * A snapshot belongs to its Computer and is named there, so its ID here is
 * both: `COMPUTER/NAME`.
 */
export function snapshotRef(snapshotId: string): { computer: string; snapshot: string } {
  const parts = snapshotId.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`A Heaven snapshot ID is COMPUTER/NAME, as snapshot.create answers it. Got ${JSON.stringify(snapshotId)}.`);
  }
  return { computer: parts[0], snapshot: parts[1] };
}

function snapshotOf(record: SnapshotRecord): HeavenSnapshot {
  return {
    id: `${record.computer.name}/${record.name}`,
    provider: 'heaven',
    createdAt: new Date(record.taken_at ?? record.requested_at),
    metadata: {
      computer: record.computer.name,
      name: record.name,
      snapshotId: record.id,
      state: record.state,
      saved: record.saved,
      note: record.note,
      automatic: record.automatic,
      expiresAt: record.expires_at,
    },
  };
}

/**
 * Saves a Computer's disk while it keeps running, and answers once the
 * snapshot can be used. Heaven asks the Computer to write its buffers out
 * first, so files already written are in it. `scope: 'full'` also saves the
 * CPU and RAM: a Computer created from that snapshot continues the
 * processes that were running.
 */
export async function createSnapshot(config: HeavenConfig, instanceId: string, options: HeavenSnapshotOptions = {}): Promise<HeavenSnapshot> {
  const name = options.name ?? `csdk-${randomBytes(5).toString('hex')}`;
  const taken = await change<{ operation: Operation; snapshot: SnapshotRecord }>(config, '/v1/computer/snapshot/create', {
    computer: instanceId,
    name,
    memory: options.scope === 'full' ? true : undefined,
    note: options.note,
    expires: options.expires,
  });
  const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
  await finished(config, taken.operation, SNAPSHOT_TIMEOUT_MS);
  for (;;) {
    const read = await call<{ snapshot: SnapshotRecord }>(config, 'GET', '/v1/computer/snapshot/', { query: { computer: instanceId, snapshot: name } });
    if (read.snapshot.state === 'ready') return snapshotOf(read.snapshot);
    if (read.snapshot.state !== 'pending') throw new Error(`Heaven snapshot ${name} of ${instanceId} is ${read.snapshot.state}.`);
    if (Date.now() >= deadline) throw new Error(`Heaven snapshot ${name} of ${instanceId} was not ready within ${SNAPSHOT_TIMEOUT_MS} ms.`);
    await sleep(200);
  }
}

/** The snapshots that can be used, newest first: one Computer's, or every one the key reaches. */
export async function listSnapshots(config: HeavenConfig, options: { instanceId?: string; sandboxId?: string; limit?: number } = {}): Promise<HeavenSnapshot[]> {
  if (options.limit === 0) return [];
  const answer = await call<{ snapshots: SnapshotRecord[] | null }>(config, 'GET', '/v1/computer/snapshot/', {
    query: { computer: options.instanceId ?? options.sandboxId },
  });
  // A deleted snapshot stays listed while a copy still holds its data.
  const usable = (answer.snapshots ?? []).filter(record => record.state === 'ready' || record.state === 'pending');
  return usable.slice(0, options.limit).map(snapshotOf);
}

/** Deletes a snapshot. Computers already created from it keep their disks. One that is already gone is not an error. */
export async function deleteSnapshot(config: HeavenConfig, snapshotId: string): Promise<void> {
  const { computer, snapshot } = snapshotRef(snapshotId);
  try {
    const removal = await change<SnapshotRemovals>(config, '/v1/computer/snapshot/delete', { computer, snapshots: [snapshot] });
    const refused = removal.results?.find(result => result.error && result.error.kind !== 'not_found')?.error;
    if (refused) throw new HeavenError(refused.kind, refused.message, 200);
  } catch (error) {
    if (!(error instanceof HeavenError) || error.kind !== 'not_found') throw error;
  }
}

/** Heaven's ready-made images that this account can create from. */
export async function listTemplates(config: HeavenConfig, options: { limit?: number } = {}): Promise<HeavenTemplate[]> {
  if (options.limit === 0) return [];
  const answer = await call<{ templates: { name: string; label: string; image: string; available: boolean }[] | null }>(config, 'GET', '/v1/template/', {
    query: { organization: organizationOf(config) },
  });
  return (answer.templates ?? [])
    .filter(template => template.available)
    .slice(0, options.limit)
    .map(template => ({ id: template.name, name: template.name, label: template.label, image: template.image, provider: 'heaven' as const }));
}

/** Heaven makes its templates itself: an account's own starting point is a container image or a snapshot. */
export function noTemplateChanges(): never {
  throw new Error(
    'Heaven does not support creating or deleting templates. ' +
    'To start Computers from your own setup, pass any linux/amd64 container image as image, ' +
    'or take a snapshot of a Computer you have set up and pass its ID as snapshotId.',
  );
}
