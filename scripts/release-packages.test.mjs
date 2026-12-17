import assert from 'node:assert/strict';
import test from 'node:test';
import semver from 'semver';
import { assertVersionAdvances, highestPublishedVersion, publishedManifest } from './release-packages.mjs';

// Every fixture uses its own package name: `publishedManifest` caches per
// package and version for the lifetime of the process.
function packument(versions, latest) {
  return { 'dist-tags': latest === undefined ? {} : { latest }, versions };
}

function serve(t, routes) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(String(url));
    const route = routes[String(url)];
    if (route === undefined) return new Response('not found', { status: 404 });
    if (typeof route === 'number') return new Response('registry error', { status: route });
    return new Response(JSON.stringify(route), { status: 200 });
  });
  return calls;
}

const registryUrl = name => `https://registry.npmjs.org/${name.replace('/', '%2f')}`;

test('plans from the highest published version when the latest tag lags behind', async t => {
  // @computesdk/render: latest is 1.0.21 while 1.3.2 is published.
  const name = '@fixture/latest-behind';
  const calls = serve(t, {
    [registryUrl(name)]: packument({
      '1.0.21': { name, version: '1.0.21' },
      '1.2.22': { name, version: '1.2.22' },
      '1.3.2': { name, version: '1.3.2' },
    }, '1.0.21'),
  });

  const manifest = await publishedManifest(name);

  assert.equal(manifest.version, '1.3.2');
  assert.deepEqual(calls, [registryUrl(name)]);
});

test('picks the numerically highest version out of many releases', () => {
  assert.equal(highestPublishedVersion({
    '1.2.9': {},
    '1.9.0': {},
    '1.10.0': {},
    '1.10.1': {},
    '1.11.0-beta.1': {},
  }), '1.10.1');
});

test('ignores prereleases and invalid version keys', () => {
  assert.equal(highestPublishedVersion({
    '1.0.0': {},
    'not-a-version': {},
    '': {},
    '1.0.1-beta.2': {},
  }), '1.0.0');
  assert.equal(highestPublishedVersion({}), undefined);
  assert.equal(highestPublishedVersion({ '1.0.0-rc.1': {} }), undefined);
});

test('returns the published manifest of the highest version', async t => {
  const name = '@fixture/highest-manifest';
  serve(t, {
    [registryUrl(name)]: packument({
      '0.1.0': { name, version: '0.1.0', gitHead: 'a'.repeat(40) },
      '0.2.0': { name, version: '0.2.0', gitHead: 'b'.repeat(40) },
    }, '0.1.0'),
  });

  assert.equal((await publishedManifest(name)).gitHead, 'b'.repeat(40));
});

test('falls back to the latest tag when only prereleases are published', async t => {
  const name = '@fixture/prerelease-only';
  serve(t, {
    [registryUrl(name)]: packument({
      '2.0.0-beta.1': { name, version: '2.0.0-beta.1' },
    }, '2.0.0-beta.1'),
  });

  assert.equal((await publishedManifest(name)).version, '2.0.0-beta.1');
});

test('a package npm does not have plans from its checked-in version instead', async t => {
  const name = '@fixture/unpublished';
  const calls = serve(t, {});

  assert.equal(await publishedManifest(name), null);
  assert.deepEqual(calls, [registryUrl(name)]);
});

test('a packument without versions has nothing to plan from', async t => {
  const name = '@fixture/no-versions';
  serve(t, { [registryUrl(name)]: { versions: {} } });

  assert.equal(await publishedManifest(name), null);
});

test('throws a clear error when the registry fails', async t => {
  const name = '@fixture/broken';
  serve(t, { [registryUrl(name)]: 500 });

  await assert.rejects(publishedManifest(name), /npm registry returned 500 for @fixture\/broken@latest/);
});

test('an explicit version still uses the version endpoint, cached per version', async t => {
  const name = '@fixture/exact-version';
  const calls = serve(t, {
    [`${registryUrl(name)}/2.0.0`]: { name, version: '2.0.0' },
    [registryUrl(name)]: packument({ '2.0.0': { name, version: '2.0.0' } }, '2.0.0'),
  });

  assert.equal((await publishedManifest(name, '2.0.0')).version, '2.0.0');
  assert.equal((await publishedManifest(name, '2.0.0')).version, '2.0.0');
  assert.equal((await publishedManifest(name)).version, '2.0.0');
  assert.deepEqual(calls, [`${registryUrl(name)}/2.0.0`, registryUrl(name)]);
});

test('an unpublished explicit version resolves to no manifest', async t => {
  const name = '@fixture/exact-unpublished';
  serve(t, {});

  assert.equal(await publishedManifest(name, '9.9.9'), null);
});

test('the planning guard rejects a version that cannot move the latest tag forward', async t => {
  // The render case: npm's highest published version is 1.3.2, so a patch bump
  // of the stale 1.0.21 latest tag (1.0.22) must not be planned.
  serve(t, {
    [registryUrl('@computesdk/render')]: packument({
      '1.0.21': { version: '1.0.21' },
      '1.3.2': { version: '1.3.2' },
    }, '1.0.21'),
  });

  await assert.rejects(assertVersionAdvances('@computesdk/render', '1.0.22'), error => {
    assert.match(error.message, /@computesdk\/render@1\.0\.22/);
    assert.match(error.message, /highest published version is 1\.3\.2/);
    return true;
  });
  await assert.rejects(assertVersionAdvances('@computesdk/render', '1.3.2'), /latest/);
});

test('the planning guard allows anything above the highest published version', async t => {
  const name = '@fixture/guard-advances';
  serve(t, { [registryUrl(name)]: packument({ '1.3.2': { version: '1.3.2' } }, '1.3.2') });

  // The fixed path: 1.3.2 is the highest published version, so 1.3.3 publishes.
  const next = semver.inc('1.3.2', 'patch');
  assert.equal(next, '1.3.3');
  await assert.doesNotReject(assertVersionAdvances(name, next));
});

test('the planning guard skips packages npm does not have, and prereleases', async t => {
  const unpublished = '@fixture/guard-unpublished';
  const prereleaseOnly = '@fixture/guard-prerelease-only';
  const releaseLine = '@fixture/guard-release-line';
  serve(t, {
    [registryUrl(prereleaseOnly)]: packument({ '2.0.0-beta.1': { version: '2.0.0-beta.1' } }, '2.0.0-beta.1'),
    [registryUrl(releaseLine)]: packument({ '2.0.0': { version: '2.0.0' } }, '2.0.0'),
  });

  // A first release has nothing to move `latest` away from.
  await assert.doesNotReject(assertVersionAdvances(unpublished, '1.0.0'));
  // npm compares `latest` against stable versions only, so a package with
  // prereleases alone cannot block a stable release.
  await assert.doesNotReject(assertVersionAdvances(prereleaseOnly, '1.0.0'));
  // Prereleases publish under their own tag, so they never move `latest`.
  await assert.doesNotReject(assertVersionAdvances(releaseLine, '2.0.0-next.0'));
});
