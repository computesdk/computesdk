import { runProviderTestSuite } from '@computesdk/test-utils';
import { gmi } from '../index';

runProviderTestSuite({
  name: 'gmi',
  // Reads GMI_SANDBOX_API_KEY, GMI_SANDBOX_TEMPLATE_ID and (optionally) GMI_SANDBOX_IDC_NAME.
  provider: gmi({}),
  supportsFilesystem: true,
  // Ports are served at https://{port}-{sandbox_key}.{domain}.
  supportsGetUrl: true,
  // Pause keeps memory and running processes; resume continues them.
  supportsPauseResume: true,
  skipIntegration: !process.env.GMI_SANDBOX_API_KEY || !process.env.GMI_SANDBOX_TEMPLATE_ID,
});
