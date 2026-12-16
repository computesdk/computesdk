import { runProviderTestSuite } from '@computesdk/test-utils';
import { describe } from 'vitest';
import { canter } from '../index';

// The shared suite otherwise provisions a VM for each assertion. The isolated
// live test in test/live.mjs separately checks lookup and removal from the SDK.
const live = process.env.CANTER_LIVE_TEST === '1' || process.env.COMPUTESDK_REQUIRE_INTEGRATION === '1';
describe.skipIf(!live)('Canter live integration', () => {
  runProviderTestSuite({
    // The shared setup hook expires at 90 seconds. Request cleanup before
    // it exits if the VM is still booting.
    provider: canter({ readyTimeoutMs: 85_000 }),
    name: 'canter',
    shareSandbox: true,
    failFastOnCreateError: true,
    timeout: 60_000,
    filesystemBasePath: '/workspace',
    supportsFilesystem: true,
    supportsGetUrl: false,
    supportsStreaming: true,
    supportsProcesses: true,
    expectProcessRuntime: { streaming: 'native', processes: 'shell' },
  });
});
