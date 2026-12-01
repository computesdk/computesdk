// Decides which CI jobs a pull request needs, from the files it changes.
// Prints GitHub step outputs:
//   code=true|false   whether anything besides docs changed (unit tests, typecheck, lint)
//   providers=[...]   provider-integration-tests matrix
//   computesdk=[...]  computesdk-integration-tests matrix
// Reads the changed paths from the GitHub API (GITHUB_REPOSITORY, PR_NUMBER, GITHUB_TOKEN)
// or, with --stdin, one path per line. When the list can't be read, everything runs.
import { readFileSync } from 'node:fs';

const PROVIDER_TESTS = ['e2b', 'vercel', 'daytona', 'modal', 'archil', 'blaxel'];
const COMPUTESDK_TESTS = [...PROVIDER_TESTS, 'platform'];
// Packages every live test builds on.
const SHARED_PACKAGES = new Set(['computesdk', 'provider', 'test-utils', 'cmd', 'daemond']);
// Files the generated-skills check reads, so they are not plain docs.
const CHECKED_DOCS = new Set(['docs/providers/README.md']);

const isMarkdown = (path) => path.endsWith('.md');

// Nothing in CI reads these.
function isDocsOnly(path) {
  if (CHECKED_DOCS.has(path)) return false;
  if (/^(docs|archive-docs|\.changeset)\//.test(path)) return true;
  if (path.startsWith('.github/PULL_REQUEST_TEMPLATE')) return true;
  if (!path.includes('/') && (isMarkdown(path) || path === 'LICENSE' || path === 'gitbook-docs.yaml')) return true;
  return false;
}

// Which live tests a changed file can affect: a provider name, 'all', or nothing.
function liveTestsFor(path) {
  if (isDocsOnly(path) || isMarkdown(path)) return [];
  const pkg = path.match(/^packages\/([^/]+)\//)?.[1];
  if (pkg) {
    if (SHARED_PACKAGES.has(pkg)) return ['all'];
    return COMPUTESDK_TESTS.includes(pkg) ? [pkg] : [];
  }
  if (/^(skills|plugins|examples|scripts)\//.test(path)) return [];
  if (path.startsWith('.github/') && path !== '.github/workflows/ci.yml') return [];
  // Root config, lockfile, ci.yml and anything unrecognised.
  return ['all'];
}

export function plan(paths) {
  const hit = new Set(paths.flatMap(liveTestsFor));
  const pick = (names) => (hit.has('all') ? names : names.filter((n) => hit.has(n)));
  return {
    code: paths.some((p) => !isDocsOnly(p)),
    providers: pick(PROVIDER_TESTS),
    computesdk: pick(COMPUTESDK_TESTS),
  };
}

async function changedFromApi() {
  const { GITHUB_REPOSITORY: repo, PR_NUMBER: pr, GITHUB_TOKEN: token } = process.env;
  if (!repo || !pr || !token) return null;
  const paths = [];
  // The API lists at most 3000 files.
  for (let page = 1; page <= 30; page++) {
    const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return null;
    const files = await res.json();
    for (const f of files) paths.push(f.filename, ...(f.previous_filename ? [f.previous_filename] : []));
    if (files.length < 100) return paths;
  }
  return null;
}

const paths = process.argv.includes('--stdin')
  ? readFileSync(0, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
  : await changedFromApi();

const result = paths
  ? plan(paths)
  : { code: true, providers: PROVIDER_TESTS, computesdk: COMPUTESDK_TESTS };
if (!paths) console.error('Could not list changed files; running everything.');
else console.error(`${paths.length} changed file(s)`);
console.log(`code=${result.code}`);
console.log(`providers=${JSON.stringify(result.providers)}`);
console.log(`computesdk=${JSON.stringify(result.computesdk)}`);
