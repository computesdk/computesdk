import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    'agentcore/index': 'src/agentcore/index.ts',
    'agentcore/metadata': 'src/agentcore/metadata.ts',
    'ec2/index': 'src/ec2/index.ts',
    'ec2/metadata': 'src/ec2/metadata.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  clean: true,
  sourcemap: true,
});
