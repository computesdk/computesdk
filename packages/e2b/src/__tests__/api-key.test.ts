import { afterEach, describe, expect, it, vi } from 'vitest';
import { e2b } from '../index';

const { create } = vi.hoisted(() => ({ create: vi.fn(async (..._args: unknown[]) => ({ sandboxId: 'sbx-1' })) }));
vi.mock('e2b', async (importOriginal) => {
  const actual = await importOriginal<typeof import('e2b')>();
  return { ...actual, Sandbox: { ...actual.Sandbox, create: (...args: unknown[]) => create(...args) } };
});

afterEach(() => {
  create.mockClear();
  vi.unstubAllEnvs();
});

describe('E2B API key format (mock-only)', () => {
  it('still rejects a non-e2b_ key on E2B\'s hosted API', async () => {
    await expect(e2b({ apiKey: 'custom-key' }).instances.create()).rejects.toThrow(/should start with 'e2b_'/);
    expect(create).not.toHaveBeenCalled();
  });

  it('accepts a hosted e2b_ key', async () => {
    await e2b({ apiKey: 'e2b_test' }).instances.create();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('skips the check for an E2B-compatible backend reached through config.domain', async () => {
    await e2b({ apiKey: 'lelantos-token', domain: 'sandbox.example.com' }).instances.create();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'lelantos-token', domain: 'sandbox.example.com' }));
  });

  it('skips the check for a custom domain passed to create', async () => {
    await e2b({ apiKey: 'lelantos-token' }).instances.create({ domain: 'sandbox.example.com' } as any);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ domain: 'sandbox.example.com' }));
  });

  it('skips the check when E2B_DOMAIN or E2B_API_URL points elsewhere', async () => {
    vi.stubEnv('E2B_DOMAIN', 'sandbox.example.com');
    await e2b({ apiKey: 'lelantos-token' }).instances.create();

    create.mockClear();
    vi.stubEnv('E2B_DOMAIN', '');
    vi.stubEnv('E2B_API_URL', 'https://api.sandbox.example.com');
    await e2b({ apiKey: 'lelantos-token' }).instances.create();

    expect(create).toHaveBeenCalledTimes(1);
  });

  it('enforces an explicit apiKeyPrefix', async () => {
    await expect(e2b({ apiKey: 'acme_123', apiKeyPrefix: 'acme_' }).instances.create()).resolves.toBeDefined();
    await expect(e2b({ apiKey: 'acme_123', apiKeyPrefix: 'other_' }).instances.create()).rejects.toThrow(/should start with 'other_'/);
  });

  it('turns the hosted check off with apiKeyPrefix: false', async () => {
    await e2b({ apiKey: 'custom-key', apiKeyPrefix: false }).instances.create();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
