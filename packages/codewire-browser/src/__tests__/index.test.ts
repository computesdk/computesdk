import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { codewireBrowser } from '../index';

runBrowserProviderTestSuite({
  name: 'codewire-browser',
  provider: codewireBrowser({}),
  skipIntegration: !process.env.CODEWIRE_API_KEY,
});
