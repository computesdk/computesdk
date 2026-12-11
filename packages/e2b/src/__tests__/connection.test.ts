import { expect, it, vi } from 'vitest';
import { e2b } from '../index';

const { create, connect, list, kill } = vi.hoisted(() => {
  const kill = vi.fn();
  const sandbox = { sandboxId: 'sbx-1', kill };
  return {
    create: vi.fn().mockResolvedValue(sandbox),
    connect: vi.fn().mockResolvedValue(sandbox),
    list: vi.fn().mockReturnValue({ hasNext: false }),
    kill,
  };
});
vi.mock('e2b', () => ({ Sandbox: { create, connect, list } }));

it('uses the configured backend and its key throughout the sandbox lifecycle', async () => {
  const config = { apiKey: 'compatible-token', domain: 'sandbox.example.com', apiUrl: 'https://control.example.com' };
  const { instances } = e2b(config);
  await instances.create();
  expect(create).toHaveBeenCalledWith(expect.objectContaining(config));
  await instances.getById('sbx-1');
  expect(connect).toHaveBeenNthCalledWith(1, 'sbx-1', config);
  await instances.list();
  expect(list).toHaveBeenCalledWith(config);
  await instances.destroy('sbx-1');
  expect(connect).toHaveBeenNthCalledWith(2, 'sbx-1', config);
  expect(kill).toHaveBeenCalledOnce();
});
