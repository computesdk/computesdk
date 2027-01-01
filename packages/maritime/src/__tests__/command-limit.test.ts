import { describe, expect, it } from 'vitest';
import { maritime } from '../index';

describe('maritime commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = maritime({ apiKey: 'mk_test' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 3_600_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 3_600_000 });
  });
});
