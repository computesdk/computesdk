import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/metadata.ts"],
  format: ["cjs", "esm"],
  dts: true,
  splitting: false,
  clean: true,
  sourcemap: true,
  treeshake: true,
});
