import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  create: vi.fn(async () => ({ data: { id: 'session-id', cdp_url: 'wss://anchor.example' } })),
}));

vi.mock('anchorbrowser', () => ({
  default: class Anchorbrowser {
    sessions = {
      create: sdk.create,
    };
  },
}));

import { anchorbrowser } from '../index';

describe('anchorbrowser option mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preserves explicit false stealth and proxy values', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({
      stealth: false,
      proxies: false,
      viewport: { width: 1920, height: 1080 },
    });

    expect(sdk.create).toHaveBeenCalledWith({
      browser: {
        viewport: { width: 1920, height: 1080 },
        extra_stealth: { active: false },
      },
      session: {
        proxy: { active: false, type: 'anchor_proxy' },
      },
    });
  });

  it('turns on the CAPTCHA solver with stealth and maps proxies true to a US proxy', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({ stealth: true, proxies: true });

    expect(sdk.create).toHaveBeenCalledWith({
      browser: {
        extra_stealth: { active: true },
        captcha_solver: { active: true },
      },
      session: {
        proxy: { active: true, type: 'anchor_proxy', country_code: 'us' },
      },
    });
  });

  it('leaves the CAPTCHA solver off for stealth without a proxy', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create({ stealth: true });

    expect(sdk.create).toHaveBeenCalledWith({
      browser: { extra_stealth: { active: true } },
    });
  });

  it('sends Mac hardware from config even without session options', async () => {
    const provider = anchorbrowser({ apiKey: 'test', hardware: 'mac' });

    await provider.session.create();

    expect(sdk.create).toHaveBeenCalledWith({ session: { hardware: 'mac' } });
  });

  it('sends no hardware key when hardware is not configured', async () => {
    const provider = anchorbrowser({ apiKey: 'test' });

    await provider.session.create();

    expect(sdk.create).toHaveBeenCalledWith({});
  });

  it('combines Mac hardware, stealth, solver and US proxy', async () => {
    const provider = anchorbrowser({ apiKey: 'test', hardware: 'mac' });

    await provider.session.create({
      stealth: true,
      proxies: true,
      viewport: { width: 1920, height: 1080 },
    });

    expect(sdk.create).toHaveBeenCalledWith({
      browser: {
        viewport: { width: 1920, height: 1080 },
        extra_stealth: { active: true },
        captcha_solver: { active: true },
      },
      session: {
        hardware: 'mac',
        proxy: { active: true, type: 'anchor_proxy', country_code: 'us' },
      },
    });
  });
});
