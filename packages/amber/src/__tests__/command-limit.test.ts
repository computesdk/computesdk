import { describe, expect, it } from 'vitest';
import { amber } from '../index';
import { amberMetadata } from '../metadata';

describe('amber commandLimit', () => {
  it('declares how long one foreground command can run, matching ./metadata', () => {
    const provider = amber({ apiKey: 'k' });
    expect(provider.sandbox.commandLimit).toEqual({ unbounded: true });
    expect(provider.instances.commandLimit).toEqual({ unbounded: true });
    expect(amberMetadata().sandbox.commandLimit).toEqual({ unbounded: true });
  });
});
