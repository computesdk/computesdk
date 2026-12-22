/**
 * Provider detection and management for workbench
 */

import type { ProviderStatus } from './types.js';
import { c } from './output.js';

const SHARED_PROVIDER_NAMES = [
  'e2b',
  'daytona',
  'modal',
  'runloop',
  'vercel',
  'cloudflare',
  'beam',
  'just-bash',
  'cloud-run',
  'codesandbox',
  'blaxel',
  'namespace',
  'hopx',
  'isorun',
  'sprites',
  'agentuity',
  'freestyle',
  'secure-exec',
  'upstash',
  'k8s',
  'northflank',
  'collimate',
  'lelantos',
  'luxor',
  'tenki',
  'microsandbox',
  'novita',
  'boat',
] as const;

type SharedProviderName = typeof SHARED_PROVIDER_NAMES[number];

const SHARED_PROVIDER_AUTH: Record<SharedProviderName, readonly (readonly string[])[]> = {
  e2b: [['E2B_API_KEY']],
  novita: [['NOVITA_API_KEY']],
  boat: [['BOAT_API_KEY']],
  daytona: [['DAYTONA_API_KEY']],
  modal: [['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET']],
  runloop: [['RUNLOOP_API_KEY']],
  vercel: [
    ['VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'],
    ['VERCEL_OIDC_TOKEN'],
  ],
  cloudflare: [
    ['CLOUDFLARE_SANDBOX_URL', 'CLOUDFLARE_SANDBOX_API_KEY'],
    ['CLOUDFLARE_SANDBOX_URL', 'CLOUDFLARE_SANDBOX_SECRET'],
  ],
  'cloud-run': [[]],
  beam: [['BEAM_TOKEN', 'BEAM_WORKSPACE_ID']],
  'just-bash': [[]],
  codesandbox: [['CSB_API_KEY']],
  blaxel: [['BL_API_KEY', 'BL_WORKSPACE']],
  namespace: [['NSC_TOKEN'], ['NSC_TOKEN_FILE']],
  hopx: [['HOPX_API_KEY']],
  isorun: [['ISORUN_API_KEY']],
  sprites: [['SPRITES_TOKEN']],
  agentuity: [['AGENTUITY_SDK_KEY']],
  freestyle: [['FREESTYLE_API_KEY']],
  'secure-exec': [[]],
  upstash: [['UPSTASH_BOX_API_KEY']],
  k8s: [[]],
  northflank: [['NORTHFLANK_TOKEN', 'NORTHFLANK_PROJECT_ID']],
  collimate: [['COLLIMATE_API_KEY']],
  // The lelantos provider falls back LELANTOS_API_KEY → E2B_API_KEY, so either
  // key alone counts as configured.
  lelantos: [['LELANTOS_API_KEY'], ['E2B_API_KEY']],
  // Luxor (formerly Tenki Cloud): prefer LUXOR_* credentials, with
  // LUXORAI_* and TENKI_* kept as fallbacks for existing installations.
  luxor: [['LUXOR_API_KEY'], ['LUXOR_AUTH_TOKEN'], ['LUXORAI_API_KEY'], ['LUXORAI_AUTH_TOKEN'], ['TENKI_API_KEY'], ['TENKI_AUTH_TOKEN']],
  // Deprecated name for luxor
  tenki: [['LUXOR_API_KEY'], ['LUXOR_AUTH_TOKEN'], ['LUXORAI_API_KEY'], ['LUXORAI_AUTH_TOKEN'], ['TENKI_API_KEY'], ['TENKI_AUTH_TOKEN']],
  // Cloud is the default, and it can authenticate with either a direct key or
  // a named SDK profile.
  microsandbox: [['MSB_API_KEY'], ['MSB_PROFILE']],
};

// Each config key maps to an env var name, or — when a provider accepts
// fallbacks — an ordered list of env var names tried first-match-wins.
const PROVIDER_ENV_MAP: Record<SharedProviderName, Record<string, string | readonly string[]>> = {
  e2b: { apiKey: 'E2B_API_KEY' },
  novita: { apiKey: 'NOVITA_API_KEY' },
  boat: { apiKey: 'BOAT_API_KEY', baseURL: 'BOAT_API_BASE' },
  daytona: { apiKey: 'DAYTONA_API_KEY' },
  modal: { tokenId: 'MODAL_TOKEN_ID', tokenSecret: 'MODAL_TOKEN_SECRET' },
  runloop: { apiKey: 'RUNLOOP_API_KEY' },
  vercel: {
    token: 'VERCEL_TOKEN',
    teamId: 'VERCEL_TEAM_ID',
    projectId: 'VERCEL_PROJECT_ID',
  },
  cloudflare: {
    sandboxUrl: 'CLOUDFLARE_SANDBOX_URL',
    sandboxApiKey: ['CLOUDFLARE_SANDBOX_API_KEY', 'CLOUDFLARE_SANDBOX_SECRET'],
  },
  'cloud-run': { sandboxUrl: 'CLOUD_RUN_SANDBOX_URL', sandboxSecret: 'CLOUD_RUN_SANDBOX_SECRET', gatewayAuthToken: 'CLOUD_RUN_AUTH_TOKEN', sandboxBinary: 'CLOUD_RUN_SANDBOX_BINARY' },
  beam: { token: 'BEAM_TOKEN', workspaceId: 'BEAM_WORKSPACE_ID' },
  'just-bash': {},
  codesandbox: { apiKey: 'CSB_API_KEY' },
  blaxel: { apiKey: 'BL_API_KEY', workspace: 'BL_WORKSPACE' },
  namespace: { token: 'NSC_TOKEN', tokenFile: 'NSC_TOKEN_FILE' },
  hopx: { apiKey: 'HOPX_API_KEY' },
  isorun: { apiKey: 'ISORUN_API_KEY' },
  sprites: { token: 'SPRITES_TOKEN' },
  agentuity: { sdkKey: 'AGENTUITY_SDK_KEY' },
  freestyle: { apiKey: 'FREESTYLE_API_KEY' },
  'secure-exec': {},
  upstash: { apiKey: 'UPSTASH_BOX_API_KEY' },
  k8s: {},
  northflank: { token: 'NORTHFLANK_TOKEN', projectId: 'NORTHFLANK_PROJECT_ID', teamId: 'NORTHFLANK_TEAM_ID', host: 'NORTHFLANK_API_URL' },
  collimate: { apiKey: 'COLLIMATE_API_KEY', serverUrl: 'COLLIMATE_API_URL' },
  lelantos: {
    apiKey: ['LELANTOS_API_KEY', 'E2B_API_KEY'],
    domain: ['LELANTOS_DOMAIN', 'E2B_DOMAIN'],
    apiUrl: ['LELANTOS_API_URL', 'E2B_API_URL'],
  },
  luxor: {
    apiKey: ['LUXOR_API_KEY', 'LUXOR_AUTH_TOKEN', 'LUXORAI_API_KEY', 'LUXORAI_AUTH_TOKEN', 'TENKI_API_KEY', 'TENKI_AUTH_TOKEN'],
    baseUrl: ['LUXOR_API_ENDPOINT', 'LUXOR_API_URL', 'LUXORAI_API_ENDPOINT', 'LUXORAI_API_URL', 'TENKI_API_ENDPOINT', 'TENKI_API_URL'],
    workspaceId: ['LUXOR_WORKSPACE_ID', 'LUXORAI_WORKSPACE_ID', 'TENKI_WORKSPACE_ID'],
  },
  tenki: {
    apiKey: ['LUXOR_API_KEY', 'LUXOR_AUTH_TOKEN', 'LUXORAI_API_KEY', 'LUXORAI_AUTH_TOKEN', 'TENKI_API_KEY', 'TENKI_AUTH_TOKEN'],
    baseUrl: ['LUXOR_API_ENDPOINT', 'LUXOR_API_URL', 'LUXORAI_API_ENDPOINT', 'LUXORAI_API_URL', 'TENKI_API_ENDPOINT', 'TENKI_API_URL'],
    workspaceId: ['LUXOR_WORKSPACE_ID', 'LUXORAI_WORKSPACE_ID', 'TENKI_WORKSPACE_ID'],
  },
  microsandbox: { apiKey: 'MSB_API_KEY', apiUrl: 'MSB_API_URL', profile: 'MSB_PROFILE' },
};

function getProviderConfigFromEnv(provider: SharedProviderName): Record<string, string> {
  const map = PROVIDER_ENV_MAP[provider] || {};
  const config: Record<string, string> = {};
  for (const [configKey, envVar] of Object.entries(map)) {
    const candidates = Array.isArray(envVar) ? envVar : [envVar];
    for (const name of candidates) {
      const value = process.env?.[name];
      if (value) { config[configKey] = value; break; }
    }
  }

  if (provider === 'microsandbox') {
    // The SDK treats key-based auth and profile auth as mutually exclusive.
    // Prefer the explicit key, including its optional endpoint, when both are set.
    if (config.apiKey) {
      delete config.profile;
    } else if (config.profile) {
      delete config.apiUrl;
    }
  }

  return config;
}

export const PROVIDER_NAMES = SHARED_PROVIDER_NAMES;

export type ProviderName = typeof PROVIDER_NAMES[number];

export const PROVIDER_AUTH: Record<ProviderName, readonly (readonly string[])[]> = SHARED_PROVIDER_AUTH;

/**
 * Get detailed status for a specific provider
 */
export function getProviderStatus(provider: ProviderName): ProviderStatus {
  const authOptions = PROVIDER_AUTH[provider];

  if (typeof process === 'undefined') {
    return {
      name: provider,
      isComplete: false,
      present: [],
      missing: [...authOptions[0]],
    };
  }

  // Build a set of all present env vars (checked once per unique var)
  const allVars = new Set(authOptions.flat());
  const presentSet = new Set<string>();
  for (const v of allVars) {
    if (process.env?.[v]) presentSet.add(v);
  }

  // Evaluate each auth option in a single pass
  let bestOption: { presentCount: number; missing: string[] } | null = null;

  for (const option of authOptions) {
    const missing: string[] = [];
    let presentCount = 0;

    for (const v of option) {
      if (presentSet.has(v)) {
        presentCount++;
      } else {
        missing.push(v);
      }
    }

    // If all vars present, this option is satisfied
    if (missing.length === 0) {
      return {
        name: provider,
        isComplete: true,
        present: [...presentSet],
        missing: [],
      };
    }

    // Track the option closest to completion
    if (!bestOption || presentCount > bestOption.presentCount) {
      bestOption = { presentCount, missing };
    }
  }

  return {
    name: provider,
    isComplete: false,
    present: [...presentSet],
    missing: bestOption?.missing ?? [],
  };
}

/**
 * Get all available (fully configured) providers
 */
export function getAvailableProviders(): string[] {
  return PROVIDER_NAMES.filter(provider => {
    const status = getProviderStatus(provider);
    return status.isComplete;
  });
}

/**
 * Display all providers with their status
 */
export function showProviders() {
  console.log('\n' + c.bold('Provider Status:'));

  for (const provider of PROVIDER_NAMES) {
    const status = getProviderStatus(provider);

    if (status.isComplete) {
      console.log(`  ${c.green('✅')} ${provider} - Ready`);
    } else if (status.present.length > 0) {
      const ratio = `${status.present.length}/${status.present.length + status.missing.length}`;
      console.log(`  ${c.yellow('⚠️ ')} ${provider} - Incomplete (${ratio} credentials)`);
      console.log(`      ${c.dim('Missing:')} ${status.missing.join(', ')}`);
    } else {
      console.log(`  ${c.dim('❌')} ${c.dim(provider)} - Not configured`);
    }
  }

  console.log('');
}

/**
 * Display environment status with helpful setup instructions
 */
export function showEnv() {
  console.log('\n' + c.bold('Environment Configuration:'));
  console.log('');

  for (const provider of PROVIDER_NAMES) {
    const status = getProviderStatus(provider);

    console.log(c.bold(`${provider}:`));

    if (status.isComplete) {
      console.log(`  ${c.green('✅')} All credentials present`);
      status.present.forEach(varName => {
        console.log(`     ${c.dim('•')} ${varName}`);
      });
    } else {
      if (status.present.length > 0) {
        console.log(c.dim('  Present:'));
        status.present.forEach(varName => {
          console.log(`    ${c.green('✓')} ${varName}`);
        });
      }

      if (status.missing.length > 0) {
        console.log(c.dim('  Missing:'));
        status.missing.forEach(varName => {
          console.log(`    ${c.red('✗')} ${varName}`);
        });
      }
    }

    console.log('');
  }

  console.log(c.dim('Tip: Set credentials in your .env file'));
  console.log('');
}

/**
 * Auto-detect best provider to use
 */
export function autoDetectProvider(): string | null {
  // Check for explicit override
  const explicit = process.env.COMPUTESDK_PROVIDER?.toLowerCase();
  if (explicit && isValidProvider(explicit) && isProviderReady(explicit)) {
    return explicit;
  }

  // Auto-detect based on priority order
  for (const provider of PROVIDER_NAMES) {
    if (isProviderReady(provider)) {
      return provider;
    }
  }

  return null;
}

/**
 * Validate that a provider name is valid
 */
export function isValidProvider(name: string): name is ProviderName {
  return PROVIDER_NAMES.includes(name as ProviderName);
}

/**
 * Check if provider is fully configured
 */
export function isProviderReady(provider: string): boolean {
  if (!isValidProvider(provider)) return false;
  const status = getProviderStatus(provider);
  return status.isComplete;
}

/**
 * Get helpful error message for unconfigured provider
 */
export function getProviderSetupHelp(provider: string): string {
  if (!isValidProvider(provider)) {
    return `Unknown provider: ${provider}\nAvailable: ${PROVIDER_NAMES.join(', ')}`;
  }

  const status = getProviderStatus(provider);

  if (status.isComplete) {
    return `Provider ${provider} is already configured`;
  }

  const lines = [
    `Provider ${provider} requires these environment variables:`,
    '',
    ...status.missing.map(varName => `  ${varName}`),
    '',
    'Add them to your .env file or export them in your shell.',
  ];

  return lines.join('\n');
}

const PROVIDER_PACKAGES: Partial<Record<ProviderName, string>> = {
  'cloud-run': '@computesdk/gcp',
};

/**
 * npm package that provides a given provider
 */
export function getProviderPackage(providerName: string): string {
  return PROVIDER_PACKAGES[providerName as ProviderName] ?? `@computesdk/${providerName}`;
}

/**
 * Dynamically import a provider package
 */
export async function loadProvider(providerName: ProviderName): Promise<any> {
  try {
    switch (providerName) {
      case 'e2b':
        return await import('@computesdk/e2b');
      case 'boat':
        return await import('@computesdk/boat');
      case 'novita':
        return await import('@computesdk/novita');
      case 'daytona':
        return await import('@computesdk/daytona');
      case 'modal':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/modal');
      case 'runloop':
        return await import('@computesdk/runloop');
      case 'vercel':
        return await import('@computesdk/vercel');
      case 'cloudflare':
        return await import('@computesdk/cloudflare');
      case 'cloud-run':
        try {
          return await import('@computesdk/gcp/cloud-run');
        } catch {
          // Deprecated package; still supported for existing installs
          return await import('@computesdk/cloud-run');
        }
      case 'beam':
        return await import('@computesdk/beam');
      case 'just-bash':
        return await import('@computesdk/just-bash');
      case 'codesandbox':
        return await import('@computesdk/codesandbox');
      case 'blaxel':
        return await import('@computesdk/blaxel');
      case 'namespace':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/namespace');
      case 'hopx':
        return await import('@computesdk/hopx');
      case 'isorun':
        return await import('@computesdk/isorun');
      case 'sprites':
        return await import('@computesdk/sprites');
      case 'agentuity':
        return await import('@computesdk/agentuity');
      case 'freestyle':
        return await import('@computesdk/freestyle');
      case 'secure-exec':
        return await import('@computesdk/secure-exec');
      case 'upstash':
        return await import('@computesdk/upstash');
      case 'k8s':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/k8s');
      case 'northflank':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/northflank');
      case 'collimate':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/collimate');
      case 'lelantos':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/lelantos');
      case 'luxor':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/luxor');
      case 'tenki':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/tenki');
      case 'microsandbox':
        // @ts-ignore - package type declarations may be unavailable in local workbench typecheck
        return await import('@computesdk/microsandbox');
      default:
        throw new Error(`Unknown provider: ${providerName}`);
    }
  } catch (error) {
    throw new Error(
      `Failed to load provider ${providerName}. ` +
      `Make sure to install it: npm install ${getProviderPackage(providerName)}`
    );
  }
}

/**
 * Create provider config from environment variables
 */
export function getProviderConfig(providerName: ProviderName): Record<string, string> {
  return getProviderConfigFromEnv(providerName);
}
