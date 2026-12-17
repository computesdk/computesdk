import { describe, expect, it } from 'vitest';
import { boat } from '../index';
import { boatMetadata } from '../metadata';

describe('boat commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = boat({});
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
    expect(boatMetadata().sandbox.commandLimit).toEqual({ unknown: true });
  });
});
