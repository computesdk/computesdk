// Regenerates the adapter table in docs/reference/sandbox-lifetimes.md from
// what each adapter actually declares, so the table can't drift from code.
//
//   pnpm lifetimes:table           # rewrite the table
//   pnpm lifetimes:table --check   # exit 1 if stale
//
// Runs under vite-node (as vitest does) because several vendor SDKs are ESM-only.
//
// Each package's src/index.ts is imported and every exported provider factory
// is built with an empty config (no network), as the platform's router does.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

// Some adapters start background work when built with an empty config; its
// failures are irrelevant to the declarations read here.
process.on('unhandledRejection', () => {});

const ROOT = join(import.meta.dirname ?? new URL('.', import.meta.url).pathname, '..');
const DOC = join(ROOT, 'docs/reference/sandbox-lifetimes.md');
const START = '<!-- lifetimes-table:start -->';
const END = '<!-- lifetimes-table:end -->';
const NEEDED_MS = 72 * 3_600_000;
/** Packages that ship no sandbox adapter of their own; tenki is luxor under its old id. */
const SKIP = new Set(['computesdk', 'provider', 'test-utils', 'cmd', 'daemond', 'events', 'workbench', 'create-compute', 'cli', 'tenki']);

interface Lifetime { maxMs?: number; defaultMs?: number; unbounded?: true; routed?: true; unknown?: true; extendable?: boolean }
interface CommandLimit { maxMs?: number; defaultMs?: number; unbounded?: true; routed?: true; unknown?: true }
interface Row { name: string; link: string; lifetime: Lifetime; pause: boolean; command?: CommandLimit }

function duration(ms: number | undefined): string {
  if (ms === undefined) return '—';
  const units: Array<[number, string]> = [[86_400_000, 'd'], [3_600_000, 'h'], [60_000, 'min'], [1000, 's']];
  for (const [size, unit] of units) if (ms % size === 0) return `${ms / size} ${unit}`;
  return `${ms} ms`;
}

function maximum(l: Lifetime): string {
  if (l.routed) return 'Router decides';
  if (l.unbounded) return 'No cap';
  if (l.unknown) return 'Unknown';
  return duration(l.maxMs);
}

/** One foreground command's limit: the cap, and where an untimed command stops when sooner. */
function commandCell(c: CommandLimit | undefined): string {
  if (c === undefined) return 'Undeclared';
  const untimed = c.defaultMs === undefined ? '' : ` (untimed ${duration(c.defaultMs)})`;
  if (c.routed) return 'Router decides';
  if (c.unbounded) return `No cap${untimed}`;
  if (c.unknown) return `Unknown${untimed}`;
  return `${duration(c.maxMs)}${untimed}`;
}

function eligibility(l: Lifetime): string {
  if (l.routed) return 'Router decides';
  if (l.unbounded || (l.maxMs ?? 0) >= NEEDED_MS) return 'Eligible';
  return 'Excluded';
}

/** First line in the package that declares `name`'s lifetime, for the link. */
function declarationLink(srcDir: string): string {
  let out = '';
  try {
    out = execFileSync('grep', ['-rnE', '--include=*.ts', '--exclude-dir=__tests__', '(Lifetime\\b.*=|lifetime: *\\{)', srcDir], { encoding: 'utf8' });
  } catch { /* no match */ }
  const hits = out.split('\n').filter((line) => line && !line.includes('.test.'));
  const hit = hits.find((line) => line.includes('/metadata.ts:')) ?? hits[0];
  if (!hit) return relative(join(ROOT, 'docs/reference'), join(srcDir, 'index.ts'));
  const [file, line] = hit.split(':');
  return `${relative(join(ROOT, 'docs/reference'), file!)}#L${line}`;
}

/** `src/index.ts`, or one `src/<adapter>/index.ts` per adapter when a package ships several (aws). */
function entriesOf(pkgDir: string): string[] {
  const top = join(pkgDir, 'src/index.ts');
  if (existsSync(top)) return [top];
  if (!existsSync(join(pkgDir, 'src'))) return [];
  return readdirSync(join(pkgDir, 'src')).map((d) => join(pkgDir, 'src', d, 'index.ts')).filter(existsSync);
}

async function rowsFor(pkg: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (const entry of entriesOf(join(ROOT, 'packages', pkg))) rows.push(...await rowsForEntry(pkg, entry));
  return rows;
}

async function rowsForEntry(pkg: string, entry: string): Promise<Row[]> {
  const srcDir = join(entry, '..');
  let mod: Record<string, unknown>;
  // A CLI package runs on import; keep it from parsing our argv or exiting.
  const { exit, argv } = process;
  process.argv = [argv[0]!, entry];
  process.exit = (() => { throw new Error('exit on import'); }) as typeof process.exit;
  try {
    mod = await import(pathToFileURL(entry).href);
  } catch (error) {
    // A native module that doesn't build on this machine (secure-exec on macOS):
    // keep the package's committed rows so the table doesn't depend on where it ran.
    console.warn(`kept committed rows for ${pkg}: ${(error as Error).message.split('\n')[0]}`);
    keptRows.push(...committedRows.filter((line) => line.includes(`/packages/${pkg}/`)));
    return [];
  } finally {
    process.exit = exit;
    process.argv = argv;
  }
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const value of Object.values(mod)) {
    if (typeof value !== 'function') continue;
    let provider: any;
    try { provider = (value as (config: object) => unknown)({}); } catch { continue; }
    const lifetime: Lifetime | undefined = provider?.sandbox?.lifetime;
    const name: unknown = provider?.name;
    if (!lifetime || typeof name !== 'string' || seen.has(name)) continue;
    seen.add(name);
    rows.push({ name, link: declarationLink(srcDir), lifetime, pause: provider.sandbox.pause !== undefined, command: provider.sandbox.commandLimit });
  }
  return rows;
}

const committedRows = readFileSync(DOC, 'utf8').split('\n').filter((line) => line.startsWith('| ['));
const keptRows: string[] = [];
const pkgs = readdirSync(join(ROOT, 'packages')).filter((p) => !SKIP.has(p)).sort();
// A package that only re-exports another's adapter (agentcore → aws) yields the
// same name twice; keep the row whose source declares the lifetime (#L anchor).
const byName = new Map<string, Row>();
for (const pkg of pkgs) {
  for (const row of await rowsFor(pkg)) {
    const kept = byName.get(row.name);
    if (!kept || (!kept.link.includes('#L') && row.link.includes('#L'))) byName.set(row.name, row);
  }
}
const rows = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));

const direct = rows.filter((r) => !r.lifetime.routed);
const keptMax = (label: string) => keptRows.filter((line) => line.split('|')[2]?.trim() === label).length;
const keptFinite = keptRows.filter((line) => !['No cap', 'Unknown', 'Router decides'].includes(line.split('|')[2]?.trim() ?? '')).length;
const count = (f: (l: Lifetime) => boolean) => direct.filter((r) => f(r.lifetime)).length;
const unresolved = count((l) => !!l.unknown) + keptMax('Unknown');
const summary = `The SDK has ${direct.length + keptRows.length} direct sandbox adapter declarations and ${rows.length - direct.length} hosted router declaration. `
  + `Of the direct adapters, ${count((l) => l.maxMs !== undefined) + keptFinite} declare a finite limit, ${count((l) => !!l.unbounded) + keptMax('No cap')} declare no cap, `
  + `and ${unresolved} still ${unresolved === 1 ? 'has' : 'have'} an unresolved limit.`;

const table = [
  summary,
  '',
  '| Adapter | Declared maximum | Declared default | Extend | Pause and resume | 72-hour SDK check | One command |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...[
    ...rows.map((r) => `| [${r.name}](${r.link}) | ${maximum(r.lifetime)} | ${duration(r.lifetime.defaultMs)} | ${r.lifetime.extendable ? 'Yes' : '—'} | ${r.pause ? 'Yes' : '—'} | ${eligibility(r.lifetime)} | ${commandCell(r.command)} |`),
    ...keptRows,
  ].sort((a, b) => a.localeCompare(b)),
].join('\n');

const doc = readFileSync(DOC, 'utf8');
const start = doc.indexOf(START);
const end = doc.indexOf(END);
if (start < 0 || end < 0) throw new Error(`${DOC} needs ${START} and ${END} markers`);
const next = `${doc.slice(0, start + START.length)}\n${table}\n${doc.slice(end)}`;
if (process.argv.includes('--check')) {
  if (next !== doc) { console.error('docs/reference/sandbox-lifetimes.md is stale: run pnpm lifetimes:table'); process.exit(1); }
} else {
  writeFileSync(DOC, next);
  console.log(summary);
}
process.exit(0);
