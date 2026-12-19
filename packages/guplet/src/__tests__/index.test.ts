import { runProviderTestSuite } from '@computesdk/test-utils';
import { guplet } from '../index';

runProviderTestSuite({
  name: 'guplet',
  // Leave room to exercise extendLifetime even on the 24-hour Dev plan.
  provider: guplet({ timeout: 600_000 }),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'shell' },
  supportsPauseResume: true,
  ports: [3000, 8080],
  shareSandbox: true,
  skipIntegration: !process.env.GUPLET_API_KEY,
});
