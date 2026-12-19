import { Sandbox as E2BSandbox } from 'e2b';
import { expect, it } from 'vitest';
import { BeadSandbox } from '../sandbox';

const options = {
  domain: 'bead.run',
  sandboxId: 'test-sandbox',
  envdVersion: '0.5.7',
  envdAccessToken: 'test-envd-token',
  debug: false,
};

class InspectableSandbox extends BeadSandbox {
  guestOrigin(): string {
    return this.connectionConfig.getSandboxUrl(this.sandboxId, {
      envdPort: this.envdPort,
      sandboxDomain: this.sandboxDomain,
    });
  }
}

it.each([
  ['node.bead.run', 'https://sandbox.node.bead.run'],
  ['bead.run', 'https://49983-test-sandbox.bead.run'],
  ['foreign.example', 'https://49983-test-sandbox.foreign.example'],
  [undefined, 'https://49983-test-sandbox.bead.run'],
])('selects the guest origin for %s', (sandboxDomain, expected) => {
  expect(new InspectableSandbox({ ...options, sandboxDomain }).guestOrigin()).toBe(expected);
});

it.each(['uploadUrl', 'downloadUrl'] as const)('%s keeps the signed path and query on the direct host', async (method) => {
  const sandboxDomain = 'node.bead.run';
  const original = new E2BSandbox({
    ...options, sandboxDomain, sandboxUrl: 'https://sandbox.node.bead.run',
  });
  const sandbox = new BeadSandbox({ ...options, sandboxDomain });
  const path = '/home/user/file with spaces.txt';
  const expected = new URL(await original[method](path, { user: 'user' }));
  expect(expected.searchParams.get('signature')).toBeTruthy();
  expected.hostname = '49983-test-sandbox.node.bead.run';
  expect(await sandbox[method](path, { user: 'user' })).toBe(expected.toString());
});
