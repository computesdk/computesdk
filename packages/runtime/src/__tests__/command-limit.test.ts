import { describe, expect, it } from 'vitest';
import { runtime } from '../index';

describe('runtime commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = runtime({ apiKey: 'test' } as never);
    expect(provider.sandbox.commandLimit).toEqual({ unbounded: true });
    expect(provider.instances.commandLimit).toEqual({ unbounded: true });
  });
});
