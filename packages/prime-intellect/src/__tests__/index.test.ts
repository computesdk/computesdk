import { runProviderTestSuite } from '@computesdk/test-utils';
import { primeIntellect } from '../index';

runProviderTestSuite({
  name: 'prime-intellect',
  provider: primeIntellect({
    apiKey: process.env.PRIME_API_KEY,
    teamId: process.env.PRIME_TEAM_ID,
  }),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsPauseResume: true,
  shareSandbox: true,
  skipIntegration: !process.env.PRIME_API_KEY,
});
