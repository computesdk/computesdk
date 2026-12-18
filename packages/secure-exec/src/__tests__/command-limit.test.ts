import { describe, expect, it, vi } from 'vitest';

// The isolate is mocked: secure-exec loads a native V8 binding.
vi.mock('secure-exec', () => ({
  NodeRuntime: class {},
  createNodeDriver: (o: unknown) => o,
  createNodeRuntimeDriverFactory: (o: unknown) => o,
  createNodeV8Runtime: async () => ({}),
  createInMemoryFileSystem: () => ({ mkdir: async () => {} }),
  allowAllFs: {},
  allowAllChildProcess: {},
}));

import { secureExec } from '../index';

describe('secure-exec commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = secureExec({} as never);
    expect(provider.sandbox.commandLimit).toEqual({ unknown: true });
    expect(provider.instances.commandLimit).toEqual({ unknown: true });
  });
});
