import { describe, expect, it } from 'vitest';
import { blaxel } from '../index';
import { blaxelMetadata } from '../metadata';

describe('blaxel commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = blaxel({});
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true, defaultMs: 300_000 });
    expect(provider.instances.commandLimit).toEqual({ unknown: true, defaultMs: 300_000 });
    expect(blaxelMetadata().sandbox.commandLimit).toEqual({ unknown: true, defaultMs: 300_000 });
  });
});
