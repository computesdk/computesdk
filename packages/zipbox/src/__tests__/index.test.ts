import { runProviderTestSuite } from '@computesdk/test-utils';
import { zipbox } from '../index';

runProviderTestSuite({
  name: 'zipbox',
  provider: zipbox({}),
  supportsFilesystem: true,
  supportsStreaming: true,
  supportsProcesses: true,
  // Ports 3000 and 3001 serve the box's IDE and desktop.
  ports: [8000, 8001],
  skipIntegration: !process.env.ZIPBOX_API_KEY,
});
