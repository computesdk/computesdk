import { describe, expect, it } from 'vitest';
import { runProviderTestSuite } from '@computesdk/test-utils';
import { getrollouts } from '../index';

runProviderTestSuite({
  name: 'getrollouts',
  provider: getrollouts({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  skipIntegration: !process.env.GETROLLOUTS_API_KEY,
  supportsPauseResume: true,
});

describe('getrollouts lifecycle capabilities', () => {
  it('declares pause/resume with memory', () => {
    expect(getrollouts({}).sandbox.pause).toEqual({ memory: true });
  });
});
