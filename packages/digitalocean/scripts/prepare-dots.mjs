#!/usr/bin/env node
/**
 * Monorepo / build helper only. The feat/sandbox-sdk tarball ships TypeScript for
 * `@digitalocean/dots/sandbox` but package exports point at `.js`. Emit those
 * files so typecheck and tsup (which bundles dots into dist) can resolve them.
 * Published consumers do not need this — dots is bundled into `dist/`.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let dotsRoot;
try {
  dotsRoot = dirname(require.resolve('@digitalocean/dots/package.json'));
} catch {
  process.exit(0);
}

const sandboxJs = join(dotsRoot, 'src/dots/sandbox/index.js');
if (existsSync(sandboxJs)) process.exit(0);

const tsconfigPath = join(dotsRoot, 'tsconfig.computesdk-emit.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'es2020',
        lib: ['es2020'],
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        types: ['node'],
        resolveJsonModule: true,
        skipLibCheck: true,
        esModuleInterop: true,
        declaration: false,
        sourceMap: false,
        rootDir: '.',
        outDir: '.',
      },
      include: [
        'src/dots/sandbox/**/*.ts',
        'src/dots/**/*.ts',
        'src/models/**/*.ts',
        'src/streaming/**/*.ts',
        'src/*.ts',
        'index.ts',
      ],
      exclude: ['node_modules', 'tests', 'examples', 'docs', '**/*.test.ts'],
    },
    null,
    2,
  ),
);

const tsc = join(dirname(fileURLToPath(import.meta.url)), '../../../node_modules/typescript/bin/tsc');
const result = spawnSync(process.execPath, [existsSync(tsc) ? tsc : require.resolve('typescript/bin/tsc'), '-p', tsconfigPath], {
  cwd: dotsRoot,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
