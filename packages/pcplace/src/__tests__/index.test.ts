import { runProviderTestSuite } from '@computesdk/test-utils';
import { pcplace } from '../index';

runProviderTestSuite({
  name: 'pcplace',
  provider: pcplace({ size: '1gb' }),
  supportsFilesystem: true,
  // Every port is public at https://<port>-<name>.on.pc.place.
  supportsGetUrl: true,
  // Pause keeps the PC's memory and disk; start brings it back where it was.
  supportsPauseResume: true,
  skipIntegration: !process.env.PCPLACE_API_KEY,
});
