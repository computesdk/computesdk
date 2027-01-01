import { describe, expect, it } from 'vitest';
import { digitalocean } from '../index';

describe('digitalocean lifetime', () => {
  it('declares an unknown lifetime: the vendor documents no cap and no run-until-deleted', () => {
    expect(digitalocean({}).sandbox.lifetime).toEqual({ unknown: true, extendable: false });
  });
});
