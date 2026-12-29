import type { ResolvedConfig } from './client'

// A sandbox's direct URL reaches it at the host that holds it, skipping the API
// host's relay. Whoever has the URL controls the sandbox, so it stays out of
// handles and error messages.
const urls = new Map<string, string>()
const MAX_URLS = 10_000

const keyFor = (config: ResolvedConfig, id: string) => `${config.baseUrl} ${config.authHeader} ${id}`

export const sandboxPath = (id: string) => `/sandboxes/${encodeURIComponent(id)}`

/** Saves the URL from the latest record, or forgets the sandbox if there is none. */
export function setDirectUrl(config: ResolvedConfig, id: string, url?: string) {
  const key = keyFor(config, id)
  urls.delete(key)
  if (!url?.startsWith('https://')) return
  if (urls.size >= MAX_URLS) urls.delete(urls.keys().next().value!)
  urls.set(key, url)
}

/** Rewrites an API path under a sandbox to its direct URL, if one is known. */
export function directUrl(config: ResolvedConfig, id: string | undefined, path: string): string | undefined {
  const base = id === undefined ? undefined : urls.get(keyFor(config, id))
  return base && base + path.slice(sandboxPath(id!).length)
}
