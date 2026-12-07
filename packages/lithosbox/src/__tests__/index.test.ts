import { runProviderTestSuite } from '@computesdk/test-utils'
import { lithosbox } from '../index'

runProviderTestSuite({
  name: 'lithosbox',
  provider: lithosbox({}),
  supportsFilesystem: true,
  skipIntegration: !process.env.LITHOSBOX_API_KEY,
})
