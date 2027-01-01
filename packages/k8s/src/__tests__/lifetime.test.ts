/**
 * k8s lifetime, mock-only: `timeout` → `activeDeadlineSeconds`, with a
 * readiness wait independent of it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = { pods: [] as any[] };
  class KubeConfig {
    loadFromDefault() {}
    loadFromString() {}
    loadFromFile() {}
    setCurrentContext() {}
    makeApiClient() {
      return {
        createNamespacedPod: async ({ body }: any) => { state.pods.push(body); },
        readNamespacedPod: async ({ name }: any) => ({ status: { phase: 'Running' }, spec: state.pods.find((p) => p.metadata.name === name)?.spec ?? {}, metadata: {} }),
      };
    }
  }
  class CoreV1Api {}
  class Exec {}
  return { state, KubeConfig, CoreV1Api, Exec };
});

vi.mock('@kubernetes/client-node', () => ({ KubeConfig: h.KubeConfig, CoreV1Api: h.CoreV1Api, Exec: h.Exec }));

import { k8s } from '../index';

describe('k8s lifetime', () => {
  beforeEach(() => {
    h.state.pods.length = 0;
  });

  it('declares no lifetime limit: Kubernetes runs a pod until it is deleted', () => {
    expect(k8s({}).sandbox.lifetime).toEqual({ unbounded: true, extendable: false });
  });

  it('maps timeout to activeDeadlineSeconds, rounding up; config.timeout as the default', async () => {
    const a = await k8s({}).sandbox.create({ timeout: 1_500 });
    await k8s({ timeout: 7_200_000 }).sandbox.create({});
    expect(h.state.pods.map((p) => p.spec.activeDeadlineSeconds)).toEqual([2, 7200]);
    expect((await a.getInfo()).timeout).toBe(2_000);
  });

  it('sets no deadline without a timeout, and getInfo reports 0', async () => {
    const sandbox = await k8s({}).sandbox.create({});
    expect(h.state.pods[0].spec).not.toHaveProperty('activeDeadlineSeconds');
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });
});
