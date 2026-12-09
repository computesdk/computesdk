import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  // @digitalocean/dots is consumed from a GitHub tarball that ships TypeScript
  // only. Bundle it so `npm install @computesdk/digitalocean` works without a
  // postinstall compile step (and so CJS consumers get a usable require()).
  // Public types intentionally do not reference dots (see DigitalOceanProvider).
  noExternal: ['@digitalocean/dots'],
  esbuildOptions(options, context) {
    if (context.format === 'esm') {
      options.banner = {
        js: [
          "import { createRequire as __createRequire } from 'node:module';",
          'const require = __createRequire(import.meta.url);',
        ].join('\n'),
      }
    }
  },
})
