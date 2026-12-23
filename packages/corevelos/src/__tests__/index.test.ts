import { runProviderTestSuite } from '@computesdk/test-utils';
import { corevelos } from '../index';

const provider = corevelos({
  apiKey: process.env.COREVELOS_API_KEY,
  apiBaseUrl: process.env.COREVELOS_API_URL,
});

// Keep live conformance runs bounded in lifetime and labeled for easy cleanup.
// Omit sizeClass here so default creates use Corevelos's default 1 vCPU / 2 GiB
// warm pool and snapshot restores ({ snapshotId }) do not conflict with sizeClass.
const create = provider.instances.create.bind(provider.instances);
provider.instances.create = (options) =>
  create({
    ...(options?.minLifetimeMs === undefined ? { timeout: 10 * 60_000 } : {}),
    metadata: { created_by: 'computesdk-conformance' },
    ...options,
  });

runProviderTestSuite({
  name: 'corevelos',
  provider,
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: { streaming: 'native', processes: 'native' },
  skipIntegration: !process.env.COREVELOS_API_KEY,
});
