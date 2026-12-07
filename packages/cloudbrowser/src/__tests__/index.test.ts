import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { cloudbrowser } from '../index';

runBrowserProviderTestSuite({
  name: 'cloudbrowser',
  provider: cloudbrowser({}),
  skipIntegration: !process.env.CLOUDBROWSER_API_KEY,
});
