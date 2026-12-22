import { afterEach, describe, expect, it, vi } from 'vitest';
import { heaven } from '../index';

const accepted = { sandbox: 'sb_1', ticket: 'ticket_1', pending: true, phase: 'queued' };
const ready = { ...accepted, pending: false, phase: 'running' };
const closed = { ...ready, phase: 'closed', outcome: 'destroyed' };
const project = { apiKey: 'hprj_example', domain: 'fixture.invalid' };

function fixture(...answers: (object | Error)[]) {
  const calls: { path: string; method: string; body: unknown; operation: string | null }[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(url.origin).toBe('https://fixture.invalid');
    expect(headers.get('Authorization')).toBe('Bearer hprj_example');
    calls.push({ method: init.method!, path: url.pathname, operation: headers.get('Idempotency-Key'),
      body: init.body ? JSON.parse(String(init.body)) : null });
    const answer = answers.shift();
    if (!answer) throw new Error('Unexpected request');
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer : Response.json(answer, { status: 'pending' in answer && answer.pending ? 202 : 200 });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Heaven projects', () => {
  it('waits for readiness, runs the command and destroys by stable ID', async () => {
    const calls = fixture(accepted, ready, { job: 'job1', output: btoa('ok'), pending: false, exit_code: 0 }, ready, closed);
    const instance = await heaven(project).sandbox.create({ name: 'demo', sizeClass: 'lg', timeout: 60500 });
    expect(instance.instanceId).toBe(ready.sandbox);
    expect(await instance.runCommand('echo ok')).toMatchObject({ stdout: 'ok', exitCode: 0 });
    await instance.destroy();
    expect(calls.map(c => c.method + ' ' + c.path)).toEqual([
      'POST /v1/sandboxes', 'GET /v1/sandbox-tickets/ticket_1', 'POST /v1/sandboxes/sb_1/exec',
      'GET /v1/sandboxes/sb_1', 'DELETE /v1/sandboxes/sb_1',
    ]);
    expect(calls[0].body).toEqual({ name: 'demo', size: 'medium', seconds: 61 });
    expect(calls[2].body).toMatchObject({ command: 'echo ok', job: calls[2].operation });
    const ids = calls.filter(c => c.method !== 'GET').map(c => c.operation);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });

  it('creates a Small project sandbox for the benchmark size class', async () => {
    const calls = fixture(ready);
    await heaven(project).sandbox.create({ sizeClass: 'md' });
    expect(calls[0].body).toEqual({ size: 'small' });
  });

  it('uses the environment project key and preserves the real command exit code', async () => {
    vi.stubEnv('HEAVEN_API_KEY', project.apiKey);
    const calls = fixture(ready, { job: 'job2', output: btoa('node: not found'), pending: false, exit_code: 127 });
    const box = await heaven({ domain: project.domain }).instances.create();
    expect(calls[0].body).toEqual({});
    expect(await box.runCommand('node -v')).toMatchObject({ exitCode: 127, stdout: 'node: not found' });
  });

  it.each([
    { listening: ['onStderr'], heard: 'onStderr' },
    { listening: ['onStdout'], heard: 'onStdout' },
    { listening: ['onStdout', 'onStderr'], heard: 'onStdout' },
  ])('streams the combined output once to $heard with $listening', async ({ listening, heard }) => {
    const bytes = new TextEncoder().encode('one é two');
    const part = (from: number, to: number) => ({
      output: btoa(String.fromCharCode(...bytes.slice(from, to))), next: to, pending: to < bytes.length,
    });
    // The first read ends inside a character.
    fixture(ready, { job: 'job3', output: '', pending: true }, part(0, 5), part(5, bytes.length),
      { job: 'job3', output: btoa(String.fromCharCode(...bytes)), pending: false, exit_code: 3 });
    const box = await heaven(project).instances.create();
    const seen: string[] = [];
    const callbacks = Object.fromEntries(listening.map(name => [name, (text: string) => seen.push(`${name}:${text}`)]));
    expect(await box.runCommand('build', callbacks)).toMatchObject({ exitCode: 3, stdout: 'one é two', stderr: '' });
    expect(seen).toEqual([`${heard}:one `, `${heard}:é two`]);
  });

  it('reuses the create operation after a lost reply', async () => {
    const calls = fixture(new TypeError('lost reply'), ready);
    const box = await heaven(project).instances.create();
    expect(box.instanceId).toBe(ready.sandbox);
    expect(calls).toHaveLength(2);
    expect(calls[0].operation).toBeTruthy();
    expect(calls[1]).toEqual(calls[0]);
  });

  it('cancels a queued ticket when its readiness wait expires', async () => {
    const calls = fixture(accepted, { ...closed, outcome: 'cancelled' });
    await expect(heaven({ ...project, createTimeoutMs: 5 }).instances.create()).rejects.toMatchObject({ name: 'SandboxTimeout' });
    expect(calls.map(c => c.path)).toEqual(['/v1/sandboxes', '/v1/sandbox-tickets/ticket_1/cancel']);
  });

  it('deletes only the accepted sandbox when dispatch beats cancellation', async () => {
    const conflict = Response.json({ code: 'conflict', error: 'already dispatched' }, { status: 409 });
    const calls = fixture(accepted, conflict, closed);
    await expect(heaven({ ...project, createTimeoutMs: 5 }).instances.create({ name: 'demo' })).rejects.toMatchObject({ name: 'SandboxTimeout' });
    expect(calls[2]).toMatchObject({ method: 'DELETE', path: '/v1/sandboxes/sb_1' });
  });

  it('keeps a project refusal on the project API', async () => {
    const calls = fixture(Response.json({ code: 'denied', error: 'no permission' }, { status: 403 }));
    await expect(heaven(project).instances.create()).rejects.toMatchObject({ status: 403 });
    expect(calls.map(c => c.path)).toEqual(['/v1/sandboxes']);
  });

  it('refuses pool and unsupported size options before asking for capacity', async () => {
    const calls = fixture();
    expect(() => heaven({ ...project, pool: 'old' })).toThrow(/Omit pool/);
    const provider = heaven(project);
    await expect(provider.instances.create({ sizeClass: 'xs' })).rejects.toThrow();
    await expect(provider.instances.create({ size: 'large', snapshotId: 'saved' })).rejects.toThrow(/snapshot/);
    expect(calls).toEqual([]);
  });
});
