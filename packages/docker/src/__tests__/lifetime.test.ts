import { describe, expect, it } from 'vitest';
import { docker } from '../index';

describe('docker lifetime', () => {
  it('declares no lifetime limit: a container runs until it is removed', () => {
    expect(docker({ image: { name: 'node:20-alpine' } }).sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
  });
});
