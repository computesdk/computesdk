import { runProviderTestSuite } from '@computesdk/test-utils';
import { munito } from '../index';

runProviderTestSuite({
  name: 'munito',
  provider: munito({
    apiKey: process.env.MUNITO_API_KEY,
    baseUrl: process.env.MUNITO_BASE_URL,
  }),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  supportsProcesses: true,
  supportsPauseResume: true,
  expectProcessRuntime: { streaming: 'native', processes: 'shell' },
  shareSandbox: true,
  skipIntegration: !process.env.MUNITO_API_KEY,
});
