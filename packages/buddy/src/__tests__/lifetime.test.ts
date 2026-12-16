import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuddyApiClient } from '@buddy-works/sandbox-sdk';
import { buddy } from '../index';

const creds = { token: 't', workspace: 'w', project: 'p' };

/** Mocks create so Buddy echoes the body's idle timeout; returns the add spy. */
function mockCreate() {
  const add = vi.spyOn(BuddyApiClient.prototype, 'addSandbox')
    .mockImplementation(async ({ body }: any) => ({ id: 'sb-1', identifier: 'sb-1', timeout: body.timeout }) as any); // eslint-disable-line @typescript-eslint/no-explicit-any
  return add;
}

describe('buddy lifetime (mock-only)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('declares no fixed cap', () => {
    expect(buddy(creds).instances.lifetime).toEqual({ unbounded: true, extendable: false });
  });

  it('keeps the one-hour idle stop by default', async () => {
    const add = mockCreate();
    await buddy(creds).instances.create();
    expect(add.mock.calls[0][0].body).toMatchObject({ timeout: 3600 });
  });

  it('raises the idle stop to a longer requested lifetime, rounded up', async () => {
    const add = mockCreate();
    await buddy(creds).instances.create({ timeout: 72 * 3_600_000 + 1 });
    expect(add.mock.calls[0][0].body).toMatchObject({ timeout: 259_201 });
  });

  it('never lowers the idle stop below the configured one for a short lifetime', async () => {
    const add = mockCreate();
    await buddy({ ...creds, idleTimeout: 7_200_000 }).instances.create({ timeout: 300_000 });
    expect(add.mock.calls[0][0].body).toMatchObject({ timeout: 7200 });
  });

  it('raises the idle stop of a snapshot restore to the requested lifetime', async () => {
    vi.spyOn(BuddyApiClient.prototype, 'addSandbox')
      .mockResolvedValue({ id: 'sb-1', identifier: 'sb-1', timeout: 3600 } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.spyOn(BuddyApiClient.prototype, 'getSandboxById')
      .mockResolvedValue({ id: 'sb-1', status: 'RUNNING', setup_status: 'SUCCESS' } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const update = vi.spyOn(BuddyApiClient.prototype, 'updateSandbox')
      .mockImplementation(async ({ body }: any) => ({ timeout: body.timeout }) as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    await buddy(creds).instances.create({ snapshotId: 'snap', timeout: 86_400_000 });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ body: { timeout: 86_400 } }));
  });
});
