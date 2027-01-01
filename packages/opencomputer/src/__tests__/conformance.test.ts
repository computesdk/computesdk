import { runProviderTestSuite } from '@computesdk/test-utils';
import { opencomputer } from '../index';

runProviderTestSuite({
  name: 'opencomputer',
  provider: opencomputer({}),
  supportsFilesystem: true,
  supportsPauseResume: true,
  skipIntegration: !process.env.OPENCOMPUTER_API_KEY,
});
