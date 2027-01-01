import { runProviderCrudTest } from '@computesdk/test-utils';
import { house } from '../index';

runProviderCrudTest({
  name: 'house',
  provider: house({}),
  skipIntegration: !process.env.HOUSE_TOKEN,
});
