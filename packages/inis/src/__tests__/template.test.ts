/**
 * Live: importing an image. Our deployment answers 501 until import is
 * enabled, so this covers that answer; where import works, it removes what it
 * queued. Skipped without INIS_API_KEY.
 */
import { describe, expect, it } from 'vitest';
import { inis } from '../index';

describe.skipIf(!process.env.INIS_API_KEY)('inis template import (live)', () => {
  it('explains an import the deployment does not offer', async () => {
    const compute = inis({});
    const name = `csdk-import-${Date.now().toString(36)}`;
    const result = await compute.template.create({ name, image: 'docker.io/library/alpine:3.20', wait: false }).catch((e: Error) => e);
    if (result instanceof Error) {
      expect(result.message).toMatch(/^Image import is not enabled on this inis\.run deployment \(501: /);
    } else {
      await compute.template.delete(name);
      expect(result.id).toBe(name);
    }
  }, 60_000);
});
