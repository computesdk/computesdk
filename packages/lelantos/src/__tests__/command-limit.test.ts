import { describe, expect, it } from 'vitest';
import { lelantos } from '../index';

describe('lelantos commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = lelantos({ apiKey: 'lel_test' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 60_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 60_000 });
  });
});
