import { describe, expect, it } from 'vitest';
import * as current from '@computesdk/luxor';
import * as currentMetadata from '@computesdk/luxor/metadata';
import * as legacy from '../index';
import * as legacyMetadata from '../metadata';
import type { TenkiConfig } from '../index';

const config: TenkiConfig = { apiKey: 'lx_test' };

describe('@computesdk/tenki (deprecated)', () => {
  it('keeps the "tenki" provider id while @computesdk/luxor uses "luxor"', () => {
    expect(legacy.luxor(config).name).toBe('tenki');
    expect(legacy.luxorMetadata(config).name).toBe('tenki');
    expect(current.luxor(config).name).toBe('luxor');
    expect(current.luxorMetadata(config).name).toBe('luxor');
  });

  it('keeps the tenki aliases', () => {
    expect(legacy.tenki).toBe(legacy.luxor);
    expect(legacy.tenkiMetadata).toBe(legacy.luxorMetadata);
    expect(legacyMetadata.tenkiMetadata).toBe(legacy.tenkiMetadata);
  });

  it('exports everything @computesdk/luxor does', () => {
    expect(Object.keys(legacy)).toEqual(expect.arrayContaining(Object.keys(current)));
    expect(Object.keys(legacyMetadata)).toEqual(expect.arrayContaining(Object.keys(currentMetadata)));
  });

  it('declares the same sizes and lifetime', () => {
    const [old, now] = [legacy.tenki(config), current.luxor(config)];
    expect(old.sizes.resolve('md')).toEqual(now.sizes.resolve('md'));
    expect(old.sandbox.lifetime).toEqual(now.sandbox.lifetime);
    expect(old.sandbox.pause).toEqual(now.sandbox.pause);
  });

  it('declares the same snapshot capabilities in ./metadata as the full adapter', () => {
    expect(legacyMetadata.tenkiMetadata(config).snapshot?.capabilities).toEqual(legacy.tenki(config).snapshot?.capabilities);
    expect(legacyMetadata.tenkiMetadata(config).snapshot?.capabilities).toEqual(current.luxor(config).snapshot?.capabilities);
  });
});
