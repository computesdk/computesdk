import { runProviderTestSuite } from '@computesdk/test-utils';
import { nodus } from '../index';

runProviderTestSuite({
  name: 'nodus',
  provider: nodus({}),
  supportsFilesystem: true,
  // envd streams output, takes stdin and kills: both are served natively, as on E2B.
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  // Pause keeps memory and the filesystem; snapshots capture the rootfs and memory and boot new sandboxes.
  supportsPauseResume: true,
  supportsSnapshots: true,
  skipIntegration: !process.env.NODUS_API_KEY,
  ports: [3000, 8080],
});
