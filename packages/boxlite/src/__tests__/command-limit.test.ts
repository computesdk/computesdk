import { describe, expect, it } from 'vitest';
import { boxlite } from '../index';
import { boxliteMetadata } from '../metadata';

describe('boxlite commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = boxlite({ apiKey: 'k' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 300_000, defaultMs: 30_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 300_000, defaultMs: 30_000 });
    expect(boxliteMetadata().sandbox.commandLimit).toEqual({ maxMs: 300_000, defaultMs: 30_000 });
  });
});
