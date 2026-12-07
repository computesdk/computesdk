import { runProviderTestSuite } from '@computesdk/test-utils';
import { digitalocean } from '../index';

runProviderTestSuite({
  name: 'digitalocean',
  provider: digitalocean({}),
  supportsFilesystem: true,
  supportsGetUrl: false,
  filesystemBasePath: '/workspace',
  skipIntegration: !process.env.DIGITALOCEAN_ACCESS_TOKEN,
  expectProcessRuntime: { streaming: 'native' },
});
