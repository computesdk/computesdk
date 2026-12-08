import { runProviderTestSuite } from '@computesdk/test-utils';
import { digitalocean } from '../index';

const provider = digitalocean({});

runProviderTestSuite({
  name: 'digitalocean',
  provider,
  supportsFilesystem: true,
  supportsGetUrl: true,
  // Not in DO defaults (8642/8080/9090/8000/9000) — mapped to Sandbox.create ingressPorts.
  ports: [3000],
  // Declared when snapshot.capabilities / sandbox.pause are present (live-gated).
  supportsSnapshots: !!provider.snapshot?.capabilities,
  supportsPauseResume: !!provider.sandbox.pause,
  filesystemBasePath: '/workspace',
  skipIntegration: !process.env.DIGITALOCEAN_ACCESS_TOKEN,
  expectProcessRuntime: { streaming: 'native' },
});
