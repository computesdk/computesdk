// Shared package and changeset classification for the two npm release flows.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { getPackagesSync } from '@manypkg/get-packages';
import parseChangeset from '@changesets/parse';
import semver from 'semver';

export const dependencyFields = ['dependencies', 'optionalDependencies', 'peerDependencies'];

export function workspaceDependencies(manifest) {
  return dependencyFields.flatMap(field =>
    Object.entries(manifest[field] ?? {}).filter(([, spec]) => spec.startsWith('workspace:'))
      .map(([name, spec]) => ({ field, name, spec })),
  );
}

export function releasePackages() {
  const workspace = getPackagesSync(process.cwd());
  const packages = new Map(workspace.packages.map(pkg => [pkg.packageJson.name, pkg]));
  const providers = new Set();
  // The workbench consumes adapters but is itself a developer tool.
  let previousSize;
  do {
    previousSize = providers.size;
    for (const [name, { packageJson }] of packages) {
      if (packageJson.private || name === '@computesdk/workbench') continue;
      if (workspaceDependencies(packageJson).some(dep =>
        dep.name === '@computesdk/provider' || providers.has(dep.name),
      )) providers.add(name);
    }
  } while (providers.size !== previousSize);
  return { workspace, packages, providers };
}

export function readChangesets() {
  return readdirSync('.changeset')
    .filter(file => file.endsWith('.md') && file !== 'README.md')
    .map(file => {
      const path = `.changeset/${file}`;
      const parsed = parseChangeset(readFileSync(path, 'utf8'));
      return { id: file.slice(0, -3), path, ...parsed };
    });
}

export function readAt(commit, path) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) return undefined;
  const result = spawnSync('git', ['show', `${commit}:${path}`], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout : undefined;
}

export function hasReleaseNote(commit, change, release) {
  const contents = readAt(commit, change.path);
  if (!contents) return false;
  const { releases, summary } = parseChangeset(contents);
  return summary === change.summary && releases.some(({ name, type }) =>
    name === release.name && type === release.type,
  );
}

const registry = new Map();

export function publishedManifest(name, version = 'latest') {
  const key = `${name}@${version}`;
  if (!registry.has(key)) {
    registry.set(key, (async () => {
      const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}/${version}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${key}`);
      return response.json();
    })());
  }
  return registry.get(key);
}

/**
 * The highest stable version ever published for `name`, which can be above
 * its `latest` tag (a package whose version line restarted). npm refuses to
 * publish a lower version as the implicit `latest`, and pnpm/yarn resolve a
 * range to the highest match, so a release continues from this one.
 */
export async function highestPublishedVersion(name) {
  const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, {
    cache: 'no-store',
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${name}`);
  const { versions = {} } = await response.json();
  return semver.maxSatisfying(Object.keys(versions), '*');
}

export function dependencyPin(spec, version) {
  switch (spec) {
    case 'workspace:*': return version;
    case 'workspace:^': return `^${version}`;
    case 'workspace:~': return `~${version}`;
    default:
      throw new Error(`Unsupported provider workspace dependency ${spec}`);
  }
}
