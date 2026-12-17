import { runProviderTestSuite } from '@computesdk/test-utils';
import { daytonaV0 } from '../index';

const live = !!process.env.DAYTONA_API_KEY;

runProviderTestSuite({
  name: 'daytona-v0',
  provider: daytonaV0({}),
  supportsFilesystem: true,
  // Streaming and processes ride the framework's shell tier over executeCommand.
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: live ? { streaming: 'shell', processes: 'shell' } : undefined,
  skipIntegration: !live,
  failFastOnCreateError: true,
  shareSandbox: true,
  skipLifecycle: process.env.COMPUTESDK_SKIP_SLOW_LIFECYCLE === '1',
  supportsPauseResume: true,
  supportsSnapshots: true,
  // Filesystem snapshots take ~5-8 minutes to become active.
  lifecycleTimeout: 1200000,
  timeout: 120000,
  ports: [3000, 8080],
});
