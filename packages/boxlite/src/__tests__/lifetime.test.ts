import { describe, expect, it } from 'vitest';
import { boxlite } from '../index';
import { boxliteMetadata } from '../metadata';

describe('boxlite lifetime', () => {
  it('declares an unknown, non-extendable lifetime, matching ./metadata', () => {
    const provider = boxlite({ apiKey: 'k' });
    expect(provider.sandbox.lifetime).toEqual({ unknown: true, extendable: false });
    expect(boxliteMetadata({}).sandbox.lifetime).toEqual(provider.sandbox.lifetime);
  });
});
