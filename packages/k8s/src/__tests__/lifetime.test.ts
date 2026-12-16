import { describe, expect, it } from 'vitest';
import { k8s } from '../index';

describe('k8s lifetime', () => {
  it('declares no lifetime limit: the pod sets no activeDeadlineSeconds and runs until deleted', () => {
    expect(k8s({}).sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
  });
});
