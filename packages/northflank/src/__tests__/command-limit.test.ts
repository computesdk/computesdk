import { describe, expect, it } from 'vitest';
import { northflank } from '../index';

describe('northflank commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = northflank({ token: 'test', projectId: 'p' } as never);
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
  });
});
