import { runProviderTestSuite } from '@computesdk/test-utils';
import { boxlite } from '../index';

runProviderTestSuite({
  name: 'boxlite',
  provider: boxlite({}),
  supportsFilesystem: true,
  supportsStreaming: false,
  supportsProcesses: false,
  skipIntegration: !process.env.BOXLITE_API_KEY,
});
