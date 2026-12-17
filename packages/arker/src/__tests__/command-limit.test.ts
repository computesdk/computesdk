import { describe, expect, it } from 'vitest';
import { arker } from '../index';
import { arkerMetadata } from '../metadata';

describe('arker commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = arker({ apiKey: 'ark_test' });
    expect(provider.sandbox.commandLimit).toEqual({ unbounded: true });
    expect(provider.instances.commandLimit).toEqual({ unbounded: true });
    expect(arkerMetadata().sandbox.commandLimit).toEqual({ unbounded: true });
  });
});
