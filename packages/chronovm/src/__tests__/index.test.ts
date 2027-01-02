import { runProviderTestSuite } from '@computesdk/test-utils'
import { chronovm } from '../index'

runProviderTestSuite({
  name: 'chronovm',
  provider: chronovm({
    apiKey: process.env.CHRONOVM_API_KEY ?? 'test',
    baseUrl: process.env.CHRONOVM_BASE_URL ?? 'http://127.0.0.1:8825',
  }),
  supportsFilesystem: true,
  supportsGetUrl: true,
  supportsPauseResume: true,
  supportsSnapshots: true,
  timeout: 60_000,
  skipIntegration: !process.env.CHRONOVM_API_KEY,
})
