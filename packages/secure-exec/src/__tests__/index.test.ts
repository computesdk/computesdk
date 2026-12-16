import { runProviderTestSuite } from '@computesdk/test-utils';
import { secureExec } from '../index';

runProviderTestSuite({
  name: 'secure-exec',
  provider: secureExec({}),
  supportsFilesystem: true,
  // Needs the secure-exec V8 runtime binary for this platform; opt in with SECURE_EXEC_INTEGRATION=1.
  skipIntegration: process.env.SECURE_EXEC_INTEGRATION !== '1',
});
