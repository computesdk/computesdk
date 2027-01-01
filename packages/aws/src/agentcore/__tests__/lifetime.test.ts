import { mockClient } from 'aws-sdk-client-mock';
import {
  BedrockAgentCoreClient,
  InvokeCodeInterpreterCommand,
  StartCodeInterpreterSessionCommand,
} from '@aws-sdk/client-bedrock-agentcore';
import { beforeEach, describe, expect, it } from 'vitest';
import { agentcore } from '../index';

const client = mockClient(BedrockAgentCoreClient);

beforeEach(() => {
  client.reset();
  client.on(StartCodeInterpreterSessionCommand).resolves({ sessionId: 's-1', createdAt: new Date() });
});

const sessionTimeout = () => client.commandCalls(StartCodeInterpreterSessionCommand)[0].args[0].input.sessionTimeoutSeconds;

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

  it('prefers create timeout over config and sends either past 8 h unchanged', async () => {
    await agentcore({ region: 'us-west-2', sessionTimeoutSeconds: 1200 }).sandbox.create({ timeout: 60_000 });
    expect(sessionTimeout()).toBe(60);
    client.resetHistory();
    await agentcore({ region: 'us-west-2', sessionTimeoutSeconds: 99_999 }).sandbox.create();
    expect(sessionTimeout()).toBe(99_999);
    client.resetHistory();
    await agentcore({ region: 'us-west-2' }).sandbox.create({ timeout: 9 * 3_600_000 });
    expect(sessionTimeout()).toBe(32_400);
  });

  it('reports the session timeout from getInfo', async () => {
    const sandbox = await agentcore({ region: 'us-west-2' }).sandbox.create({ timeout: 120_000 });
    expect((await sandbox.getInfo()).timeout).toBe(120_000);
  });
});
