import { runProviderCrudTest } from '@computesdk/test-utils'
import { lithosbox } from '../index'

runProviderCrudTest({
  name: 'lithosbox',
  provider: lithosbox({}),
  skipIntegration: !process.env.LITHOSBOX_API_KEY,
})
