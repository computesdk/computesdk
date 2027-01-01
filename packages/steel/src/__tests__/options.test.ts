import { describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: 'session-id', websocketUrl: 'wss://steel.example', status: 'live' })),
}));

vi.mock('steel-sdk', () => ({
  default: class Steel {
    sessions = {
      create: sdk.create,
    };
  },
  toFile: vi.fn(),
}));

import { steel } from '../index';

describe('steel option mapping', () => {
  it('preserves explicit false stealth and proxy values', async () => {
    const provider = steel({ apiKey: 'test' });

    await provider.session.create({
      stealth: false,
      proxies: false,
      viewport: { width: 1920, height: 1080 },
    });

    expect(sdk.create).toHaveBeenCalledWith({
      dimensions: { width: 1920, height: 1080 },
      stealth: false,
      useProxy: false,
    });
  });

  it('turns on CAPTCHA solving with stealth', async () => {
    const provider = steel({ apiKey: 'test' });

    await provider.session.create({ stealth: true, proxies: true });

    expect(sdk.create).toHaveBeenCalledWith({
      stealth: true,
      solveCaptcha: true,
      useProxy: true,
    });
  });

  it('maps keepAlive to a 3600s timeout unless timeout is set', async () => {
    const provider = steel({ apiKey: 'test' });

    await provider.session.create({ keepAlive: true });
    expect(sdk.create).toHaveBeenLastCalledWith({ timeout: 3_600_000 });

    await provider.session.create({ keepAlive: true, timeout: 900 });
    expect(sdk.create).toHaveBeenLastCalledWith({ timeout: 900_000 });

    await provider.session.create({ keepAlive: false });
    expect(sdk.create).toHaveBeenLastCalledWith({});
  });
});
