import { runProviderTestSuite } from '@computesdk/test-utils';
import { bead } from '../index';

// The live leg runs only with BEAD_API_KEY set, against api.bead.run.
runProviderTestSuite({
  name: 'bead',
  provider: bead({}),
  supportsFilesystem: true,
  supportsPauseResume: true,
  skipIntegration: !process.env.BEAD_API_KEY,
});
