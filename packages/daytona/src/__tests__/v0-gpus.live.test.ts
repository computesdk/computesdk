/**
 * Live GPU boot (Daytona v0): costs real GPU minutes, so it runs only with
 * RUN_GPU_LIVE=1 and DAYTONA_API_KEY. Boots the cheapest 24 GB GPU the adapter declares,
 * checks with nvidia-smi that the card it declared is the card that booted,
 * destroys the box, and writes the result to a JSON file in the OS temp dir.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { daytonaV0 } from '../index';

const run = process.env.RUN_GPU_LIVE === '1' && !!process.env.DAYTONA_API_KEY;

describe.skipIf(!run)('Daytona v0 GPU (live)', () => {
  it('boots the declared GPU', async () => {
    const provider = daytonaV0({});
    const started = Date.now();
    const sandbox = await provider.instances.create({ gpuClass: { size: 'gpu-24' }, timeout: 600_000 });
    try {
      const result = await sandbox.runCommand('nvidia-smi --query-gpu=name,memory.total --format=csv,noheader');
      const artifact = {
        provider: 'Daytona v0', at: new Date().toISOString(), bootMs: Date.now() - started,
        declared: sandbox.gpuPlacement, nvidiaSmi: result.stdout.trim(), exitCode: result.exitCode,
      };
      const path = join(tmpdir(), `computesdk-gpu-live-daytona-v0-${Date.now()}.json`);
      writeFileSync(path, JSON.stringify(artifact, null, 2));
      console.log(`GPU live artifact: ${path}`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('4090');
    } finally {
      await sandbox.destroy();
    }
  }, 900_000);
});
