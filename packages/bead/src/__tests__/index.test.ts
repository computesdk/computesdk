import { runProviderTestSuite } from '@computesdk/test-utils';
import { bead } from '../index';

// The live leg runs only with BEAD_API_KEY set, against api.bead.run.
runProviderTestSuite({
  name: 'bead',
  provider: bead({}),
  supportsFilesystem: true,
  // envd streams output; process handles are not wired in this adapter yet.
  supportsStreaming: true,
  expectProcessRuntime: { streaming: 'native' },
  // Pause keeps memory and the filesystem; snapshots capture disk and memory.
  supportsPauseResume: true,
  supportsSnapshots: true,
  skipIntegration: !process.env.BEAD_API_KEY,
});
