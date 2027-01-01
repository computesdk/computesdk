import { describe, expect, it } from 'vitest';
import { boxlite } from '../index';
import { boxliteMetadata } from '../metadata';

describe('boxlite lifetime', () => {
  it('declares an unbounded, non-extendable lifetime, matching ./metadata', () => {
    const provider = boxlite({ apiKey: 'k' });
    expect(provider.sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(boxliteMetadata({}).sandbox.lifetime).toEqual(provider.sandbox.lifetime);
  });
});
