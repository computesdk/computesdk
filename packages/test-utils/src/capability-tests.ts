/**
 * Live checks for what a provider declares about its instances: overlapping
 * commands (`sandbox.concurrentCommands`), booting a public OCI image
 * (`sandbox.ociImages`) and a running Docker daemon (`sandbox.docker`). Each
 * runs when the provider declares it, so the conformance run checks every
 * declaration a caller will rely on.
 */

import { describe, it, expect } from 'vitest';
// @ts-ignore - workspace reference
import type { Provider, ProviderInstance, CommandResult } from '@computesdk/provider';

export interface CapabilityTestContext {
  provider: Provider;
  name: string;
  /** The suite's instance for the current test. */
  sandbox: () => ProviderInstance;
  /** Creates an instance with extra create options (plus the suite's ports). */
  create: (createOptions?: Record<string, unknown>) => Promise<ProviderInstance>;
  destroy: (instance: ProviderInstance | undefined) => Promise<void>;
  timeout: number;
  lifecycleTimeout: number;
  concurrentCommands: boolean;
  ociImages: boolean;
  docker: boolean;
}

/** A small public image no provider boots by default, so its release file shows the pin was used. */
export const OCI_PIN_IMAGE = 'alpine:3.20';
const PIN_RELEASE = /^3\.20\.\d+$/m;

const firstNumber = (result: CommandResult) =>
  Number(result.stdout.split('\n').map((line) => line.trim()).find((line) => /^\d+$/.test(line)));

export function defineCapabilityTests(ctx: CapabilityTestContext) {
  if (ctx.concurrentCommands) {
    describe('Overlapping commands', () => {
      it('should run two overlapping commands at the same time', async () => {
        // Each records its start by the instance's own clock. Run one after
        // the other, the second would start four seconds after the first.
        const run = () => ctx.sandbox().runCommand('date +%s; sleep 4');
        const [a, b] = await Promise.all([run(), run()]);
        expect([a.exitCode, b.exitCode]).toEqual([0, 0]);
        const started = [firstNumber(a), firstNumber(b)];
        expect(started.every(Number.isFinite), `${ctx.name} printed no start time`).toBe(true);
        expect(Math.abs(started[0] - started[1])).toBeLessThan(3);
      }, ctx.timeout);
    });
  }

  if (ctx.ociImages) {
    describe('OCI images', () => {
      it('should boot a public OCI image given as create image', async () => {
        let instance: ProviderInstance | undefined;
        try {
          instance = await ctx.create({ image: OCI_PIN_IMAGE });
          const release = await instance.runCommand('cat /etc/alpine-release');
          expect(release.exitCode, release.stderr).toBe(0);
          expect(release.stdout).toMatch(PIN_RELEASE);
        } finally {
          await ctx.destroy(instance);
        }
      }, ctx.lifecycleTimeout);
    });
  }

  if (ctx.docker) {
    describe('Docker daemon', () => {
      it('should boot with a Docker daemon that runs containers', async () => {
        // Forced on (`supportsDocker`) without a declaration, a default create is checked.
        const createOptions = ctx.provider.sandbox.docker?.createOptions;
        let instance: ProviderInstance | undefined;
        try {
          instance = await ctx.create(createOptions);
          // The daemon may still be starting when create returns.
          const info = () => instance!.runCommand("docker info --format '{{.ServerVersion}}'");
          const deadline = Date.now() + 60_000;
          let answered = await info();
          while (answered.exitCode !== 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 2000));
            answered = await info();
          }
          expect(answered.exitCode, answered.stderr).toBe(0);
          const run = await instance.runCommand(`docker run --rm ${OCI_PIN_IMAGE} cat /etc/alpine-release`);
          expect(run.exitCode, run.stderr).toBe(0);
          expect(run.stdout).toMatch(PIN_RELEASE);
        } finally {
          await ctx.destroy(instance);
        }
      }, ctx.lifecycleTimeout);
    });
  }
}
