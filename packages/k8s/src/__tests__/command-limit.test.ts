import { describe, expect, it } from 'vitest';
import { k8s } from '../index';

describe('k8s commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = k8s();
    expect(provider.sandbox.commandLimit).toEqual({ unbounded: true });
    expect(provider.instances.commandLimit).toEqual({ unbounded: true });
  });
});
