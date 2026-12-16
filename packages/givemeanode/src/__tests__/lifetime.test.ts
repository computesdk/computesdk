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

  it('runs an untimed or over-10-minute command as a shell job, never one capped exec', async () => {
    const { provider, sent } = stubbed()
    const sandbox = await provider.sandbox.create()
    // The stub's reply is not a shell-tier reply, so the job start fails; only the route matters here.
    await expect(sandbox.runCommand('long-job')).rejects.toThrow()
    await expect(sandbox.runCommand('long-job', { timeout: 3_600_000 })).rejects.toThrow()
    const execs = sent.filter((c) => c.path === '/preview/sandboxes/execs').map((c) => c.body.execs[0])
    expect(execs.length).toBe(2)
    expect(execs.every((e) => !e.cmd.includes('long-job') && e.deadline_ms <= 600_000)).toBe(true)
  })

  it('runs a timed command within the cap as one exec with that deadline', async () => {
    const { provider, sent } = stubbed()
    const sandbox = await provider.sandbox.create()
    await sandbox.runCommand('echo hi', { timeout: 600_000 })
    expect(sent.find((c) => c.path === '/preview/sandboxes/execs')!.body.execs[0].deadline_ms).toBe(600_000)
  })

  it('runs filesystem helpers as single execs', async () => {
    const { provider, sent } = stubbed(() => ({ exit_code: 0, stdout: '' }))
    const sandbox = await provider.sandbox.create()
    await sandbox.filesystem.mkdir('/tmp/x')
    const exec = sent.find((c) => c.path === '/preview/sandboxes/execs')!.body.execs[0]
    expect(exec.cmd).toContain('/tmp/x')
    expect(exec.deadline_ms).toBe(600_000)
  })

  it('reports a command killed at its deadline as exit code 124', async () => {
    const { provider } = stubbed(() => ({ exit_code: 137, duration_ms: 2_000 }))
    const sandbox = await provider.sandbox.create()
    expect((await sandbox.runCommand('sleep 9', { timeout: 2_000 })).exitCode).toBe(124)
  })

  it('keeps an ordinary failure exit code', async () => {
    const { provider } = stubbed(() => ({ exit_code: 3, duration_ms: 10 }))
    const sandbox = await provider.sandbox.create()
    expect((await sandbox.runCommand('exit 3', { timeout: 2_000 })).exitCode).toBe(3)
  })
})
