import { describe, expect, it } from 'vitest';
import { quilt } from '../index';

describe('quilt commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = quilt({ apiKey: 'test' } as never);
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 300_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 300_000 });
  });
});
