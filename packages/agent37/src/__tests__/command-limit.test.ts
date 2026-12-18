import { describe, expect, it } from 'vitest';
import { agent37 } from '../index';
import { agent37Metadata } from '../metadata';

describe('agent37 commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = agent37({ apiKey: 'test' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 300_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 300_000 });
    expect(agent37Metadata().sandbox.commandLimit).toEqual({ maxMs: 300_000 });
  });
});
