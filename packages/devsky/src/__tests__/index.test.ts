import { runProviderTestSuite } from '@computesdk/test-utils';
import { devsky } from '../index';

runProviderTestSuite({
  name: 'devsky',
  provider: devsky({ apiKey: 'dv_sk_test' }),
  supportsFilesystem: true,
  supportsStreaming: false,
  supportsProcesses: false,
  supportsGetUrl: false,
  skipIntegration: !process.env.DEVSKY_API_KEY,
});
