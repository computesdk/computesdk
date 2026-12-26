import { runProviderTestSuite } from '@computesdk/test-utils'
import { pandastack } from '../index'

const live = !!process.env.PANDASTACK_API_KEY

runProviderTestSuite({
  name: 'pandastack',
  provider: pandastack({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsStreaming: true,
  supportsProcesses: true,
  expectProcessRuntime: live ? { streaming: 'native', processes: 'shell' } : undefined,
  ports: [3000, 8080],
  timeout: 120_000,
  skipIntegration: !live,
  supportsPauseResume: true,
  supportsSnapshots: true,
})
