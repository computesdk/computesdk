import { describe, expect, it } from 'vitest';
import { ec2Firecrab } from '../index';

describe('ec2-firecrab commandLimit', () => {
  it('declares no command limit with the 15 min default command timeout', () => {
    const provider = ec2Firecrab({});
    expect(provider.sandbox.commandLimit).toEqual({ unbounded: true, defaultMs: 900_000 });
    expect(provider.instances.commandLimit).toEqual({ unbounded: true, defaultMs: 900_000 });
  });
});
