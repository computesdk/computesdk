import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { tinyfish } from '../index';

runBrowserProviderTestSuite({
  name: 'tinyfish',
  provider: tinyfish({}),
  skipIntegration: !process.env.TINYFISH_API_KEY,
});
