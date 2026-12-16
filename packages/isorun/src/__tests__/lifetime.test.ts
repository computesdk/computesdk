/**
 * Isorun lifetime, mock-only: the declared lifetime, the create `timeout` →
 * `timeoutSec` mapping (fresh and restore), `extendLifetime` (maps to
 * `sandbox.setTimeout(seconds)`, the auto-destroy timer reset from now).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const state = {
    timeouts: [] as number[],
    creates: [] as Array<Record<string, unknown>>,
  }
  const makeSandbox = (id: string) => ({
    id,
    setTimeout: async (seconds: number) => {
      state.timeouts.push(seconds)
    },
    info: async () => ({ status: 'running', createdAt: new Date().toISOString(), createMs: 1, image: 'node:22' }),
  })
  class Isorun {
    constructor(_options: Record<string, unknown>) {}
    async create(options: Record<string, unknown>) {
      state.creates.push(options)
      return makeSandbox('run-test')
    }
    async restore(_id: string) {
      return makeSandbox('run-restored')
    }
  }
  return { Isorun, state }
})

vi.mock('isorun', () => ({ Isorun: h.Isorun, Sandbox: class {} }))

import { isorun } from '../index'

describe('Isorun lifetime (mock-only)', () => {
  beforeEach(() => {
    h.state.timeouts.length = 0
    h.state.creates.length = 0
  })

  it('declares no maximum lifetime, with a five-minute default', () => {
    expect(isorun({ apiKey: 'iso_test' }).instances.lifetime).toEqual({ unbounded: true, defaultMs: 300_000, extendable: true })
  })

  it('maps timeout to timeoutSec, rounding up; config.timeout then the 300 s default', async () => {
    await isorun({ apiKey: 'iso_test' }).instances.create({ timeout: 1_500 })
    await isorun({ apiKey: 'iso_test', timeout: 7_200_000 }).instances.create({})
    await isorun({ apiKey: 'iso_test' }).instances.create({})
    // A non-positive config.timeout is ignored rather than becoming a 1-second sandbox.
    await isorun({ apiKey: 'iso_test', timeout: 0 }).instances.create({})
    expect(h.state.creates.map((c) => c.timeoutSec)).toEqual([2, 7200, 300, 300])
  })

  it('applies the timeout to a snapshot restore via setTimeout', async () => {
    const sandbox = await isorun({ apiKey: 'iso_test' }).instances.create({ snapshotId: 'snap-1', timeout: 3_600_000 })
    expect(h.state.timeouts).toEqual([3600])
    expect((await sandbox.getInfo()).timeout).toBe(3_600_000)
  })

  it('resets the auto-destroy timer from now in whole seconds, never 0', async () => {
    const sandbox = await isorun({ apiKey: 'iso_test' }).instances.create({ timeout: 60_000 })
    await sandbox.extendLifetime!(600_000)
    await sandbox.extendLifetime!(1_500)
    await sandbox.extendLifetime!(1)
    // 0 would turn the timer off, so the smallest extension is one second.
    expect(h.state.timeouts).toEqual([600, 2, 1])
  })
})
