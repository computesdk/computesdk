#!/usr/bin/env node
/**
 * Local Burst-TTI / FS-API smoke against the live DigitalOcean Sandbox API.
 *
 *   DIGITALOCEAN_ACCESS_TOKEN=... node packages/digitalocean/scripts/smoke-tti.mjs
 *
 * Optional: DIGITALOCEAN_API_URL, SMOKE_ITERS (default 3).
 */
import { digitalocean } from '../dist/index.mjs';
import { Sandbox } from '@digitalocean/dots/sandbox';

const iters = Number(process.env.SMOKE_ITERS || 3);
const token = process.env.DIGITALOCEAN_ACCESS_TOKEN;
if (!token) {
  console.error('Set DIGITALOCEAN_ACCESS_TOKEN to run the smoke.');
  process.exit(1);
}

const provider = digitalocean({
  token,
  apiUrl: process.env.DIGITALOCEAN_API_URL,
});

function pct(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

const ttiTotals = [];
const createMs = [];
const execMs = [];
const writeMs = [];
const readMs = [];
const deleteMs = [];

console.log(`Running ${iters} iterations…`);

for (let i = 0; i < iters; i++) {
  const tCreate0 = performance.now();
  const sandbox = await provider.instances.create();
  const cMs = performance.now() - tCreate0;
  createMs.push(cMs);

  try {
    const tExec0 = performance.now();
    const result = await sandbox.runCommand('node -v');
    const eMs = performance.now() - tExec0;
    execMs.push(eMs);
    ttiTotals.push(cMs + eMs);
    if (result.exitCode !== 0) {
      throw new Error(`node -v failed: ${result.stderr || result.stdout}`);
    }

    const path = `/workspace/csdk-smoke-${i}.txt`;
    const payload = `smoke-${i}-${Date.now()}`;
    const tW0 = performance.now();
    await sandbox.filesystem.writeFile(path, payload);
    writeMs.push(performance.now() - tW0);

    const tR0 = performance.now();
    const roundTrip = await sandbox.filesystem.readFile(path);
    readMs.push(performance.now() - tR0);
    if (roundTrip !== payload) throw new Error('FS round-trip mismatch');

    const tD0 = performance.now();
    await sandbox.filesystem.remove(path);
    deleteMs.push(performance.now() - tD0);

    console.log(
      `  #${i + 1} create=${cMs.toFixed(0)}ms exec=${eMs.toFixed(0)}ms tti=${(cMs + eMs).toFixed(0)}ms ` +
        `write=${writeMs.at(-1).toFixed(0)}ms read=${readMs.at(-1).toFixed(0)}ms`,
    );
  } finally {
    await sandbox.destroy();
  }
}

// One raw-SDK create/exec for adapter overhead comparison
const raw0 = performance.now();
await using raw = await Sandbox.create({
  token,
  apiUrl: process.env.DIGITALOCEAN_API_URL,
});
const rawCreate = performance.now() - raw0;
const rawE0 = performance.now();
await raw.exec('node -v');
const rawExec = performance.now() - rawE0;

console.log('\nProvider p50/p95 (ms)');
console.log(
  `  ttiMs     ${pct(ttiTotals, 50).toFixed(0)} / ${pct(ttiTotals, 95).toFixed(0)}`,
);
console.log(
  `  createMs  ${pct(createMs, 50).toFixed(0)} / ${pct(createMs, 95).toFixed(0)}`,
);
console.log(
  `  execMs    ${pct(execMs, 50).toFixed(0)} / ${pct(execMs, 95).toFixed(0)}`,
);
console.log(
  `  writeMs   ${pct(writeMs, 50).toFixed(0)} / ${pct(writeMs, 95).toFixed(0)}`,
);
console.log(
  `  readMs    ${pct(readMs, 50).toFixed(0)} / ${pct(readMs, 95).toFixed(0)}`,
);
console.log(
  `  deleteMs  ${pct(deleteMs, 50).toFixed(0)} / ${pct(deleteMs, 95).toFixed(0)}`,
);
console.log(`\nRaw SDK sample: create=${rawCreate.toFixed(0)}ms exec=${rawExec.toFixed(0)}ms`);
console.log(
  `Adapter overhead estimate (p50 create−raw): ${(pct(createMs, 50) - rawCreate).toFixed(0)}ms`,
);
