import { describe, expect, it } from 'vitest'
import { chronovmMetadata } from '../metadata'

describe('@computesdk/chronovm metadata', () => {
  it('exposes name, regions, pause, lifetime, and commandLimit', () => {
    expect(chronovmMetadata.name).toBe('chronovm')
    expect(chronovmMetadata.pause).toEqual({ memory: true })
    expect(chronovmMetadata.lifetime).toEqual({ unbounded: true })
    expect(chronovmMetadata.commandLimit).toEqual({ maxMs: 600_000, defaultMs: 120_000 })
  })

  it('resolves supported instance size classes', () => {
    const small = chronovmMetadata.sizes.resolve('sm')
    expect(small.status).toBe('supported')
    const large = chronovmMetadata.sizes.resolve('lg')
    expect(large.status).toBe('supported')
    if (large.status === 'supported') {
      expect(large.resolved.diskMiB).toBe(40960)
    }
  })
})
