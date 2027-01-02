// Decides which CI jobs a pull request needs, from the files it changes.
// Prints GitHub step outputs:
//   code=true|false   whether anything besides docs changed (unit tests, typecheck, lint)
//   providers=[...]   provider-integration-tests matrix
//   computesdk=[...]  computesdk-integration-tests matrix
// Diffs the triggering PR revision (BASE_SHA and HEAD_SHA), or reads one path
// per line with --stdin. When the list can't be read, everything runs.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PROVIDER_TESTS = ['e2b', 'vercel', 'daytona', 'modal', 'archil', 'blaxel'];
const COMPUTESDK_TESTS = [...PROVIDER_TESTS, 'platform'];
// Packages every live test builds on.
const SHARED_PACKAGES = new Set(['computesdk', 'provider', 'test-utils', 'cmd', 'daemond', 'docker']);
// Files a CI check reads, so they are not plain docs: the generated-skills
// check reads docs/providers/README.md, and the Claude plugin sync check
// (scripts/sync-claude-plugin.mjs) copies the root LICENSE.
const CHECKED_DOCS = new Set(['docs/providers/README.md', 'LICENSE']);

const isMarkdown = (path) => path.endsWith('.md');

// Nothing in CI reads these.
function isDocsOnly(path) {
  if (CHECKED_DOCS.has(path)) return false;
  if (/^(docs|archive-docs)\//.test(path)) return true;
  if (path.startsWith('.changeset/') && isMarkdown(path)) return true;
  if (path.startsWith('.github/PULL_REQUEST_TEMPLATE')) return true;
  if (!path.includes('/') && (isMarkdown(path) || path === 'LICENSE' || path === 'gitbook-docs.yaml')) return true;
  return false;
}

// Which live tests a changed file can affect: a provider name, 'all', or nothing.
function liveTestsFor(path) {
  if (isDocsOnly(path) || CHECKED_DOCS.has(path)) return [];
  const pkg = path.match(/^packages\/([^/]+)\//)?.[1];
  if (pkg) {
    if (/^packages\/[^/]+\/(?:README|CHANGELOG)\.md$/.test(path)) return [];
    if (SHARED_PACKAGES.has(pkg)) return ['all'];
    return COMPUTESDK_TESTS.includes(pkg) ? [pkg] : [];
  }
  if (path === 'scripts/ci-changes.mjs') return ['all'];
  if (/^(skills|plugins|examples|scripts)\//.test(path)) return [];
  if (path.startsWith('.github/') && path !== '.github/workflows/ci.yml') return [];
  // Root config, lockfile, ci.yml and anything unrecognised.
  return ['all'];
}

function plan(paths) {
  const hit = new Set(paths.flatMap(liveTestsFor));
  const pick = (names) => (hit.has('all') ? names : names.filter((n) => hit.has(n)));
  return {
    code: paths.some((p) => !isDocsOnly(p)),
    providers: pick(PROVIDER_TESTS),
    computesdk: pick(COMPUTESDK_TESTS),
  };
}

function changedFromGit() {
  const { BASE_SHA: base, HEAD_SHA: head } = process.env;
  if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha ?? ''))) return null;
  try {
    // Disabling rename detection counts both the old and new paths.
    return execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`, '--'], {
      encoding: 'utf8',
    }).split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

const paths = process.argv.includes('--stdin')
  ? readFileSync(0, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
  : changedFromGit();

const result = paths
  ? plan(paths)
  : { code: true, providers: PROVIDER_TESTS, computesdk: COMPUTESDK_TESTS };
if (!paths) console.error('Could not list changed files; running everything.');
else console.error(`${paths.length} changed file(s)`);
console.log(`code=${result.code}`);
console.log(`providers=${JSON.stringify(result.providers)}`);
console.log(`computesdk=${JSON.stringify(result.computesdk)}`);
