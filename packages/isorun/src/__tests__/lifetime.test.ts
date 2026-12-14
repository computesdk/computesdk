/**
 * Isorun lifetime, mock-only: the declared lifetime and `extendLifetime`,
 * which maps to `sandbox.setTimeout(seconds)` (the auto-destroy timer, reset from now).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const state = { timeouts: [] as number[] }
  const makeSandbox = (id: string) => ({
    id,
    setTimeout: async (seconds: number) => {
      state.timeouts.push(seconds)
    },
  })
  class Isorun {
    constructor(_options: Record<string, unknown>) {}
    async create() {
      return makeSandbox('run-test')
    }
  }
  return { Isorun, state }
})

vi.mock('isorun', () => ({ Isorun: h.Isorun, Sandbox: class {} }))

import { isorun } from '../index'

describe('Isorun lifetime (mock-only)', () => {
  beforeEach(() => {
    h.state.timeouts.length = 0
  })

  it('declares a five-minute default and no known maximum', () => {
    expect(isorun({ apiKey: 'iso_test' }).instances.lifetime).toEqual({ defaultMs: 300_000, extendable: true })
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
