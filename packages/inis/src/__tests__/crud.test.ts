import { runProviderCrudTest } from '@computesdk/test-utils';
import { inis } from '../index';

runProviderCrudTest({
  name: 'inis',
  provider: inis({}),
  skipIntegration: !process.env.INIS_API_KEY,
});
