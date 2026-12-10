import { describe, expect, it } from 'vitest';
import { imageForCreate } from '../index';

describe('k8s create image', () => {
  it('boots from a create-time image', () => {
    expect(imageForCreate('node', { image: 'ghcr.io/acme/sandbox:2026-12' }, 'node:20-alpine')).toBe(
      'ghcr.io/acme/sandbox:2026-12',
    );
  });

  it('prefers the create-time image over the configured one', () => {
    expect(imageForCreate('node', { image: 'acme/one:1' }, 'acme/two:2')).toBe('acme/one:1');
  });

  it('ignores a blank create-time image', () => {
    expect(imageForCreate('node', { image: '   ' }, 'acme/base:3')).toBe('acme/base:3');
  });

  it('treats a whitespace-only configured image as unset', () => {
    expect(imageForCreate('node', {}, '   ')).toBe('node:20-alpine');
    expect(imageForCreate('python', { image: ' ' }, ' ')).toBe('python:3.11-slim');
  });

  it('falls back to the configured image, then the runtime default', () => {
    expect(imageForCreate('python', {}, 'python:3.12-slim')).toBe('python:3.12-slim');
    expect(imageForCreate('python')).toBe('python:3.11-slim');
    expect(imageForCreate('node')).toBe('node:20-alpine');
  });
});
