import { runBrowserProviderTestSuite } from '@computesdk/test-utils';
import { embodyBrowser } from '../index';

runBrowserProviderTestSuite({
  name: 'embody-browser',
  provider: embodyBrowser({}),
  skipIntegration: !process.env.LT_USERNAME || !process.env.LT_ACCESS_KEY,
  // create() only mints a session ID: Embody allocates the browser when a
  // client opens the connect WebSocket and has no session API to read back.
  skipSessionReads: true,
});
