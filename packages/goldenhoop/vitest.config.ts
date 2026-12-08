import { defineConfig } from 'vitest/config';

const live = process.env.GOLDENHOOP_RUN_INTEGRATION === '1' ||
  process.env.COMPUTESDK_REQUIRE_INTEGRATION === '1';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // The shared suite assumes detached execution and a working directory outside the workspace.
    testNamePattern: live
      ? /^(?!.*goldenhoop conformance .*should (execute background commands|run commands in the requested cwd))/
      : undefined,
  },
});
