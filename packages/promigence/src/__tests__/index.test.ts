import { runProviderTestSuite } from '@computesdk/test-utils';
import { promigence } from '../index';

runProviderTestSuite({
  name: 'promigence',
  provider: promigence({}), // PROMIGENCE_API_KEY (and PROMIGENCE_SPEND_CAP) from the environment
  supportsFilesystem: true,
  ports: [3000, 8080], // getUrl() mints a preview URL with ports.expose
  supportsStreaming: true, // onStdout / onStderr are served by the provider itself
  supportsPauseResume: true,
  supportsSnapshots: true,
  skipIntegration: !process.env.PROMIGENCE_API_KEY,
});
