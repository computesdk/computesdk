import { runProviderTestSuite } from '@computesdk/test-utils';
import { langsmith } from '../index';

const live = !!process.env.LANGSMITH_API_KEY;

runProviderTestSuite({
  name: 'langsmith',
  provider: langsmith({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: live ? { streaming: 'native', processes: 'shell' } : undefined,
  ports: [3000],
  timeout: 120_000,
  skipIntegration: !live,
});
