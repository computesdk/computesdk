import { describe, expect, it } from 'vitest';
import { justBash } from '../index';

describe('justBash commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = justBash();
    expect(provider.sandbox.commandLimit).toEqual({ unbounded: true });
    expect(provider.instances.commandLimit).toEqual({ unbounded: true });
  });
});
