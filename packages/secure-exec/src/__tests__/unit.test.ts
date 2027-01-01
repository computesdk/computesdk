import { describe, it, expect, vi } from 'vitest';

// The isolate is mocked: secure-exec loads a native V8 binding.
vi.mock('secure-exec', () => {
  class NodeRuntime {
    constructor(_opts: unknown) {}
  }
  return {
    NodeRuntime,
    createNodeDriver: (o: unknown) => o,
    createNodeRuntimeDriverFactory: (o: unknown) => o,
    createNodeV8Runtime: async () => ({}),
    createInMemoryFileSystem: () => ({ mkdir: async () => {} }),
    allowAllFs: {},
    allowAllChildProcess: {},
  };
});

import { secureExec } from '../index';

describe('secure-exec lifetime', () => {
  it('declares an unbounded lifetime (a local isolate) and reports no lifetime', async () => {
    const provider = secureExec({});
    expect(provider.sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
    const sandbox = await provider.sandbox.create({ timeout: 72 * 3_600_000 });
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });
});
