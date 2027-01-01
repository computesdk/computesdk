import { describe, expect, it } from 'vitest';
import { lizard } from './index';

describe('lizard commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = lizard({ apiKey: 'test', projectId: 'p' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 300_000, defaultMs: 60_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 300_000, defaultMs: 60_000 });
  });
});
