import { runProviderTestSuite } from '@computesdk/test-utils';
import { digitalocean } from '../index';

const provider = digitalocean({});

runProviderTestSuite({
  name: 'digitalocean',
  provider,
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  // 3000 is not in DO defaults — mapped to Sandbox.create ingressPorts.
  // 8080 exercises the default-port / wss path.
  ports: [3000, 8080],
  supportsSnapshots: true,
  supportsPauseResume: true,
  filesystemBasePath: '/workspace',
  skipIntegration: !process.env.DIGITALOCEAN_ACCESS_TOKEN,
  expectProcessRuntime: { streaming: 'native' },
});
