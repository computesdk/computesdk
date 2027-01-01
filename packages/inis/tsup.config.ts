import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  // @inis-run/sdk is ESM-only. Bundling it keeps the CommonJS entry usable.
  // Its `ws` dependency is CommonJS and stays external (it is a dependency here).
  noExternal: ['@inis-run/sdk'],
})
