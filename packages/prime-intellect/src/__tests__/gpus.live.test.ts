/**
 * Live GPU boot (Prime Intellect): costs real GPU minutes, so it runs only with
 * RUN_GPU_LIVE=1 and PRIME_API_KEY. Boots the cheapest GPU the adapter declares
 * (A100 80GB) as spot, which every account may use (on-demand is a beta), checks
 * with nvidia-smi that the card it declared is the card that booted, destroys the
 * box, and writes the result to a JSON file in the OS temp dir.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { primeIntellect, primeIntellectGpuAvailability } from '../index';

const run = process.env.RUN_GPU_LIVE === '1' && !!process.env.PRIME_API_KEY;

describe.skipIf(!run)('Prime Intellect GPU (live)', () => {
  it('boots the declared GPU', async () => {
    const availability = await primeIntellectGpuAvailability({}, { model: 'a100-80', spot: true });
    const provider = primeIntellect({});
    const started = Date.now();
    const sandbox = await provider.instances.create({ gpuClass: { model: 'a100-80', spot: true }, sizeClass: 'md', timeout: 600_000 });
    try {
      const result = await sandbox.runCommand('nvidia-smi --query-gpu=name,memory.total --format=csv,noheader');
      const artifact = {
        provider: 'Prime Intellect', at: new Date().toISOString(), bootMs: Date.now() - started, availability,
        declared: sandbox.gpuPlacement, nvidiaSmi: result.stdout.trim(), exitCode: result.exitCode,
      };
      const path = join(tmpdir(), `computesdk-gpu-live-prime-intellect-${Date.now()}.json`);
      writeFileSync(path, JSON.stringify(artifact, null, 2));
      console.log(`GPU live artifact: ${path}`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('A100');
    } finally {
      await sandbox.destroy();
    }
  }, 900_000);
});
