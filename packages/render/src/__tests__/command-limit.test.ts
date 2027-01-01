import { describe, expect, it } from 'vitest';
import { render } from '../index';

describe('render commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = render({ apiKey: 'test' } as never);
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
  });
});
