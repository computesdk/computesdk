import { runProviderTestSuite } from '@computesdk/test-utils';
import { everstack } from '../index';

runProviderTestSuite({
  name: 'everstack',
  provider: everstack({}),
  supportsFilesystem: true,
  supportsStreaming: false,
  supportsProcesses: true,
  supportsGetUrl: true,
  skipIntegration: !process.env.EVERSTACK_API_KEY || !process.env.EVERSTACK_BASE_URL,
});
