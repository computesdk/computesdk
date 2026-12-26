import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import semver from 'semver';
import {
  dependencyPin, hasReleaseNote, highestPublishedVersion, publishedManifest, readAt, readChangesets, releasePackages,
  workspaceDependencies,
} from './release-packages.mjs';

// Fallback for packages whose legacy release predates source metadata and tags.
const rolloutBase = '1f21886594130565581e97f26d0aafbf71cb6d8c';
const dryRun = process.argv.includes('--dry-run');
const changesets = readChangesets();
const { packages, providers } = releasePackages();

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function gitObject(revision) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', revision], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function isAncestor(base, head) {
  const { status } = spawnSync('git', ['merge-base', '--is-ancestor', base, head]);
  if (status !== 0 && status !== 1) throw new Error(`Cannot compare release commits ${base} and ${head}`);
  return status === 0;
}

const head = git(['rev-parse', 'HEAD']);

function changesSince(base, dir) {
  if (!base) return true;
  const paths = git(['diff', '--name-only', '--no-renames', '-z', base, head, '--', dir]).split('\0');
  return paths.some(path => {
    if (!path) return false;
    const file = relative(dir, path);
    if (/(^|\/)(?:docs|tests?|__tests__|__mocks__|__snapshots__|fixtures)\//.test(file)) return false;
    if (/\.(?:mdx?|rst|snap)$|(^|\/)(?:licen[cs]e|notice)(?:\.|$)/i.test(file)) return false;
    if (/\.(?:spec|test)\.[^.]+$|^(?:vitest|jest|eslint|tsconfig\.test)\./.test(file)) return false;
    if (file !== 'package.json') return true;

    const before = readAt(base, path);
    if (!before) return true;
    const after = readFileSync(path, 'utf8');
    function publishFields(raw) {
      const { version, devDependencies, scripts, ...rest } = JSON.parse(raw);
      return { ...rest, build: scripts?.build };
    }
    return !isDeepStrictEqual(publishFields(before), publishFields(after));
  });
}

function notesSince(name, publishedSource) {
  return changesets.flatMap(change => {
    const release = change.releases.find(entry => entry.name === name);
    if (!release || hasReleaseNote(publishedSource, change, release)) return [];
    return [{ type: release.type, summary: change.summary }];
  });
}

const pendingCore = new Set(changesets.flatMap(change => change.releases)
  .map(({ name }) => name).filter(name => !providers.has(name)));

function coreDependencies(name, visited = new Set()) {
  if (visited.has(name)) return [];
  visited.add(name);
  const pkg = packages.get(name);
  return workspaceDependencies(pkg.packageJson).flatMap(dep => [
    ...(!providers.has(dep.name) && !visited.has(dep.name) ? [dep.name] : []),
    ...coreDependencies(dep.name, visited),
  ]);
}

const plans = new Map();
const releases = new Map();
async function planProvider(name, ancestors = []) {
  if (ancestors.includes(name)) throw new Error(`Circular provider dependency: ${[...ancestors, name].join(' -> ')}`);
  if (plans.has(name)) return plans.get(name);

  const result = (async () => {
    const { dir, packageJson } = packages.get(name);
    const published = await publishedManifest(name);
    const publishedSource = published && (
      (/^[0-9a-f]{40}$/.test(published.gitHead ?? '') && gitObject(`${published.gitHead}^{commit}`))
      || gitObject(`refs/tags/${name}@${published.version}^{commit}`)
    );
    const base = published && (publishedSource || rolloutBase);
    if (base && !isAncestor(base, head)) {
      if (!isAncestor(head, base)) throw new Error(`${name}@${published.version} was released from unrelated commit ${base}`);
      return { version: published.version };
    }

    const deps = structuredClone(packageJson);
    const pinChanges = [];
    const prerequisites = [];
    for (const { name: dependency, field, spec } of workspaceDependencies(packageJson)) {
      const target = packages.get(dependency)?.packageJson.version;
      if (!target) throw new Error(`${name} depends on missing workspace package ${dependency}`);
      const candidate = providers.has(dependency)
        ? await planProvider(dependency, [...ancestors, name])
        : { version: (await publishedManifest(dependency, target))?.version };

      if (candidate.deferred || !candidate.version) {
        console.log(`Deferring ${name} until ${dependency}@${target} is available`);
        return { deferred: true };
      }
      if (candidate.release) prerequisites.push(dependency);
      const pin = dependencyPin(spec, candidate.version);
      deps[field][dependency] = pin;
      if (published && published[field]?.[dependency] !== pin) {
        pinChanges.push(`${dependency}: ${published[field]?.[dependency] ?? 'new dependency'} → ${pin}`);
      }
    }

    const changed = changesSince(base, relative(process.cwd(), dir));
    const notes = notesSince(name, publishedSource);
    if (published && !pinChanges.length && !changed && !notes.length) {
      return { version: published.version };
    }
    const bump = ['major', 'minor'].find(type => notes.some(note => note.type === type)) ?? 'patch';
    // Continue from the highest version ever published, not just `latest`: a
    // package whose version line restarted (render: 1.3.2, then latest 1.0.21)
    // can't publish below it, and pnpm/yarn would resolve ranges to the old line.
    const highest = published ? await highestPublishedVersion(name) : null;
    const from = highest && semver.gt(highest, published.version) ? highest : published?.version;
    const version = published ? semver.inc(from, bump) : packageJson.version;
    if (!version || !semver.valid(version)) throw new Error(`Invalid release version for ${name}`);
    const core = coreDependencies(name);
    const plan = {
      version, release: true, prerequisites, dir, pinChanges, notes, published,
      buildAgainstPublished: core.some(dependency => pendingCore.has(dependency)) ? core : [],
      packageJson: { ...deps, version, gitHead: head },
    };
    releases.set(name, plan);
    return plan;
  })();
  plans.set(name, result);
  return result;
}

function pack(args, cwd) {
  return execFileSync(args[0], args.slice(1), { cwd, encoding: 'utf8' }).trim().split('\n').at(-1);
}

// A pending core changeset can expose APIs on main before they reach npm.
// Rebuild affected adapters with those runtime packages' published artifacts.
async function withPublishedCore(dependencies, publishProviders) {
  const cleanup = [];
  try {
    for (const dependency of dependencies) {
      const { dir, packageJson } = packages.get(dependency);
      const temp = mkdtempSync(join(dir, '.published-core-'));
      const dist = join(dir, 'dist');
      const backup = join(temp, 'original-dist');
      cleanup.push(() => {
        if (existsSync(backup)) {
          rmSync(dist, { recursive: true, force: true });
          renameSync(backup, dist);
        }
        rmSync(temp, { recursive: true, force: true });
      });
      const archive = pack(['npm', 'pack', `${dependency}@${packageJson.version}`, '--ignore-scripts', '--pack-destination', temp], temp);
      execFileSync('tar', ['-xzf', join(temp, archive), '-C', temp]);
      renameSync(dist, backup);
      renameSync(join(temp, 'package', 'dist'), dist);
    }
    await publishProviders();
  } finally {
    for (const restore of cleanup.reverse()) restore();
  }
}

function publish(plan) {
  const temp = mkdtempSync(join(tmpdir(), 'provider-release-'));
  const { dir, packageJson, version, notes, pinChanges, published } = plan;
  const path = join(dir, 'package.json');
  const original = readFileSync(path);
  const changelogPath = join(dir, 'CHANGELOG.md');
  const changelog = existsSync(changelogPath) ? readFileSync(changelogPath) : undefined;
  const details = [...notes.map(note => note.summary), ...pinChanges.map(change => `Update ${change}.`)];
  try {
    const packedManifest = packageJson.files
      ? { ...packageJson, files: [...new Set([...packageJson.files, 'CHANGELOG.md'])] }
      : packageJson;
    // Each automated release carries the full history in its npm tarball.
    let previous = changelog?.toString() ?? '';
    if (published?.files?.includes('CHANGELOG.md')) {
      const archive = pack([
        'npm', 'pack', `${packageJson.name}@${published.version}`,
        '--ignore-scripts', '--pack-destination', temp,
      ], temp);
      previous = execFileSync('tar', ['-xOzf', join(temp, archive), 'package/CHANGELOG.md'], {
        encoding: 'utf8',
      });
    }
    const history = previous.replace(/^# [^\r\n]*\r?\n(?:\r?\n)*/, '');
    const entry = details.map(line => `- ${line}`).join('\n') || '- Update provider.';
    writeFileSync(path, JSON.stringify(packedManifest, null, 2) + '\n');
    writeFileSync(changelogPath, `# ${packageJson.name}\n\n## ${version}\n\n${entry}\n\n${history}`);
    // pnpm converts workspace dev dependencies without mutating the lockfile.
    const archive = pack(['pnpm', 'pack', '--pack-destination', temp], dir);
    execFileSync('npm', ['publish', archive, '--access', 'public', '--tag', 'latest', '--provenance'], { stdio: 'inherit' });
  } finally {
    writeFileSync(path, original);
    if (changelog === undefined) rmSync(changelogPath);
    else writeFileSync(changelogPath, changelog);
    rmSync(temp, { recursive: true, force: true });
  }
}

// Planning visits dependencies first. Publish in that same order.
for (const name of providers) await planProvider(name);
for (const [name, plan] of releases) {
  console.log(`${dryRun ? 'Would publish' : 'Planned'} ${name}@${plan.version}`, ...plan.pinChanges);
}

if (!dryRun && releases.size) {
  const publishedCore = new Set([...releases.values()].flatMap(plan => plan.buildAgainstPublished));
  const failures = new Set();
  await withPublishedCore(publishedCore, () => {
    for (const [name, plan] of releases) {
      const failedDependency = plan.prerequisites.find(dep => failures.has(dep));
      if (failedDependency) {
        console.error(`Could not publish ${name} because ${failedDependency} failed to publish`);
        failures.add(name);
        continue;
      }

      try {
        if (plan.buildAgainstPublished.length) {
          execFileSync('pnpm', ['run', 'build'], { cwd: plan.dir, stdio: 'inherit' });
        }
        publish(plan);
      } catch (error) {
        console.error(`Could not publish ${name}: ${error.message}`);
        failures.add(name);
      }
    }
  });
  if (failures.size) throw new Error(`Provider release incomplete: ${[...failures].join(', ')}`);
}
