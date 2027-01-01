import { describe, expect, it } from 'vitest'
import { kedge } from '../index'

describe('kedge commandLimit', () => {
  it('declares how long one foreground command can run', () => {
    const provider = kedge({ apiKey: 'test' })
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 600_000 })
    expect(provider.instances.commandLimit).toEqual({ maxMs: 600_000 })
  })
})
