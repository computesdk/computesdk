import { describe, expect, it } from 'vitest';
import { floo } from '../index';

describe('floo standard sizes', () => {
  const sizes = floo({ apiKey: 'k' }).sizes!;

  it('runs xl on floo xlarge', () => {
    expect(sizes.resolve('xl')).toMatchObject({ status: 'supported', nativeOptions: { cpu: 8, memoryMiB: 16384 } });
  });

  it('refuses classes no floo size fits: RAM short of the floor, or vCPU outside the class', () => {
    for (const c of ['xs', 'sm', 'md', 'lg', '2xl'] as const) expect(sizes.resolve(c).status).toBe('unsupported');
  });
});
