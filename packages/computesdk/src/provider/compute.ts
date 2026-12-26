/**
 * Direct Mode Compute API
 * 
 * Use this when you want to use providers directly without the gateway.
 * This is the "mother" talking directly to "children" providers.
 */

import type { Provider } from './types';
import { assertInstanceSizeSupported } from '../sizes';
import { assertGpuSupported } from '../gpus';
import { assertRegionSupported } from '../regions';

/**
 * Configuration for creating a compute instance with a provider
 */
export interface CreateComputeConfig<TInstance = any> {
  /** The provider instance to use */
  defaultProvider?: Provider<TInstance>;
  /** Legacy alias for defaultProvider */
  provider?: Provider<TInstance>;
}

/**
 * Compute API for direct provider usage
 */
export interface ComputeAPI<TInstance = any> {
  /** Instance management methods */
  instances: Provider<TInstance>['instances'];
  /** @deprecated Use `instances`. Always the same manager object. */
  sandbox: Provider<TInstance>['instances'];
  /** Get current configuration */
  getConfig(): CreateComputeConfig<TInstance> | null;
  /** Update configuration and return new compute instance */
  setConfig<TNewInstance = any>(config: CreateComputeConfig<TNewInstance>): ComputeAPI<TNewInstance>;
  /** Clear configuration */
  clearConfig(): void;
}

/**
 * Create a compute instance with a provider for direct mode
 * 
 * @example
 * ```typescript
 * import { createCompute } from '@computesdk/provider';
 * import { e2bProvider } from '@computesdk/e2b';
 * 
 * const provider = e2bProvider({ apiKey: 'your-key' });
 * const compute = createCompute({ defaultProvider: provider });
 * 
 * const instance = await compute.instances.create();
 * ```
 */
export function createCompute<TInstance = any>(
  config: CreateComputeConfig<TInstance>
): ComputeAPI<TInstance> {
  const provider = config.defaultProvider || config.provider;
  
  if (!provider) {
    throw new Error(
      'createCompute requires a provider for direct mode. ' +
      'Pass a provider via the defaultProvider or provider config property. ' +
      'For gateway mode, do not use createCompute; use the compute singleton from computesdk instead.'
    );
  }

  let currentConfig: CreateComputeConfig<TInstance> | null = config;

  // Guard custom providers too so explicit standard requests cannot disappear in their create method.
  const instances: Provider<TInstance>['instances'] = {
    create: async options => {
      assertInstanceSizeSupported(provider, options);
      assertGpuSupported(provider, options);
      assertRegionSupported(provider, options);
      return provider.instances.create(options);
    },
    getById: id => provider.instances.getById(id),
    list: () => provider.instances.list(),
    destroy: id => provider.instances.destroy(id),
    // Forward the optional capability members the provider declared;
    // rebuilding the manager by hand must not silently drop them.
    ...(provider.instances.pause !== undefined ? { pause: provider.instances.pause } : {}),
    ...(provider.instances.lifetime !== undefined ? { lifetime: provider.instances.lifetime } : {}),
    ...(typeof provider.instances.plan === 'function'
      ? {
          plan: async (options?: Parameters<NonNullable<Provider<TInstance>['instances']['plan']>>[0]) => {
            assertInstanceSizeSupported(provider, options);
            assertRegionSupported(provider, options);
            return provider.instances.plan!(options);
          },
        }
      : {}),
  };

  return {
    instances,
    sandbox: instances,
    
    getConfig() {
      return currentConfig;
    },
    
    setConfig<TNewInstance = any>(newConfig: CreateComputeConfig<TNewInstance>): ComputeAPI<TNewInstance> {
      return createCompute(newConfig);
    },
    
    clearConfig() {
      currentConfig = null;
    }
  };
}
