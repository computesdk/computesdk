import { mockClient } from 'aws-sdk-client-mock';
import {
  BedrockAgentCoreClient,
  InvokeCodeInterpreterCommand,
  StartCodeInterpreterSessionCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandViaShell } from '@computesdk/provider';
import { agentcore } from '../index';

vi.mock('@computesdk/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@computesdk/provider')>();
  return { ...actual, runCommandViaShell: vi.fn(async () => ({ stdout: 'job', stderr: '', exitCode: 0, durationMs: 1 })) };
});

const client = mockClient(BedrockAgentCoreClient);

beforeEach(() => {
  client.reset();
  client.on(StartCodeInterpreterSessionCommand).resolves({ sessionId: 's-1', createdAt: new Date() });
});

const sessionTimeout = () => client.commandCalls(StartCodeInterpreterSessionCommand)[0].args[0].input.sessionTimeoutSeconds;

/** An InvokeCodeInterpreter stream answering the capture wrapper with `exitCode`. */
function mockExit(exitCode: number) {
  client.on(InvokeCodeInterpreterCommand).callsFake((input: { arguments: { command: string } }) => {
    const tag = /CSDKrc([0-9a-f]+)=/.exec(input.arguments.command)![1];
    const stdout = `CSDKrc${tag}=${exitCode}\n\nCSDKsep${tag}\n`;
    return {
      stream: (async function* () {
        yield { result: { content: [], structuredContent: { stdout, stderr: '', exitCode: 0 } } };
      })(),
    };
  });
}

describe('agentcore lifetime', () => {
  it('declares the 15 min default and the 8 h StartCodeInterpreterSession cap, not extendable', () => {
    expect(agentcore({ region: 'us-west-2' }).sandbox.lifetime).toEqual({
      defaultMs: 900_000,
      maxMs: 28_800_000,
      extendable: false,
    });
  });

  it('defaults sessionTimeoutSeconds to 900', async () => {
    await agentcore({ region: 'us-west-2' }).sandbox.create();
    expect(sessionTimeout()).toBe(900);
  });

  it('maps create timeout (ms) to sessionTimeoutSeconds, rounding up', async () => {
    await agentcore({ region: 'us-west-2' }).sandbox.create({ timeout: 3_600_500 });
    expect(sessionTimeout()).toBe(3601);
  });

  it('prefers create timeout over config and clamps config to 8 h', async () => {
    await agentcore({ region: 'us-west-2', sessionTimeoutSeconds: 1200 }).sandbox.create({ timeout: 60_000 });
    expect(sessionTimeout()).toBe(60);
    client.resetHistory();
    await agentcore({ region: 'us-west-2', sessionTimeoutSeconds: 99_999 }).sandbox.create();
    expect(sessionTimeout()).toBe(28_800);
  });

  it('reports the session timeout from getInfo', async () => {
    const sandbox = await agentcore({ region: 'us-west-2' }).sandbox.create({ timeout: 120_000 });
    expect((await sandbox.getInfo()).timeout).toBe(120_000);
  });
});

describe('agentcore command timeout', () => {
  it('bounds a timed command with timeout -k and returns its 124', async () => {
    mockExit(124);
    const sandbox = await agentcore({ region: 'us-west-2' }).sandbox.create();
    const result = await sandbox.runCommand('sleep 60', { timeout: 5_000 });
    expect(result.exitCode).toBe(124);
    const command = client.commandCalls(InvokeCodeInterpreterCommand)[0].args[0].input.arguments!.command as string;
    expect(command).toContain("timeout -k 5 5 sh -c 'sleep 60'");
  });

  it('maps a SIGKILL (137) from the watchdog after the deadline to 124', async () => {
    mockExit(137);
    const sandbox = await agentcore({ region: 'us-west-2' }).sandbox.create();
    const realNow = Date.now;
    let calls = 0;
    Date.now = () => realNow() + (calls++ > 0 ? 10_000 : 0);
    try {
      expect((await sandbox.runCommand('trap "" TERM; sleep 60', { timeout: 1_000 })).exitCode).toBe(124);
    } finally {
      Date.now = realNow;
    }
  });

  it('keeps a 137 that came before the deadline', async () => {
    mockExit(137);
    const sandbox = await agentcore({ region: 'us-west-2' }).sandbox.create();
    expect((await sandbox.runCommand('kill -9 $$', { timeout: 60_000 })).exitCode).toBe(137);
  });

  it('runs a command with no timeout, or one over the 15 min request cap, as a shell job with no kill', async () => {
    mockExit(0);
    vi.mocked(runCommandViaShell).mockClear();
    const sandbox = await agentcore({ region: 'us-west-2' }).sandbox.create();
    expect(await sandbox.runCommand('make')).toMatchObject({ exitCode: 0, stdout: 'job' });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toMatchObject({ timeout: undefined });
    await sandbox.runCommand('make', { timeout: 3_600_000 });
    expect(vi.mocked(runCommandViaShell).mock.lastCall?.[2]).toMatchObject({ timeout: 3_600_000 });
    expect(client.commandCalls(InvokeCodeInterpreterCommand)).toHaveLength(0);
    // The job's own short requests are single executeCommand calls, bounded by `timeout -k`.
    const runner = vi.mocked(runCommandViaShell).mock.lastCall![0];
    await runner('echo inner', { timeout: 5000 });
    const command = client.commandCalls(InvokeCodeInterpreterCommand)[0].args[0].input.arguments!.command as string;
    expect(command).toContain("timeout -k 5 5 sh -c 'echo inner'");
  });
});
