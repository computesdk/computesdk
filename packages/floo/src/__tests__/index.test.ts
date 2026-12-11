import { runProviderTestSuite } from '@computesdk/test-utils';
import { floo } from '../index';

runProviderTestSuite({
  name: 'floo',
  provider: floo({ ports: [3000, 8080] }),
  supportsFilesystem: true,
  skipIntegration: !(process.env.FLOO_KEY || process.env.FLOO_API_KEY),
  ports: [3000, 8080],
});
