import { describe, it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { startShellProcess, type CommandRunner } from '../shell-process.js'

/** A box with a slower `dd`, standing in for a busy sandbox. */
function slowDdRunner(): CommandRunner {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csdk-drain-'))
  const bin = path.join(root, 'bin')
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(bin)
  fs.mkdirSync(tmp)
  const slowDd = path.join(bin, 'dd')
  fs.writeFileSync(slowDd, '#!/bin/sh\nsleep 0.5\nPATH=${PATH#*:} exec dd "$@"\n')
  fs.chmodSync(slowDd, 0o755)
  return (command) =>
    new Promise((resolve, reject) => {
      const started = Date.now()
      const child = spawn('/bin/sh', ['-c', command], {
        env: { ...process.env, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c) => { stdout += String(c) })
      child.stderr.on('data', (c) => { stderr += String(c) })
      child.on('error', reject)
      child.on('close', (code) => resolve({ stdout, stderr, exitCode: code ?? -1, durationMs: Date.now() - started }))
    })
}

describe('shell process tier output draining', () => {
  it('keeps draining while the log is still growing on a slow box', async () => {
    const proc = await startShellProcess(slowDdRunner(), 'seq 1 20000')
    const result = await proc.wait({ timeout: 60_000 })
    expect(result.exitCode).toBe(0)
    const lines = result.stdout.split('\n')
    expect(lines.length - 1).toBe(20000)
    expect(lines[0]).toBe('1')
    expect(lines[lines.length - 2]).toBe('20000')
  }, 80_000)

  it('still exits when an idle background child holds the pipe open', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csdk-idle-'))
    const runner: CommandRunner = (command) => {
      return new Promise((resolve, reject) => {
        const started = Date.now()
        const child = spawn('/bin/sh', ['-c', command], { env: { ...process.env, TMPDIR: root } })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (c) => { stdout += String(c) })
        child.stderr.on('data', (c) => { stderr += String(c) })
        child.on('error', reject)
        child.on('close', (code) => resolve({ stdout, stderr, exitCode: code ?? -1, durationMs: Date.now() - started }))
      })
    }
    const started = Date.now()
    const proc = await startShellProcess(runner, '(sleep 20) & echo done')
    const result = await proc.wait({ timeout: 20_000 })
    expect(result).toMatchObject({ exitCode: 0, stdout: 'done\n' })
    expect(Date.now() - started).toBeLessThan(15_000)
  }, 30_000)
})
