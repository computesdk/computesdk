import { runProviderTestSuite } from '@computesdk/test-utils';
import { kookabox } from '../index';

runProviderTestSuite({
  name: 'kookabox',
  provider: kookabox({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  shareSandbox: true,
  skipIntegration: !process.env.KOOKABOX_API_KEY,
});
