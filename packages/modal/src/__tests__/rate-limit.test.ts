import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { failWith: null as unknown };
  const image = (id: string) => ({ imageId: id, build: async () => image(id) });
  class ModalClient {
    apps = { fromName: async () => ({ appId: 'ap-1' }) };
    images = { fromId: async (id: string) => image(id), fromRegistry: (tag: string) => image(tag) };
    sandboxes = { create: async () => { throw state.failWith; } };
    volumes = { fromName: async () => ({}) };
  }
  class NotFoundError extends Error {}
  class SandboxFilesystemNotFoundError extends Error {}
  return { state, ModalClient, NotFoundError, SandboxFilesystemNotFoundError };
});

vi.mock('modal', () => ({
  ModalClient: h.ModalClient,
  NotFoundError: h.NotFoundError,
  SandboxFilesystemNotFoundError: h.SandboxFilesystemNotFoundError,
}));

import { modal } from '../index';

let n = 0;
const create = () => modal({ tokenId: 't', tokenSecret: 's', appName: `rl-${n++}` }).instances.create().catch((e: unknown) => e);

describe('Modal create errors (mock-only)', () => {
  beforeEach(() => { h.state.failWith = null; });

  it('reports gRPC RESOURCE_EXHAUSTED as a rate limit, with cause, not as a quota', async () => {
    // nice-grpc's ClientError message: `${path} ${Status[code]}: ${details}`.
    const grpc = Object.assign(new Error('/modal.client.ModalClient/SandboxCreate RESOURCE_EXHAUSTED: Too many sandbox creations, limit exceeded'), { name: 'ClientError', code: 8 });
    h.state.failWith = grpc;
    const error = await create();
    expect((error as Error).message).toMatch(/^Modal rate limited the create: /);
    expect((error as Error).message).not.toMatch(/quota exceeded/);
    expect((error as { cause?: unknown }).cause).toBe(grpc);
  });

  it('keeps the quota message for a real quota error, with cause', async () => {
    const quota = new Error('workspace quota reached');
    h.state.failWith = quota;
    const error = await create();
    expect((error as Error).message).toMatch(/Modal quota exceeded/);
    expect((error as { cause?: unknown }).cause).toBe(quota);
  });

  it('keeps the original error as cause on a generic failure', async () => {
    const original = new Error('boom');
    h.state.failWith = original;
    const error = await create();
    expect((error as Error).message).toBe('Failed to create Modal sandbox: boom');
    expect((error as { cause?: unknown }).cause).toBe(original);
  });
});
