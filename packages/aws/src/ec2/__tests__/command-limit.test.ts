import { describe, expect, it } from 'vitest';
import { ec2 } from '../index.js';
import { ec2Metadata } from '../metadata.js';

describe('ec2 commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = ec2({ region: 'us-east-2' } as never);
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 172_800_000, defaultMs: 3_600_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 172_800_000, defaultMs: 3_600_000 });
    expect(ec2Metadata().sandbox.commandLimit).toEqual({ maxMs: 172_800_000, defaultMs: 3_600_000 });
  });
});
