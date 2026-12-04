import { runProviderTestSuite } from '@computesdk/test-utils';
import { instabox } from '../index';

runProviderTestSuite({
  name: 'instabox',
  provider: instabox({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  skipIntegration: !process.env.INSTABOX_API_KEY,
});
