import { describe, expect, it } from 'vitest';
import { lumicage } from '../index';

describe('lumicage commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = lumicage({ apiKey: 'e2b_test' });
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
  });
});
