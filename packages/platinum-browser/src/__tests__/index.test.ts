import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { platinumBrowser } from '../index';

runBrowserProviderTestSuite({
  name: 'platinum-browser',
  provider: platinumBrowser({}),
  skipIntegration: !process.env.PLATINUM_API_KEY,
});
