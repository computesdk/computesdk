import { describe, expect, it } from 'vitest';
import { buildpulse } from '../index';

describe('buildpulse commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = buildpulse({ apiKey: 'bp_test', baseUrl: 'https://api.example' });
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 600_000, defaultMs: 300_000 });
    expect(provider.instances.commandLimit).toEqual({ maxMs: 600_000, defaultMs: 300_000 });
  });
});
