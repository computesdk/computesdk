import { describe, expect, it } from 'vitest';
import { sandboxCli } from '../index';

describe('sandbox-cli commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = sandboxCli({ endpoint: 'http://localhost:1', token: 'test' } as never);
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 300_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 300_000 });
  });
});
