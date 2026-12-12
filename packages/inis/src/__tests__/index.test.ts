import { runProviderTestSuite } from '@computesdk/test-utils';
import { inis } from '../index';

runProviderTestSuite({
  name: 'inis',
  provider: inis({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  supportsPauseResume: true,
  supportsSnapshots: true,
  expectProcessRuntime: { streaming: 'native', processes: 'shell' },
  skipIntegration: !process.env.INIS_API_KEY,
});
