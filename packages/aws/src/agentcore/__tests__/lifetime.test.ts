import { describe, expect, it } from 'vitest';
import { agentcore } from '../index';

describe('agentcore lifetime', () => {
  it('declares the 15 min default and the 8 h StartCodeInterpreterSession cap, not extendable', () => {
    expect(agentcore({ region: 'us-west-2' }).sandbox.lifetime).toEqual({
      defaultMs: 900_000,
      maxMs: 28_800_000,
      extendable: false,
    });
  });
});
