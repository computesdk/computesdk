import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { serpbit } from '../index';

runBrowserProviderTestSuite({
  name: 'serpbit',
  provider: serpbit({}),
  skipIntegration: !process.env.SERPBIT_API_KEY,
});
