import { runProviderTestSuite } from '@computesdk/test-utils';
import { deno } from '../index';

runProviderTestSuite({
  name: 'deno',
  provider: deno({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  // `spawn` runs detached processes; the shell tier is not needed.
  supportsProcesses: false,
  // The provider publishes a port on a public HTTPS URL.
  ports: [3000, 8080],
  skipIntegration: !process.env.DENO_DEPLOY_TOKEN,
});
