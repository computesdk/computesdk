// `lithosboxMetadata` (the package's ./metadata entry) must answer exactly as the full
// adapter does, and must not import a provider SDK or cycle back to ./index.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { lithosbox } from '../index'
import { lithosboxMetadata } from '../metadata'

const SIZE_CLASSES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl'] as const
const CONFIGS: Record<string, unknown>[] = [{}, { apiKey: 'k', image: 'node:22' }]

function declarations(
  build: (config: never) => {
    sizes: { resolve(sizeClass: never, options?: never): unknown }
    regions?: { support(options?: never): unknown; catalog?(): unknown }
    sandbox?: { lifetime?: unknown; pause?: unknown; commandLimit?: unknown }
  },
  config: Record<string, unknown>,
) {
  const read = (f: () => unknown) => {
    try {
      return JSON.parse(JSON.stringify(f() ?? null)) as unknown
    } catch (error) {
      return { throws: (error as Error).message }
    }
  }
  const built = build(config as never)
  return {
    sizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never))])),
    restoreSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { snapshotId: 'snap' } as never))])),
    templateSizes: Object.fromEntries(SIZE_CLASSES.map((sizeClass) => [sizeClass, read(() => built.sizes.resolve(sizeClass as never, { templateId: 'tpl' } as never))])),
    conflictSizes: read(() => built.sizes.resolve('md' as never, { cpus: 2 } as never)),
    regions: read(() => built.regions?.support()),
    catalog: read(() => built.regions?.catalog?.()),
    lifetime: read(() => built.sandbox?.lifetime),
    pause: read(() => built.sandbox?.pause),
    commandLimit: read(() => built.sandbox?.commandLimit),
  }
}

describe('lithosboxMetadata', () => {
  it.each(CONFIGS)('answers like the full adapter for %j', (config) => {
    expect(declarations(lithosboxMetadata as never, config)).toEqual(declarations(lithosbox as never, config))
  })

  it('imports no provider SDK and does not cycle back to ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8')
    const specifiers = [...source.matchAll(/(?:^import\s+(?:[^;'"]*?from\s+)?|^export\s+[^;'"]*?from\s+|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)].map((m) => m[1])
    expect(specifiers.filter((s) => !['@computesdk/provider', 'computesdk'].includes(s))).toEqual([])
  })

  it('declares its command limit', () => {
    const expected = { unbounded: true, defaultMs: 110_000 }
    expect(lithosboxMetadata().sandbox.commandLimit).toEqual(expected)
    expect(lithosbox({ apiKey: 'k' } as never).sandbox.commandLimit).toEqual(expected)
  })

  it('caps standard sizes at 4 vCPU / 8192 MiB', () => {
    const sizes = lithosboxMetadata().sizes
    for (const sizeClass of ['xs', 'sm', 'md', 'lg'] as const) {
      expect(sizes.resolve(sizeClass)).toMatchObject({ status: 'supported' })
    }
    for (const sizeClass of ['xl', '2xl', '3xl'] as const) {
      expect(sizes.resolve(sizeClass)).toMatchObject({
        status: 'unsupported',
        reason: 'LithosBox sandboxes are at most 4 vCPUs / 8192 MiB',
      })
    }
  })

  it('still rejects a sizeClass combined with native cpus and snapshot/template restores', () => {
    const sizes = lithosboxMetadata().sizes
    let conflict: unknown
    try {
      sizes.resolve('md', { cpus: 2 } as never)
    } catch (error) {
      conflict = error
    }
    expect(conflict).toMatchObject({ name: 'InstanceSizeError', code: 'conflict' })
    expect(sizes.resolve('lg', { snapshotId: 'snap' } as never)).toMatchObject({ status: 'unsupported' })
    expect(sizes.resolve('lg', { templateId: 'tpl' } as never)).toMatchObject({ status: 'unsupported' })
  })
})
