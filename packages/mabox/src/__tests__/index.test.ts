import { runProviderTestSuite } from '@computesdk/test-utils'
import { mabox } from '../index'

const live = !!(process.env.MABOX_API_KEY || process.env.MABOX_CONTROL_API_TOKEN)

runProviderTestSuite({
  name: 'mabox',
  provider: mabox({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  ports: [3000, 8080],
  timeout: 120_000,
  skipIntegration: !live,
  supportsPauseResume: true,
  supportsSnapshots: true,
})
