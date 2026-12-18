import { describe, expect, it } from 'vitest';
import { getrollouts } from '../index';

describe('getrollouts commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = getrollouts({ apiKey: 'test' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 600_000, defaultMs: 60_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 600_000, defaultMs: 60_000 });
  });
});
