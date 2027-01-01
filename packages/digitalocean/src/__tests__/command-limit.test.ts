import { describe, expect, it } from 'vitest';
import { digitalocean } from '../index';

describe('digitalocean commandLimit', () => {
  it('declares an unknown command limit: no documented exec cap and no adapter default', () => {
    const provider = digitalocean({});
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
  });
});
