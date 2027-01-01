import { describe, expect, it } from 'vitest';
import { archil } from '../index';
import { archilMetadata } from '../metadata';

describe('archil commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = archil({ apiKey: 'test', region: 'aws-us-east-1' });
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
    expect(archilMetadata().sandbox.commandLimit).toEqual({ unknown: true });
  });
});
