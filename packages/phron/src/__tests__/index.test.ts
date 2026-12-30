import { runProviderTestSuite } from '@computesdk/test-utils';
import { phron } from '../index';

// The live leg runs only with PHRON_API_KEY set, against phronsandbox.com (or PHRON_DOMAIN).
runProviderTestSuite({
  name: 'phron',
  provider: phron({}),
  supportsFilesystem: true,
  // envd streams output, takes stdin and kills: both are served natively.
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  supportsPauseResume: true,
  skipIntegration: !process.env.PHRON_API_KEY,
  ports: [3000, 8080],
  timeout: 120_000,
});
