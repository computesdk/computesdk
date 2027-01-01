import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { browserwasp } from '../index';

runBrowserProviderTestSuite({
  name: 'browserwasp',
  provider: browserwasp({}),
  skipIntegration: !process.env.BROWSERWASP_API_KEY,
});
