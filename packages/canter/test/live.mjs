import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCompute } from '@computesdk/provider';
import { canter } from '@computesdk/canter';

// This test provisions one real VM. Run only in an isolated Canter workspace.
test('Canter direct provider lifecycle', { skip: process.env.CANTER_LIVE_TEST !== '1' }, async t => {
  const compute = createCompute({ defaultProvider: canter() });
  const name = 'computesdk-test-' + randomUUID();
  const before = await compute.instances.list();
  assert.equal(before.length, 0, 'Use an empty workspace for this test');
  const started = Date.now();
  const mark = text => t.diagnostic(`${Date.now() - started} ms: ${text}`);
  let admitted;
  const creating = compute.instances.create({
    name, sizeClass: 'xs', envs: { CANTER_TEST_MARKER: 'present' },
  });
  // Attach the rejection handler immediately while we check the starting VM.
  const result = creating.then(instance => ({ instance }), error => ({ error }));
  let queued;
  try {
    for (let i = 0; i < 15; i++) {
      const ready = await Promise.race([result, delay(1000)]);
      if (ready) break;
      const [pending] = await compute.sandbox.list();
      if (!pending) continue;
      const info = await pending.getInfo();
      if (info.metadata?.name !== name) continue;
      admitted = pending.instanceId;
      if (['queued', 'provisioning'].includes(info.metadata.phase)) {
        mark('issuing one command during ' + info.metadata.phase);
        queued = pending.runCommand('printf "%s" "$CANTER_TEST_MARKER"', { timeout: 150_000 })
          .then(value => ({ value }), error => ({ error }));
      }
      break;
    }

    const response = await result;
    if (response.error) throw response.error;
    const box = response.instance;
    if (admitted) assert.equal(box.instanceId, admitted);
    mark('create returned');
    const node = await box.runCommand('node -v', { timeout: 30_000 });
    assert.equal(node.exitCode, 0);
    assert.match(node.stdout.trim(), /^v\d+\.\d+\.\d+$/);
    mark('first post-create command returned ' + node.stdout.trim());
    if (queued) {
      const finished = await queued;
      if (finished.error) throw finished.error;
      assert.equal(finished.value.exitCode, 0);
      assert.equal(finished.value.stdout, 'present');
      mark('verified startup command output');
    }
    const found = await compute.instances.getById(box.instanceId);
    const details = await found.getInfo();
    assert.equal(details.status, 'running');
    assert.equal(details.metadata.tier, 'free');
    assert.equal(details.metadata.size, 'free-1x1');
    assert.equal(details.metadata.name, name);
    const fs = found.filesystem;
    const file = '/workspace/a file.txt';
    await fs.writeFile(file, 'héllo 🌍\n');
    assert.equal(await fs.readFile(file), 'héllo 🌍\n');
    const out = [], err = [];
    const command = await found.runCommand(
      'printf "%s:" "$TEST_ARG"; cat "a file.txt"; printf "intentional" >&2; exit 7',
      { env: { TEST_ARG: 'ok' }, cwd: '/workspace', onStdout: s => out.push(s), onStderr: s => err.push(s) },
    );
    assert.equal(command.exitCode, 7);
    assert.equal(command.stdout, 'ok:héllo 🌍\n');
    assert.equal(command.stderr, 'intentional');
    assert.equal(out.join(''), command.stdout);
    assert.equal(err.join(''), command.stderr);
    mark('verified lookup, file IO, cwd, env, both output streams and exit 7');
    const timed = await box.runCommand('sleep 10', { timeout: 1000 });
    assert.equal(timed.exitCode, 124);
    assert.equal((await box.runCommand('printf alive')).stdout, 'alive');
    mark('verified timeout and subsequent command');
  } finally {
    const { instance } = await result;
    if (instance) {
      const start = performance.now();
      await instance.destroy();
      const destroyMs = performance.now() - start;
      mark(`destroy() returned in ${destroyMs.toFixed(1)} ms at ${new Date().toISOString()}`);
      const fresh = createCompute({ defaultProvider: canter() });
      assert.equal(await fresh.instances.getById(instance.instanceId), null);
      assert.equal((await fresh.instances.list()).length, 0);
      await assert.rejects(instance.getInfo(), /no longer exists/);
      await assert.rejects(instance.runCommand('printf stale'), error => [404, 409].includes(error.status));
      mark('verified removal across clients and rejection of commands on the old handle');
    }
  }
});
