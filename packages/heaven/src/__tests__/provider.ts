import { heaven } from '../index';
import type { HeavenConfig } from '../index';

/** Live tests run only with a key (HEAVEN_API_KEY, and HEAVEN_POOL when the key reaches several pools). */
export const live = !!process.env.HEAVEN_API_KEY;

export function testProvider(config: HeavenConfig = {}) {
  return heaven(config);
}
