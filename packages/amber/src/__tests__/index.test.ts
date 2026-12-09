import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runProviderTestSuite } from '@computesdk/test-utils';

import { amber } from '../index.js';

runProviderTestSuite({
  name: 'amber',
  provider: amber({}),
  supportsFilesystem: true,
  supportsGetUrl: false,
  supportsStreaming: false,
  supportsProcesses: false,
  skipIntegration: !process.env.AMBER_API_KEY && !existsSync(join(homedir(), '.amber', 'key')),
  timeout: 120_000,
});
