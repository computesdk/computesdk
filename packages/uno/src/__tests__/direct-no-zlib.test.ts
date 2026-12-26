import { afterEach, expect, it, vi } from 'vitest'
import { DirectChannel } from '../direct'

vi.mock('node:zlib', () => {
  throw new Error('no zlib here')
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('sends plain parts where there is no zlib', async () => {
  const data = Buffer.alloc(9 * 1024 * 1024, 'abc')
  const got = Buffer.alloc(data.length)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const offset = /\/t\/x\/(\d+)$/.exec(url)
    let size = data.length
    if (offset) {
      const headers = new Headers(init.headers)
      expect(headers.has('content-encoding')).toBe(false)
      let at = Number(offset[1])
      for await (const piece of init.body as unknown as AsyncIterable<Uint8Array>) {
        expect(piece.length).toBeLessThanOrEqual(256 * 1024)
        got.set(piece, at)
        at += piece.length
      }
      size = at - Number(offset[1])
      expect(size).toBe(Number(headers.get('x-uno-part-size')))
    }
    return new Response(JSON.stringify({ id: 'x', size, part_max: 32 << 20, parallel: 6 }))
  })
  const grant = { url: 'https://node.test/direct/v1/run', token: 't', expires_at: new Date(Date.now() + 900_000).toISOString() }
  const channel = new DirectChannel(async () => grant, () => new Error('file'))
  expect(await channel.write('1', 'f', data)).toBe(true)
  expect(got.equals(data)).toBe(true)
})
