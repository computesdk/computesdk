import type { CreateSnapshotOptions, CreateTemplateOptions, ListSnapshotsOptions, ListTemplatesOptions, SnapshotCapabilities } from '@computesdk/provider';
import type { Sandboxes, Template } from 'pethost/sandboxes';
import { client, isCode, sleep } from './client';
import type { PethostConfig } from './client';

/**
 * Snapshots and templates are both Pethost templates: a sandbox's disk and settings saved as a
 * version, `name@version`, which any number of sandboxes start from on any server. The source
 * runs on; memory and processes are not kept (pause keeps those).
 */
export const snapshotCapabilities: SnapshotCapabilities = {
  scope: 'rootfs',
  memory: false,
  destroysSource: false,
  source: 'kept',
  // A new version is SAVING until it is uploaded; create starts only from a READY one.
  readiness: 'eventual',
};

export interface PethostSnapshot {
  /** `name@version`: what create's snapshotId and templateId take. */
  id: string;
  provider: 'pethost';
  createdAt: Date;
  metadata: { name: string; version: number; state: string; failureMessage: string; sizeBytes: number; base: string };
}

export interface PethostTemplate extends PethostSnapshot {
  /** Same as id. */
  templateId: string;
  builtIn: boolean;
  description: string;
}

export interface PethostCreateTemplateOptions extends CreateTemplateOptions {
  /** The sandbox whose disk and settings the new version holds. A name that exists gets its next version. */
  sandboxId: string;
}

function snapshotInfo(template: Template): PethostSnapshot {
  return {
    id: `${template.name}@${template.version}`,
    provider: 'pethost',
    createdAt: template.createTime ?? new Date(0),
    metadata: {
      name: template.name,
      version: template.version,
      state: String(template.state ?? ''),
      failureMessage: template.failureMessage,
      sizeBytes: Number(template.sizeBytes),
      base: template.base,
    },
  };
}

function templateInfo(template: Template): PethostTemplate {
  const info = snapshotInfo(template);
  return { ...info, templateId: info.id, builtIn: template.builtIn, description: template.description };
}

function nameOf(id: string): string {
  return id.split('@')[0];
}

function save(api: Sandboxes, sandboxId: string, name: string, description?: string): Promise<Template> {
  return api.createTemplate({ name, sandboxId, description });
}

async function listAll(api: Sandboxes, limit?: number): Promise<Template[]> {
  const templates: Template[] = [];
  let pageToken: string | undefined;
  do {
    const page = await api.listTemplates({ pageSize: 500, pageToken });
    templates.push(...page.templates);
    pageToken = page.nextPageToken || undefined;
  } while (pageToken && (limit === undefined || templates.length < limit));
  return limit === undefined ? templates : templates.slice(0, limit);
}

/**
 * Pethost deletes a name with all its versions, so a snapshot is deleted only while its version
 * is its name's one version, and refused when others would go with it. The names create gives
 * are unique, so those always are.
 */
async function deleteSnapshot(api: Sandboxes, id: string): Promise<void> {
  const name = nameOf(id);
  const { templates } = await api.listTemplates({ name, pageSize: 2 });
  if (templates.length > 1) {
    throw new Error(`Pethost deletes a template's name with all its versions, and ${name} has more than one, so ${id} is not deleted alone. template.delete('${name}') deletes them all.`);
  }
  const [only] = templates;
  if (!only || (id.includes('@') && `${only.name}@${only.version}` !== id)) return;
  await deleteByName(api, id);
}

async function deleteByName(api: Sandboxes, id: string): Promise<void> {
  try {
    await api.deleteTemplate({ name: nameOf(id) });
  } catch (error) {
    if (!isCode(error, 'NOT_FOUND')) throw error;
  }
}

/** Waits until a saved version is READY: create starts only from one. */
export async function waitUntilReady(config: PethostConfig, id: string, options?: { timeoutMs?: number }): Promise<void> {
  const api = client(config);
  const deadline = Date.now() + (options?.timeoutMs ?? 600_000);
  for (;;) {
    const template = await api.getTemplate({ template: id });
    if (template.state === 'READY') return;
    if (template.state === 'FAILED') throw new Error(`Pethost template ${id} failed: ${template.failureMessage}`);
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for Pethost template ${id} to be READY.`);
    await sleep(Math.min(500, Math.max(0, deadline - Date.now())));
  }
}

export const snapshotMethods = {
  create: async (config: PethostConfig, sandboxId: string, options?: CreateSnapshotOptions): Promise<PethostSnapshot> => {
    const name = options?.name ?? `snapshot-${sandboxId}-${Date.now().toString(36)}`;
    return snapshotInfo(await save(client(config), sandboxId, name));
  },
  list: async (config: PethostConfig, options?: ListSnapshotsOptions): Promise<PethostSnapshot[]> => {
    // A version does not record its sandbox; the names create gives say it.
    const source = options?.instanceId ?? options?.sandboxId;
    const prefix = source === undefined ? undefined : `snapshot-${source}-`;
    const templates = (await listAll(client(config))).filter(template => !template.builtIn && (!prefix || template.name.startsWith(prefix)));
    return templates.slice(0, options?.limit ?? templates.length).map(snapshotInfo);
  },
  delete: (config: PethostConfig, id: string): Promise<void> => deleteSnapshot(client(config), id),
  capabilities: snapshotCapabilities,
  waitUntilReady,
};

export const templateMethods = {
  create: async (config: PethostConfig, options: CreateTemplateOptions): Promise<PethostTemplate> => {
    const { sandboxId, name, description } = options as PethostCreateTemplateOptions;
    if (!sandboxId) throw new Error('Pethost saves a template from a sandbox: pass sandboxId.');
    return templateInfo(await save(client(config), sandboxId, name, description));
  },
  list: async (config: PethostConfig, options?: ListTemplatesOptions): Promise<PethostTemplate[]> =>
    (await listAll(client(config), options?.limit)).map(templateInfo),
  /** Deletes every version of the template's name. */
  delete: (config: PethostConfig, id: string): Promise<void> => deleteByName(client(config), id),
};
