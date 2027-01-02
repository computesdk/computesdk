import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { index: 'src/index.ts', 'kedge-worker': 'src/worker.ts' },
  shims: true,
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
})
