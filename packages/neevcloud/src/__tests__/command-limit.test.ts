import { describe, expect, it } from 'vitest';
import { neevcloud } from '../index';

describe('neevcloud commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = neevcloud({ apiKey: 'test' });
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
  });
});
