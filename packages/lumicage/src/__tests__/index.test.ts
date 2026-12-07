import { runProviderTestSuite } from '@computesdk/test-utils';
import { lumicage } from '../index';

// The live leg runs only with LUMICAGE_API_KEY set, against lumicage.dev (or LUMICAGE_DOMAIN).
runProviderTestSuite({
  name: 'lumicage',
  provider: lumicage({}),
  supportsFilesystem: true,
  // envd streams output, takes stdin and kills: both are served natively.
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  // Pause keeps memory and the filesystem; snapshots capture the whole rootfs.
  supportsPauseResume: true,
  supportsSnapshots: true,
  skipIntegration: !process.env.LUMICAGE_API_KEY,
  ports: [3000, 8080],
});
