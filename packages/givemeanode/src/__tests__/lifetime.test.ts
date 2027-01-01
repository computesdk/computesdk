import { describe, expect, it } from 'vitest'

import { givemeanode } from '../index'
import { givemeanodeMetadata } from '../metadata'

const KEY = 'gmnt_test0000000000000000000000000000000'

function stubbed(exec: (body: any) => Record<string, unknown> = () => ({ exit_code: 0, stdout: 'ok' })) {
  const sent: Array<{ method: string; path: string; body: any }> = []
  const fetchImpl = (async (url: any, init: any) => {
    const path = new URL(String(url)).pathname
    const body = init?.body ? JSON.parse(init.body) : undefined
    sent.push({ method: init?.method ?? 'GET', path, body })
    let reply: unknown = {}
    if (path === '/preview/sandboxes' && init?.method === 'POST') reply = { sandbox: 'sbx-1' }
    else if (path === '/preview/sandboxes/execs') reply = { results: [{ sandbox: 'sbx-1', ...exec(body) }] }
    else if (path === '/preview/sandboxes') reply = { items: [{ id: 'sbx-1' }] }
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const provider = givemeanode({ apiKey: KEY, baseUrl: 'https://door.test', fetch: fetchImpl, transport: 'fetch', warm: 'off', fastToken: 'absorb' } as any)
  return { provider, sent }
}

describe('givemeanode lifetime', () => {
  it('declares no runtime cap, in metadata and the adapter alike', () => {
    expect(givemeanodeMetadata().sandbox.lifetime).toEqual({ unbounded: true, extendable: false })
    expect(stubbed().provider.sandbox.lifetime).toEqual({ unbounded: true, extendable: false })
  })

  it('creates a long-lived sandbox with no lifetime field (the platform enforces its deadline)', async () => {
    const { provider, sent } = stubbed()
    const sandbox = await provider.sandbox.create({ timeout: 72 * 3_600_000 })
    const create = sent.find((c) => c.method === 'POST' && c.path === '/preview/sandboxes')!
    expect(Object.keys(create.body).filter((k) => /time|ttl|expir|life/i.test(k))).toEqual([])
    expect((await sandbox.getInfo()).timeout).toBe(0)
  })
})
