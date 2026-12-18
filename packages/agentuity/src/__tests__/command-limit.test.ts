import { describe, expect, it } from 'vitest';
import { agentuity } from '../index';

describe('agentuity commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = agentuity({ apiKey: 'key', baseURL: 'https://agentuity.test' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 120_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 120_000 });
  });
});
