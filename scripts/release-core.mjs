import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import applyReleasePlan from '@changesets/apply-release-plan';
import assembleReleasePlan from '@changesets/assemble-release-plan';
import { read as readConfig } from '@changesets/config';
import { readPreState } from '@changesets/pre';
import {
  assertVersionAdvances, dependencyPin, hasReleaseNote, publishedManifest, readChangesets,
  releasePackages, workspaceDependencies,
} from './release-packages.mjs';

const { workspace, packages, providers } = releasePackages();
const changesets = readChangesets();
const command = process.argv[2];

function runPnpm(args) {
  execFileSync('pnpm', args, { stdio: 'inherit' });
}

if (command === 'prepare') {
  // Changesets' action publishes only when its queue is empty. Publish any
  // versions already merged to main, even if newer changesets are also queued.
  const hasCore = changesets.some(change => change.releases.some(({ name }) => !providers.has(name)));
  const stash = mkdtempSync(join(process.env.RUNNER_TEMP, 'changesets-'));
  for (const { id, path } of changesets) renameSync(path, join(stash, `${id}.md`));
  appendFileSync(process.env.GITHUB_OUTPUT, `stash=${stash}\nhas_core=${hasCore}\n`);
} else if (command === 'restore') {
  const stash = process.argv[3];
  for (const file of readdirSync(stash)) renameSync(join(stash, file), join('.changeset', file));
  rmdirSync(stash);
} else if (command === 'publish') {
  // The Changesets CLI publishes every public workspace package it finds, even
  // when a package is in config.ignore. Exclude adapters for this invocation.
  const originals = new Map();
  function writeManifest(dir, manifest) {
    const path = join(dir, 'package.json');
    originals.set(path, readFileSync(path));
    writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
  }
  try {
    for (const { dir, packageJson } of packages.values()) {
      if (packageJson.private) continue;
      if (providers.has(packageJson.name)) {
        writeManifest(dir, { ...packageJson, private: true });
        continue;
      }

      // Releases of the workbench can pick up current adapters even though
      // the automatic releases leave the checked-in workspace versions alone.
      const adapterDeps = workspaceDependencies(packageJson).filter(dep => providers.has(dep.name));
      if (!adapterDeps.length || await publishedManifest(packageJson.name, packageJson.version)) continue;
      const manifest = structuredClone(packageJson);
      await Promise.all(adapterDeps.map(async ({ field, name, spec }) => {
        const published = await publishedManifest(name);
        if (published) manifest[field][name] = dependencyPin(spec, published.version);
      }));
      writeManifest(dir, manifest);
    }
    runPnpm(['changeset', 'publish']);
  } finally {
    for (const [path, original] of originals) writeFileSync(path, original);
  }
} else if (command === 'version') {
  const config = await readConfig(workspace.root.dir, workspace);
  const preState = await readPreState(workspace.root.dir);
  config.ignore = [...new Set([...config.ignore, ...providers])];
  const coreChangesets = changesets.flatMap(change => {
    const releases = change.releases.filter(({ name }) => !providers.has(name));
    return releases.length ? [{ ...change, releases }] : [];
  });
  const plan = assembleReleasePlan(coreChangesets, workspace, config, preState);
  // A checked-in version that fell behind npm — a package removed and re-added
  // at a lower version, for example — would publish a release npm refuses to
  // tag as `latest`. Fail before any version file is written.
  for (const { name, oldVersion, newVersion } of plan.releases) {
    if (newVersion === oldVersion) continue;
    await assertVersionAdvances(name, newVersion);
  }
  await applyReleasePlan(plan, workspace, config);
  // Retire provider notes through the next Version Packages PR only when
  // npm confirms that the published source contains the same note.
  for (const change of changesets) {
    const adapterNotes = change.releases.filter(({ name }) => providers.has(name));
    if (!adapterNotes.length) continue;
    const published = await Promise.all(adapterNotes.map(({ name }) => publishedManifest(name)));
    const pending = adapterNotes.filter((release, index) =>
      !hasReleaseNote(published[index]?.gitHead, change, release),
    );
    if (!pending.length) {
      rmSync(change.path, { force: true });
    } else if (pending.length !== change.releases.length) {
      const header = pending.map(({ name, type }) => `${JSON.stringify(name)}: ${type}`).join('\n');
      writeFileSync(change.path, `---\n${header}\n---\n\n${change.summary}\n`);
    }
  }
  runPnpm(['--filter', '@computesdk/cli', 'run', 'manifest']);
} else {
  throw new Error(`Unknown core release command: ${command}`);
}
