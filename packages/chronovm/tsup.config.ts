import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/metadata.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
})
