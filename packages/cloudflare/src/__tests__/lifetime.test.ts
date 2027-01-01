import { describe, expect, it } from 'vitest';
import { cloudflare } from '../index';
import { cloudflareMetadata } from '../metadata';

describe('cloudflare lifetime', () => {
  it('declares an unknown, non-extendable lifetime, matching ./metadata', () => {
    const provider = cloudflare({ sandboxUrl: 'https://bridge.test', sandboxSecret: 's' });
    expect(provider.sandbox.lifetime).toEqual({ unknown: true, extendable: false });
    expect(cloudflareMetadata().sandbox.lifetime).toEqual(provider.sandbox.lifetime);
  });
});
