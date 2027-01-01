import { runProviderTestSuite } from '@computesdk/test-utils';
import { floo } from '../index';

// The live leg runs only with FLOO_API_KEY set, against api.getfloo.com (or FLOO_API_URL).
runProviderTestSuite({
  name: 'floo',
  provider: floo({}),
  supportsFilesystem: true,
  supportsSnapshots: true,
  skipIntegration: !process.env.FLOO_API_KEY,
  ports: [3000, 8080],
});
