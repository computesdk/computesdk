import { describe, expect, it } from 'vitest';
import { beam } from '../index';
import { beamMetadata } from '../metadata';

describe('beam commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = beam({});
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true, defaultMs: 30_000 });
    expect(provider.instances.commandLimit).toEqual({ unknown: true, defaultMs: 30_000 });
    expect(beamMetadata().sandbox.commandLimit).toEqual({ unknown: true, defaultMs: 30_000 });
  });
});
