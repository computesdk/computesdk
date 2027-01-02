import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  // @zipbox/sdk is ESM-only (its exports have only an `import` condition), so a CommonJS `require` of it fails.
  // Bundling it keeps the CommonJS entry usable. The SDK loads undici at run time, which stays external: it is a
  // dependency of this package so the bundled SDK can still dial boxes directly.
  noExternal: ['@zipbox/sdk'],
})
