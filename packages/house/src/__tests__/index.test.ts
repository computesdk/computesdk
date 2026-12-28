import { runProviderTestSuite } from '@computesdk/test-utils';
import { house } from '../index';

runProviderTestSuite({
  name: 'house',
  provider: house({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  supportsProcesses: true,
  timeout: 120_000,
  ports: [3000],
  skipIntegration: !process.env.HOUSE_TOKEN,
});
