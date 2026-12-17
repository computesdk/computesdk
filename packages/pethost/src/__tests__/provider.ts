import { randomBytes } from 'node:crypto';
import { pethost } from '../index';
import type { PethostConfig, PethostProvider } from '../index';

/** Live tests run only with a token; their sandboxes are SMALL and deleted after 10 idle minutes at most. */
export const live = !!process.env.PETHOST_TOKEN;

/** Names test sandboxes, so leftovers in a shared workspace are easy to find (PETHOST_TEST_PREFIX). */
export function testName(): string {
  return `${process.env.PETHOST_TEST_PREFIX ?? 'csdk-test-'}${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

export function testProvider(config: PethostConfig = {}): PethostProvider {
  const provider = pethost({ size: 'SMALL', idleTimeout: 600_000, ...config });
  const create = provider.instances.create.bind(provider.instances);
  const instances = new Proxy(provider.instances, {
    get(target, key) {
      if (key === 'create') return (options?: Record<string, unknown>) => create({ name: testName(), ...options });
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...provider, instances, sandbox: instances };
}
