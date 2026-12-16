import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Command timeouts: one gateway exec is a Cloud Run request (300 s by default),
// so a stateful command with no timeout, or one over 240 s, runs as a shell job;
// a short timeout stays one exec, which the gateway kills in the sandbox.
const mocks = vi.hoisted(() => ({ viaShell: vi.fn() }))

vi.mock('@computesdk/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@computesdk/provider')>()),
  runCommandViaShell: mocks.viaShell,
}))

import { ShellProcessUnsupportedError } from '@computesdk/provider'
import { cloudRun } from '../index'

const fetchMock = vi.fn()
/** The exec requests, after getById's info lookup. */
const execCalls = () => fetchMock.mock.calls.filter(([url]) => /\/(exec|do)$/.test(String(url)))

async function sandbox(executionMode: 'stateful' | 'ephemeral' = 'stateful') {
  const provider = cloudRun({ sandboxUrl: 'http://gateway.test', sandboxSecret: 'x', executionMode })
  return (await provider.sandbox.getById('sb-1'))!
}

describe('cloud-run runCommand timeout', () => {
  beforeEach(() => {
    mocks.viaShell.mockReset()
    fetchMock.mockReset()
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ stdout: 'ok', stderr: '', exitCode: 0 }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('runs a stateful command with no timeout as a shell job (no exec deadline)', async () => {
    mocks.viaShell.mockResolvedValue({ stdout: 'done', stderr: '', exitCode: 0, durationMs: 1 })
    const result = await (await sandbox()).runCommand('sleep 1000')
    expect(result.exitCode).toBe(0)
    expect(mocks.viaShell).toHaveBeenCalledWith(expect.any(Function), 'sleep 1000', expect.not.objectContaining({ timeout: expect.anything() }))
  })

  it('runs a timeout over one exec as a shell job, which returns 124 on timeout', async () => {
    mocks.viaShell.mockResolvedValue({ stdout: '', stderr: '', exitCode: 124, durationMs: 1 })
    const result = await (await sandbox()).runCommand('sleep 1000', { timeout: 600_000 })
    expect(result.exitCode).toBe(124)
    expect(mocks.viaShell).toHaveBeenCalledWith(expect.any(Function), 'sleep 1000', expect.objectContaining({ timeout: 600_000 }))

    // The shell tier's own execs go to the gateway with their deadline.
    const run = mocks.viaShell.mock.calls[0][0]
    await run('echo hi', { timeout: 55_000 })
    expect(JSON.parse(execCalls()[0][1].body)).toMatchObject({ command: 'echo hi', timeout: 55_000 })
  })

  it('sends a short timeout to the gateway in one exec, which kills the command in the sandbox', async () => {
    await (await sandbox()).runCommand('sleep 1000', { timeout: 10_000 })
    expect(mocks.viaShell).not.toHaveBeenCalled()
    expect(JSON.parse(execCalls()[0][1].body)).toMatchObject({ command: 'sleep 1000', timeout: 10_000 })
  })

  it('falls back to one exec when the sandbox lacks the shell tier tools', async () => {
    mocks.viaShell.mockRejectedValue(new ShellProcessUnsupportedError('setsid'))
    const result = await (await sandbox()).runCommand('echo ok')
    expect(result).toMatchObject({ stdout: 'ok', exitCode: 0 })
    expect(execCalls()).toHaveLength(1)
  })

  it('keeps an ephemeral command in one exec (each exec is a fresh sandbox)', async () => {
    await (await sandbox('ephemeral')).runCommand('echo ok')
    expect(mocks.viaShell).not.toHaveBeenCalled()
    expect(execCalls()[0][0]).toBe('http://gateway.test/v1/sandbox/do')
  })
})
