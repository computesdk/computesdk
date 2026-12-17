import { describe, expect, it } from 'vitest';
import { briq } from '../index';
import { briqMetadata } from '../metadata';

describe('briq commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = briq({ apiKey: 'fixture' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 3_600_000, defaultMs: 30_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 3_600_000, defaultMs: 30_000 });
    expect(briqMetadata().sandbox.commandLimit).toEqual({ maxMs: 3_600_000, defaultMs: 30_000 });
  });
});
