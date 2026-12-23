import { runProviderTestSuite } from '@computesdk/test-utils';
import { tuist } from '../index';

const skipIntegration = !process.env.TUIST_TOKEN || !process.env.TUIST_ACCOUNT_HANDLE;

runProviderTestSuite({
  name: 'tuist',
  provider: tuist({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  supportsGetUrl: true,
  skipIntegration,
});
