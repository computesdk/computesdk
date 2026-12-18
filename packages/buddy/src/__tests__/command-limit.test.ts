import { describe, expect, it } from 'vitest';
import { buddy } from '../index';
import { buddyMetadata } from '../metadata';

describe('buddy commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = buddy({ token: 't', workspace: 'w', project: 'p' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 5_400_000, defaultMs: 60_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 5_400_000, defaultMs: 60_000 });
    expect(buddyMetadata().sandbox.commandLimit).toEqual({ maxMs: 5_400_000, defaultMs: 60_000 });
  });
});
