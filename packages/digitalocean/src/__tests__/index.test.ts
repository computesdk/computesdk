import { runProviderTestSuite } from '@computesdk/test-utils';
import { digitalocean } from '../index';

const provider = digitalocean({});

runProviderTestSuite({
  name: 'digitalocean',
  provider,
  supportsFilesystem: true,
  supportsGetUrl: false,
  // Declared when snapshot.capabilities / sandbox.pause are present (live-gated).
  supportsSnapshots: !!provider.snapshot?.capabilities,
  supportsPauseResume: !!provider.sandbox.pause,
  filesystemBasePath: '/workspace',
  skipIntegration: !process.env.DIGITALOCEAN_ACCESS_TOKEN,
  expectProcessRuntime: { streaming: 'native' },
});
