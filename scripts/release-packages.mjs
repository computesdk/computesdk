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

function cached(key, load) {
  if (!registry.has(key)) registry.set(key, load());
  return registry.get(key);
}

async function registryJson(path, key) {
  const response = await fetch(`https://registry.npmjs.org/${path}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm registry returned ${response.status} for ${key}`);
  return response.json();
}

// The registry key of the highest published release, or undefined when nothing
// stable is published. Prereleases are skipped because npm never moves `latest`
// onto one, so they cannot make a planned release unpublishable. Deprecated
// versions still count: they are published, and they are what npm would compare
// a new `latest` against.
export function highestPublishedVersion(versions = {}) {
  return Object.keys(versions)
    .flatMap(version => {
      let parsed;
      try {
        parsed = new semver.SemVer(version);
      } catch {
        return [];
      }
      return parsed.prerelease.length ? [] : [{ version, parsed }];
    })
    .sort((a, b) => b.parsed.compare(a.parsed))[0]?.version;
}

// The npm packument for a package — every published version, plus the
// dist-tags — or null when npm does not have the package.
function publishedPackument(name) {
  return cached(`${name}@latest`, () =>
    registryJson(name.replace('/', '%2f'), `${name}@latest`));
}

// Every published version of a package, keyed by version, or {} when npm does
// not have the package.
export async function publishedVersions(name) {
  return (await publishedPackument(name))?.versions ?? {};
}

// A package's `latest` dist-tag can fall behind higher published versions — a
// package that was removed and later re-added starts a fresh, lower version
// line while the old one stays on npm. Planning a patch bump off that stale tag
// is what npm rejects ("previously published version X is higher than the new
// version Y"), so plan from the highest published version instead.
export async function publishedManifest(name, version = 'latest') {
  if (version !== 'latest') {
    return cached(`${name}@${version}`, () =>
      registryJson(`${name.replace('/', '%2f')}/${version}`, `${name}@${version}`));
  }
  const packument = await publishedPackument(name);
  const versions = packument?.versions ?? {};
  const highest = highestPublishedVersion(versions);
  return versions[highest] ?? versions[packument?.['dist-tags']?.latest] ?? null;
}

// npm refuses to implicitly move `latest` onto a version that is not higher
// than the highest published one, and it does so after the run has already
// published earlier packages. Fail while planning instead. The highest
// published version is read from the registry rather than from the manifest
// planning used, so a stale view of npm cannot slip through.
export async function assertVersionAdvances(name, version) {
  const planned = semver.valid(version);
  // `highestPublishedVersion` never returns a prerelease.
  const published = highestPublishedVersion(await publishedVersions(name));
  // Prereleases publish under their own tag, so npm never moves `latest` for
  // them, and a package npm does not have has no tag to move.
  if (!planned || !published || semver.prerelease(planned)) return;
  if (semver.gt(planned, published)) return;
  throw new Error(
    `Cannot plan ${name}@${version}: the highest published version is ${published}, and npm ` +
    'refuses to move the "latest" tag back to a lower version. Publish a version above ' +
    `${published} (a higher changeset release type, or an aligned checked-in version).`,
  );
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
