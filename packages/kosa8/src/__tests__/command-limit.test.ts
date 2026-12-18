import { describe, expect, it } from 'vitest';
import { kosa8 } from '../index';

describe('kosa8 commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = kosa8({ apiKey: 'k8c_test_key' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 90_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 90_000 });
  });
});
