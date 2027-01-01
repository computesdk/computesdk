import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { anyscale } from '../index';
import { anyscaleMetadata } from '../metadata';
describe('anyscaleMetadata', () => {
  it('declares what the full adapter does', () => {
    const { lifetime, commandLimit, concurrentCommands } = anyscale({}).sandbox;
    const declared = { lifetime: { maxMs: 86_400_000, extendable: false }, commandLimit: { maxMs: 86_400_000 }, concurrentCommands: true };
    expect({ lifetime, commandLimit, concurrentCommands }).toEqual(declared);
    const { sizes, ...metadata } = anyscaleMetadata();
    expect(metadata).toEqual({ name: 'anyscale', sandbox: declared });
    expect(sizes.list()).toEqual(anyscale({}).sizes.list());
  });
  it('imports neither the gRPC client nor ./index', () => {
    const source = readFileSync(join(__dirname, '../metadata.ts'), 'utf8');
    expect(new Set([...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1]))).toEqual(new Set(['@computesdk/provider']));
  });
});
