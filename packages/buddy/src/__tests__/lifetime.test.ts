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

  it('declares an unknown lifetime (the idle stop can fire on a busy sandbox)', () => {
    expect(buddy(creds).instances.lifetime).toEqual({ unknown: true, extendable: false });
  });

  it('keeps the one-hour idle stop by default', async () => {
    const add = mockCreate();
    await buddy(creds).instances.create();
    expect(add.mock.calls[0][0].body).toMatchObject({ timeout: 3600 });
  });

  it('does not send a create timeout as the idle stop', async () => {
    const add = mockCreate();
    await buddy(creds).instances.create({ timeout: 72 * 3_600_000 });
    expect(add.mock.calls[0][0].body).toMatchObject({ timeout: 3600 });
  });

  it('uses the configured idleTimeout as the idle stop', async () => {
    const add = mockCreate();
    await buddy({ ...creds, idleTimeout: 7_200_000 }).instances.create({ timeout: 300_000 });
    expect(add.mock.calls[0][0].body).toMatchObject({ timeout: 7200 });
  });
});
