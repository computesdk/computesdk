import { runProviderTestSuite } from '@computesdk/test-utils';
import { anyscale } from '../index';
runProviderTestSuite({
  name: 'anyscale',
  provider: anyscale({}),
  supportsFilesystem: true,
  supportsGetUrl: false,
  supportsStreaming: true,
  expectProcessRuntime: { streaming: 'native' },
  skipIntegration: !process.env.ANYSCALE_SANDBOX_TOKEN || !process.env.ANYSCALE_SANDBOX_ENDPOINT,
});
