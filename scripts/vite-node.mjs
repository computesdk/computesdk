// Runs a TypeScript script with the vite-node that vitest ships, so scripts
// resolve ESM-only vendor SDKs the same way the tests do.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const vitestDir = dirname(require.resolve('vitest/package.json'));
const viteNode = join(dirname(require.resolve('vite-node/package.json', { paths: [vitestDir] })), 'vite-node.mjs');
const { status } = spawnSync(process.execPath, [viteNode, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(status ?? 1);
