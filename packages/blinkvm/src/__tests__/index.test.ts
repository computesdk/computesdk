import { runProviderTestSuite } from '@computesdk/test-utils';
import { blinkvm } from '../index';

const live = Boolean(process.env.BLINK_SANDBOX_API_KEY || process.env.BLINKVM_API_KEY);

runProviderTestSuite({
  name: 'blinkvm',
  provider: blinkvm(live ? {} : { apiKey: 'odr_test' }),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  ports: [3000, 8080],
  timeout: 120_000,
  skipIntegration: !live,
});
