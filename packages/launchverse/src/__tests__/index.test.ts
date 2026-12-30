import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { launchverse } from '../index';

runBrowserProviderTestSuite({
  name: 'launchverse',
  provider: launchverse({}),
  skipIntegration: !process.env.LAUNCHVERSE_API_KEY,
});
