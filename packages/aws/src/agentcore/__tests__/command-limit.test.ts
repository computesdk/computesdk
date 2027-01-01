import { describe, expect, it } from 'vitest';
import { agentcore } from '../index.js';
import { agentcoreMetadata } from '../metadata.js';

describe('agentcore commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = agentcore({ region: 'us-west-2' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 900_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 900_000 });
    expect(agentcoreMetadata().sandbox.commandLimit).toEqual({ maxMs: 900_000 });
  });
});
