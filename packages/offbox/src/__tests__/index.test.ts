import { runProviderTestSuite } from '@computesdk/test-utils'
import { offbox } from '../index'

const live = !!(process.env.OFFBOX_API_KEY || process.env.OFFBOX_TOKEN)

runProviderTestSuite({
  name: 'offbox',
  provider: offbox({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  expectProcessRuntime: live ? { streaming: 'native' } : undefined,
  ports: [3000, 8080],
  timeout: 120_000,
  skipIntegration: !live,
  supportsPauseResume: true,
  supportsSnapshots: true,
})
