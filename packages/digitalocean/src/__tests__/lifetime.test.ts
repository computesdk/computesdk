import { describe, expect, it } from 'vitest';
import { digitalocean } from '../index';

describe('digitalocean lifetime', () => {
  it('declares no lifetime limit: a sandbox runs until it is killed', () => {
    expect(digitalocean({}).sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
  });
});
