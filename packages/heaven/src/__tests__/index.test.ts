import { runProviderTestSuite } from '@computesdk/test-utils';
import { live, testProvider } from './provider';

runProviderTestSuite({
  name: 'heaven',
  provider: testProvider(),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  // Live output comes from Heaven's streamed exec; background processes from the shell tier.
  expectProcessRuntime: { streaming: 'native', processes: 'shell' },
  skipIntegration: !live,
  timeout: 90_000,
});
