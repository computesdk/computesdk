/**
 * k8s lifetime and command timeout, mock-only: `timeout` → `activeDeadlineSeconds`,
 * a readiness wait independent of it, and caller timeouts routed through the
 * shell tier (killed in the pod, 124) while untimed commands get no deadline.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = {
    pods: [] as any[],
    execs: [] as string[],
    closed: 0,
    /** Reply for each exec; `null` never answers. */
    reply: { stdout: 'done\n__COMPUTESDK_EXIT_CODE__=0\n', stderr: '' } as { stdout: string; stderr: string } | null,
    shellCalls: [] as Array<{ command: string; options: any }>,
  };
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
  class Exec {
    async exec(_ns: string, _pod: string, _c: string, command: string[], stdout: any, stderr: any, _i: any, _t: any, cb: any) {
      state.execs.push(command[2]);
      const ws = { close: () => { state.closed += 1; } };
      if (state.reply) {
        const reply = state.reply;
        setTimeout(() => {
          stdout.write(reply.stdout);
          stderr.write(reply.stderr);
          cb({ status: 'Success' });
        }, 5);
      }
      return ws;
    }
  }
  return { state, KubeConfig, CoreV1Api, Exec };
});

vi.mock('@kubernetes/client-node', () => ({ KubeConfig: h.KubeConfig, CoreV1Api: h.CoreV1Api, Exec: h.Exec }));
vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return {
    ...actual,
    runCommandViaShell: async (run: any, command: string, options: any) => {
      h.state.shellCalls.push({ command, options });
      // The shell tier's helper scripts run through the adapter's plain exec.
      await run('echo helper', { timeout: 60_000 });
      return { stdout: '', stderr: '', exitCode: 124, durationMs: options.timeout };
    },
  };
});

import { k8s } from '../index';

describe('k8s lifetime', () => {
  beforeEach(() => {
    h.state.pods.length = 0;
    h.state.execs.length = 0;
    h.state.shellCalls.length = 0;
    h.state.closed = 0;
    h.state.reply = { stdout: 'done\n__COMPUTESDK_EXIT_CODE__=0\n', stderr: '' };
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

  it('runs a command without a timeout as one exec with no deadline', async () => {
    const sandbox = await k8s({}).sandbox.create({});
    const result = await sandbox.runCommand('sleep 400; echo done');
    expect(result).toMatchObject({ exitCode: 0, stdout: 'done' });
    expect(h.state.shellCalls).toHaveLength(0);
    expect(h.state.closed).toBe(0);
  });

  it('runs a command with a timeout through the shell tier, which returns 124', async () => {
    const sandbox = await k8s({}).sandbox.create({});
    const result = await sandbox.runCommand('sleep 60', { timeout: 5_000 });
    expect(result.exitCode).toBe(124);
    expect(h.state.shellCalls).toEqual([{ command: 'sleep 60', options: expect.objectContaining({ timeout: 5_000 }) }]);
    expect(h.state.execs.some((c) => c.includes('echo helper'))).toBe(true);
  });

  it('stops waiting on a helper exec at its deadline and reports 124', async () => {
    const sandbox = await k8s({}).sandbox.create({});
    h.state.reply = null;
    h.state.shellCalls.length = 0;
    // A background launch with a timeout is one plain exec bounded by it (the same path the shell tier's helpers use).
    const started = Date.now();
    const result = await (sandbox as any).runCommand('sleep 60', { timeout: 30, background: true });
    expect(result.exitCode).toBe(124);
    expect(h.state.closed).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
