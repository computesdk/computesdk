import { describe, expect, it } from 'vitest';
import { cloudflare } from '../index';
import { cloudflareMetadata } from '../metadata';

describe('cloudflare commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = cloudflare({ sandboxUrl: 'https://bridge.test', sandboxSecret: 's' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 900_000, defaultMs: 30_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 900_000, defaultMs: 30_000 });
    expect(cloudflareMetadata().sandbox.commandLimit).toEqual({ maxMs: 900_000, defaultMs: 30_000 });
  });
});
