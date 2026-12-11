import { randomBytes } from 'node:crypto';
import type { CreateTemplateOptions } from 'computesdk';
import { call, change, finished, HeavenError, organizationOf, poolOf } from './client';
import type { HeavenConfig, Operation } from './client';
import { createSnapshot, snapshotRef } from './snapshots';
import { listComputers, running } from './watch';

/** The tag on a template's Computer, so lists can tell it from the Computers that do work. */
export const TEMPLATE_TAG = 'computesdk-template';

/** The name of the snapshot a template's Computers start from. */
const TEMPLATE_SNAPSHOT = 'template';

/** How long stopping a template's Computer is waited for. */
const STOP_TIMEOUT_MS = 120_000;

export interface HeavenTemplateOptions extends CreateTemplateOptions {
  /** A Computer you have set up. The template starts as a copy of its disk, and the Computer is left as it is. */
  instanceId?: string;
  /** Or any `linux/amd64` container image. */
  image?: string;
  /** Pool the template is kept in; falls back to the provider's. Computers created from it go in a pool on the same server. */
  pool?: string;
}

export interface HeavenTemplate {
  /**
   * What `create` takes as `templateId`. One of Heaven's ready-made images
   * is its name (`go`). A template of your own is `COMPUTER/template`: the
   * stopped Computer that holds its disk, and the snapshot of it.
   */
  id: string;
  name: string;
  label: string;
  image: string;
  /** `heaven` for Heaven's ready-made images, `account` for the templates made with `template.create`. */
  source: 'heaven' | 'account';
  provider: 'heaven';
}

/** Whether a `templateId` names a template made here (a snapshot to copy) and not one of Heaven's images. */
export const ownTemplate = (templateId: string): boolean => templateId.includes('/');

/**
 * Makes a template: a Computer of its own that holds the disk, stopped so
 * it uses none of the pool's CPU or memory, and a snapshot of it that
 * never expires. `create({ templateId })` starts a Computer from that
 * snapshot, with a disk of its own, in about the time a fresh one takes.
 */
export async function createTemplate(config: HeavenConfig, options: HeavenTemplateOptions): Promise<HeavenTemplate> {
  if (!options?.name?.trim()) throw new Error('A Heaven template needs a name.');
  if ((options.instanceId === undefined) === (options.image === undefined)) {
    throw new Error('A Heaven template starts from a Computer you have set up or from a container image: pass instanceId or image, one of them.');
  }
  if (options.metadata !== undefined) throw new Error('A Heaven template keeps no metadata. Its description is kept as the note of its snapshot.');

  // Heaven's names are unique across all its accounts, so the template's Computer gets a few characters of its own.
  const computer = `${options.name}-${randomBytes(3).toString('hex')}`;
  const pool = options.pool ?? poolOf(config);
  const organization = organizationOf(config);
  await change(config, '/v1/computer/create', options.instanceId !== undefined
    ? { name: computer, pool, organization, copy: { computer: options.instanceId } }
    : { name: computer, pool, organization, image: options.image, tags: [TEMPLATE_TAG] });
  try {
    await running(config, computer, config.createTimeoutMs ?? 300_000);
    // A copy takes its source's tags, and cannot be given one as it is created.
    if (options.instanceId !== undefined) {
      await change(config, '/v1/computer/modify', { computer, action: 'tag', tags: [TEMPLATE_TAG] });
    }
    const stopped = await change<{ operation: Operation }>(config, '/v1/computer/modify', { computer, action: 'stop' });
    await finished(config, stopped.operation, STOP_TIMEOUT_MS);
    await createSnapshot(config, computer, { name: TEMPLATE_SNAPSHOT, expires: 'never', note: options.description });
  } catch (error) {
    // Half a template is not left behind for the caller to find.
    await change(config, '/v1/computer/delete', { computers: [computer] }).catch(() => {});
    throw error;
  }
  return { id: `${computer}/${TEMPLATE_SNAPSHOT}`, name: computer, label: options.name, image: options.image ?? '', source: 'account', provider: 'heaven' };
}

/** The templates made with `template.create`, then Heaven's ready-made images that this account can use. */
export async function listTemplates(config: HeavenConfig, options: { limit?: number } = {}): Promise<HeavenTemplate[]> {
  if (options.limit === 0) return [];
  const [own, images] = await Promise.all([
    listComputers(config, { tag: TEMPLATE_TAG }),
    call<{ templates: { name: string; label: string; image: string; available: boolean }[] | null }>(config, 'GET', '/v1/template/', {
      query: { organization: organizationOf(config) },
    }),
  ]);
  const templates: HeavenTemplate[] = [
    ...own.map(computer => ({
      id: `${computer.name}/${TEMPLATE_SNAPSHOT}`, name: computer.name, label: computer.name, image: computer.image ?? '', source: 'account' as const, provider: 'heaven' as const,
    })),
    ...(images.templates ?? []).filter(template => template.available).map(template => ({
      id: template.name, name: template.name, label: template.label, image: template.image, source: 'heaven' as const, provider: 'heaven' as const,
    })),
  ];
  return templates.slice(0, options.limit);
}

/**
 * Deletes a template made with `template.create`: its Computer, and the
 * snapshot with it. Computers already created from it keep their disks.
 * Only a Computer that carries the template tag is deleted, so an ID that
 * names a working Computer deletes nothing. One that is already gone is
 * not an error.
 */
export async function deleteTemplate(config: HeavenConfig, templateId: string): Promise<void> {
  if (!ownTemplate(templateId)) throw new Error(`${templateId} is one of Heaven's own templates, which an account cannot delete.`);
  const { computer } = snapshotRef(templateId);
  let tags: string[] | undefined;
  try {
    const read = await call<{ computer: { computer: { tags?: string[]; lifecycle?: string } } }>(config, 'GET', '/v1/computer/', { query: { computer } });
    if (read.computer.computer.lifecycle === 'deleting') return;
    tags = read.computer.computer.tags;
  } catch (error) {
    if (error instanceof HeavenError && error.kind === 'not_found') return;
    throw error;
  }
  if (!tags?.includes(TEMPLATE_TAG)) {
    throw new Error(`${computer} is not a template: it does not carry the tag ${TEMPLATE_TAG}. Nothing was deleted.`);
  }
  await change(config, '/v1/computer/delete', { computers: [computer] });
}
