import { describe, expect, it } from 'vitest';
import { bead } from '../index';

describe('bead commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = bead({ apiKey: 'bead_test' });
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
  });
});
