// One opt-in, billable, end-to-end test against the built provider.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { compute } from 'computesdk'
import { dedalus } from './dist/index.mjs'

const provider = dedalus({ autosleep: '300s' })
compute.setConfig({ providers: [provider], fallbackOnError: false })
const start = Date.now()
const pass = step => console.log(`PASS ${step} (${Date.now() - start} ms elapsed)`)
const before = await provider.instances.list()
pass('authenticated list')
const vm = await compute.instances.create({ provider: 'dedalus', sizeClass: 'xs' })
const id = vm.instanceId
assert.ok(id && !before.some(item => item.instanceId === id), 'Expected a new machine ID')
try {
  assert.equal(vm.provider, 'dedalus')
  assert.equal((await vm.getInfo()).status, 'running')
  pass('routed create and readiness')
  const attached = await compute.instances.getById(id)
  assert.equal(attached?.instanceId, id)
  assert.ok((await provider.instances.list()).some(item => item.instanceId === id))
  pass('lookup and list')
  const result = await attached.runCommand('sudo -n id -u && pwd && printf "%s" "$MESSAGE"', {
    cwd: '/tmp', env: { MESSAGE: 'ComputeSDK $HOME' },
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout.trim(), '0\n/tmp\nComputeSDK $HOME')
  pass('sudo, cwd and env')
  const failure = await vm.runCommand('echo expected >&2; exit 17')
  assert.equal(failure.exitCode, 17)
  assert.equal(failure.stderr.trim(), 'expected')
  pass('nonzero exit and stderr')
  const path = '/root/compute sdk.txt'
  await vm.filesystem.writeFile(path, 'before sleep')
  assert.equal(await vm.filesystem.readFile(path), 'before sleep')
  pass('filesystem')
  await vm.pause()
  assert.equal((await vm.getInfo()).status, 'stopped')
  pass('paused')
  await vm.resume()
  assert.equal(await vm.filesystem.readFile(path), 'before sleep')
  pass('resumed with persistent file')
  const url = await vm.getUrl({ port: 3000 })
  assert.equal(new URL(url).protocol, 'https:')
  assert.equal(await vm.getUrl({ port: 3000 }), url)
  pass('private HTTPS URL and reuse')
} finally {
  await vm.destroy()
  for (let i = 0; i < 60; i++) {
    if (!(await provider.instances.getById(id))) break
    await delay(1000)
  }
  assert.equal(await provider.instances.getById(id), null, `Check cleanup of ${id}`)
  pass('destroy and verify')
}
