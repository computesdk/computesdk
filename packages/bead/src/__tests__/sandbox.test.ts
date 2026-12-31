import { E2B } from '@beadrun/sdk/sandbox';
import { expect, it } from 'vitest';
import { BeadSandbox } from '../sandbox';

const options = {
  domain: 'bead.run',
  sandboxId: 'a4d76e7e-73ca-47c2-92aa-3d042cedd21e',
  envdVersion: '0.5.7',
  envdAccessToken: 'test-envd-token',
  debug: false,
};

it.each([
  ['node.bead.run', 'https://sandbox.node.bead.run'],
  ['bead.run', 'https://49983-a4d76e7e-73ca-47c2-92aa-3d042cedd21e.bead.run'],
  ['foreign.example', 'https://49983-a4d76e7e-73ca-47c2-92aa-3d042cedd21e.bead.run'],
  [undefined, 'https://49983-a4d76e7e-73ca-47c2-92aa-3d042cedd21e.bead.run'],
])('selects the guest origin for %s', (sandboxDomain, expected) => {
  expect(new BeadSandbox({ ...options, sandboxDomain })).toHaveProperty('envdApiUrl', expected);
});

it.each(['uploadUrl', 'downloadUrl'] as const)('%s keeps the signed path and query on the direct host', async (method) => {
  const sandboxDomain = 'node.bead.run';
  const { Sandbox } = new E2B();
  const original = new Sandbox(options);
  const sandbox = new BeadSandbox({ ...options, sandboxDomain });
  const path = '/home/user/file with spaces.txt';
  const expected = new URL(await original[method](path, { user: 'user' }));
  expect(expected.searchParams.get('signature')).toBeTruthy();
  expected.hostname = '49983-a4d76e7e-73ca-47c2-92aa-3d042cedd21e.node.bead.run';
  expect(await sandbox[method](path, { user: 'user' })).toBe(expected.toString());
});
