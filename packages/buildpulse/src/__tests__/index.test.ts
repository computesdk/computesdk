import { runProviderTestSuite } from '@computesdk/test-utils';
import { buildpulse } from '../index';

runProviderTestSuite({
  name: 'buildpulse',
  provider: buildpulse({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  timeout: 120_000,
  skipIntegration: !process.env.BUILDPULSE_API_KEY,
});
