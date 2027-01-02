#!/usr/bin/env node
// Builds the ChatGPT public-directory submission ZIP for plugins/computesdk-router.
//
//   node scripts/build-chatgpt-plugin-zip.mjs [--out <path.zip>] [--check]
//
// The ZIP holds only what OpenAI reads: plugin.json, mcp.json, skills/** and
// assets/**. On the way it
//   - drops extensions.com.openai.apps (OpenAI rejects ZIPs with app
//     references) and every non-OpenAI extension namespace,
//   - drops an empty interface.screenshots,
//   - merges review and publication from plugins/computesdk-router.chatgpt-release.json,
//   - merges that file's mcpServerExtensions (the OAuth settings OpenAI wants in
//     every ZIP) into the matching mcp.json server entries,
// then checks the result against OpenAI's submission limits. Nothing in the
// plugin folder is changed. --check validates and prints without writing.
// The ZIP is deterministic (fixed timestamps, sorted entries); never commit it.
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
const configPath = join(root, 'plugins', 'computesdk-router.chatgpt-release.json');
const config = readJson(configPath);
const pluginDir = join(root, 'plugins', config.plugin);

const args = process.argv.slice(2);
const check = args.includes('--check');
const outIndex = args.indexOf('--out');
if (outIndex !== -1 && !args[outIndex + 1]) fail('--out needs a path');

// Top-level entries the ChatGPT package may contain; everything else stays out.
const INCLUDED = [/^plugin\.json$/, /^mcp\.json$/, /^skills\/.+/, /^assets\/.+/];
// Must never reach the ZIP, whatever INCLUDED says.
const FORBIDDEN = [/^\.app\.json$/, /^\.mcp\.json$/, /^\.claude-plugin\//, /^\.cursor-plugin\//, /^\.devin-plugin\//, /^\.codex-plugin\//, /(^|\/)DEVELOPMENT\.md$/, /(^|\/)\./];

const errors = [];
const problem = (message) => errors.push(message);

// --- plugin.json ---------------------------------------------------------
const source = readJson(join(pluginDir, 'plugin.json'));
const manifest = structuredClone(source);
const openai = manifest.extensions?.['com.openai'];
if (!openai) fail('plugin.json has no extensions.com.openai');
delete openai.apps;
manifest.extensions = { 'com.openai': openai };
if (Array.isArray(openai.interface?.screenshots) && openai.interface.screenshots.length === 0) {
  delete openai.interface.screenshots;
}
openai.review = config.review;
openai.publication = config.publication;

// --- mcp.json ------------------------------------------------------------
const mcp = readJson(join(pluginDir, 'mcp.json'));
for (const [server, extensions] of Object.entries(config.mcpServerExtensions ?? {})) {
  if (!mcp.mcpServers?.[server]) fail(`mcpServerExtensions names "${server}", which mcp.json doesn't define`);
  mcp.mcpServers[server].extensions = { ...mcp.mcpServers[server].extensions, ...extensions };
}

// --- files ---------------------------------------------------------------
const files = walk(pluginDir)
  .map((path) => relative(pluginDir, path).split(sep).join('/'))
  .filter((path) => INCLUDED.some((re) => re.test(path)) && !FORBIDDEN.some((re) => re.test(path)))
  .sort();
const contents = new Map(files.map((path) => [path, readFileSync(join(pluginDir, path))]));
contents.set('plugin.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
contents.set('mcp.json', Buffer.from(`${JSON.stringify(mcp, null, 2)}\n`));

validate(manifest, mcp, contents);
if (errors.length) fail(`ChatGPT package checks failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);

const out = resolve(outIndex !== -1 ? args[outIndex + 1] : join(tmpdir(), `${manifest.name}-${manifest.version}.zip`));
if (!check) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, zip(contents));
}
report(out);

// -------------------------------------------------------------------------

function validate(manifest, mcp, contents) {
  const paths = [...contents.keys()];
  for (const path of paths) {
    if (FORBIDDEN.some((re) => re.test(path))) problem(`${path} must not be in the ZIP`);
  }

  // Agent Plugins 1.0.0 plugin.schema.json: required keys, allowed keys, name pattern.
  const allowed = new Set(['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']);
  for (const key of Object.keys(manifest)) if (!allowed.has(key)) problem(`plugin.json: "${key}" is not an Agent Plugins 1.0.0 field`);
  if (manifest.$schema !== 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json') problem('plugin.json: $schema must be the Agent Plugins 1.0.0 schema');
  if (!/^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(manifest.name ?? '') || manifest.name.length > 64) problem('plugin.json: bad name');
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? '')) problem('plugin.json: version must be semver (x.y.z)');
  if ((manifest.description ?? '').length > 4000) problem('plugin.json: description over 4000 characters');
  const keywords = manifest.keywords ?? [];
  if (!Array.isArray(keywords) || keywords.some((k) => typeof k !== 'string' || !k.trim())) problem('plugin.json: keywords must be non-empty strings');
  if (keywords.length > 25) problem(`plugin.json: ${keywords.length} keywords (max 25)`);
  if (new Set(keywords.map((k) => k.toLowerCase())).size !== keywords.length) problem('plugin.json: duplicate keywords');

  const openai = manifest.extensions['com.openai'];
  if ('apps' in openai) problem('plugin.json: extensions.com.openai.apps must be removed');
  if ('hooks' in openai) problem('plugin.json: lifecycle hooks are not allowed in a public submission');

  // Listing metadata limits (OpenAI: Submit plugins → Manifest fields).
  const ui = openai.interface ?? {};
  const maxLength = { displayName: 30, shortDescription: 30, longDescription: 4000, developerName: 80 };
  for (const [field, max] of Object.entries(maxLength)) {
    if (typeof ui[field] !== 'string' || !ui[field].trim()) problem(`interface.${field} is required`);
    else if (ui[field].length > max) problem(`interface.${field} is ${ui[field].length} characters (max ${max})`);
  }
  if (!ui.category) problem('interface.category is required');
  const capabilities = ui.capabilities ?? [];
  if (capabilities.length > 20 || capabilities.some((c) => c.length > 120)) problem('interface.capabilities: at most 20, 120 characters each');
  for (const field of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
    if (!/^https:\/\/[^\s@]+$/.test(ui[field] ?? '') || ui[field].length > 1024) problem(`interface.${field} must be an https URL`);
  }
  const prompts = [ui.defaultPrompt ?? []].flat();
  if (prompts.length > 3) problem(`interface.defaultPrompt has ${prompts.length} prompts (max 3)`);
  if (new Set(prompts).size !== prompts.length) problem('interface.defaultPrompt prompts must be unique');
  for (const prompt of prompts) {
    if (prompt.length > 128) problem(`defaultPrompt over 128 characters: "${prompt}"`);
    if (prompt.includes('@')) problem(`defaultPrompt must not @mention: "${prompt}"`);
  }
  for (const field of ['brandColor', 'brandColorDark']) {
    if (ui[field] !== undefined && !/^#[0-9a-fA-F]{6}$/.test(ui[field])) problem(`interface.${field} must be #RRGGBB`);
  }
  for (const field of ['composerIcon', 'composerIconDark', 'logo', 'logoDark']) {
    if (ui[field] === undefined) continue;
    const path = packagePath(ui[field], `interface.${field}`);
    if (path && !contents.has(path)) problem(`interface.${field} points at ${ui[field]}, which isn't in the ZIP`);
    else if (path) checkSquareImage(path, contents.get(path), field);
  }
  if (!ui.logo) problem('interface.logo (the primary icon) is required');

  if (openai.onboardingSkill !== undefined) {
    const path = packagePath(openai.onboardingSkill, 'onboardingSkill');
    if (path && (!/^skills\/[^/]+\/SKILL\.md$/.test(path) || !contents.has(path))) problem(`onboardingSkill ${openai.onboardingSkill} must be an included skills/<name>/SKILL.md`);
  }

  // Review and publication (5 positive + 3 negative cases for an MCP plugin).
  const { positive = [], negative = [] } = openai.review?.test_cases ?? {};
  if (positive.length !== 5) problem(`review: ${positive.length} positive test cases (need 5)`);
  if (negative.length !== 3) problem(`review: ${negative.length} negative test cases (need 3)`);
  for (const [i, c] of positive.entries()) {
    for (const field of ['description', 'prompt', 'tools_triggered', 'expected_behavior']) if (!c[field]) problem(`review positive[${i}] needs ${field}`);
    if ((c.description ?? '').length > 4000) problem(`review positive[${i}] description over 4000 characters`);
  }
  for (const [i, c] of negative.entries()) {
    for (const field of ['description', 'prompt']) if (!c[field]) problem(`review negative[${i}] needs ${field}`);
  }
  if (!/^https:\/\//.test(openai.review?.demo_recording_url ?? '')) problem('review.demo_recording_url must be an https URL');
  if (!openai.publication?.release_notes) problem('publication.release_notes is required');
  const countries = openai.publication?.countries;
  if (countries !== undefined && (!Array.isArray(countries) || countries.some((c) => !/^[A-Z]{2}$/.test(c)))) problem('publication.countries must be uppercase country codes');

  // mcp.json: exactly one remote server, https, OAuth settings, no headers.
  if (mcp.$schema !== 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json') problem('mcp.json: $schema must be the Agent Plugins 1.0.0 MCP schema');
  const servers = Object.entries(mcp.mcpServers ?? {});
  if (servers.length !== 1) problem(`mcp.json: ${servers.length} servers (a public submission has exactly one)`);
  for (const [name, server] of servers) {
    if (server.type !== 'streamable-http' || !/^https:\/\//.test(server.url ?? '')) problem(`mcp.json ${name}: must be a streamable-http https server`);
    if (server.headers && Object.keys(server.headers).length) problem(`mcp.json ${name}: headers are not allowed`);
    const auth = server.extensions?.['com.openai']?.auth;
    if (!auth?.type) problem(`mcp.json ${name}: extensions.com.openai.auth.type is required`);
    if (auth && auth.type !== 'none') {
      for (const field of ['authorizationUrl', 'tokenUrl']) if (!/^https:\/\//.test(auth[field] ?? '')) problem(`mcp.json ${name}: auth.${field} must be https`);
      const mode = auth.client?.mode;
      if (!['provided', 'dcr', 'cimd'].includes(mode)) problem(`mcp.json ${name}: auth.client.mode must be provided, dcr or cimd`);
      if (mode === 'dcr' && !/^https:\/\//.test(auth.registrationUrl ?? '')) problem(`mcp.json ${name}: dcr needs an https auth.registrationUrl`);
      if (mode !== 'dcr' && 'registrationUrl' in auth) problem(`mcp.json ${name}: auth.registrationUrl is only for client.mode dcr`);
      if (mode === 'provided' && !auth.client.clientId) problem(`mcp.json ${name}: client.mode provided needs client.clientId`);
      // OpenAI: for cimd, include only mode in the client object.
      if (mode === 'cimd' && Object.keys(auth.client).some((key) => key !== 'mode')) problem(`mcp.json ${name}: client.mode cimd takes only mode in auth.client`);
    }
  }

  // Skills: a name and description in each front matter; no image file names
  // and no SDK code that reads credentials from the environment.
  const skills = paths.filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p));
  if (!skills.length) problem('no skills/<name>/SKILL.md files');
  for (const path of skills) {
    const text = contents.get(path).toString('utf8');
    const front = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
    const name = front.match(/^name:\s*(.+)$/m)?.[1]?.trim();
    if (name !== path.split('/')[1]) problem(`${path}: front matter name must be "${path.split('/')[1]}"`);
    if (!/^description:\s*\S/m.test(front)) problem(`${path}: front matter needs a description`);
    if (/\b[\w-]+\.(png|jpe?g|gif|svg|webp)\b/i.test(text)) problem(`${path}: names an image file`);
    if (/process\.env\.|os\.environ/.test(text)) problem(`${path}: reads credentials from the environment`);
  }
}

// A ./-prefixed package path, or null (with a problem) when it isn't one.
function packagePath(value, field) {
  if (typeof value !== 'string' || !value.startsWith('./') || value.includes('..')) {
    problem(`${field} must be a ./-prefixed path inside the package`);
    return null;
  }
  return value.slice(2);
}

// OpenAI: icons are square, 48 to 4096 px, 5 MiB at most. PNG only is checked here.
function checkSquareImage(path, data, field) {
  if (data.length > 5 * 1024 * 1024) problem(`${path} is over 5 MiB`);
  if (!path.endsWith('.png')) return;
  if (data.toString('latin1', 1, 4) !== 'PNG') return problem(`${path} is not a PNG`);
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  if (width !== height || width < 48 || width > 4096) problem(`${field} ${path} is ${width}x${height} (square, 48 to 4096 px)`);
}

function report(out) {
  const ui = manifest.extensions['com.openai'].interface;
  console.log(check ? 'Checked (no ZIP written)' : `Wrote ${out}`);
  console.log(`  ${manifest.name} ${manifest.version} — "${ui.displayName}": ${ui.shortDescription}`);
  console.log(`  keywords: ${manifest.keywords.length}, defaultPrompt: ${[ui.defaultPrompt].flat().length}, onboardingSkill: ${manifest.extensions['com.openai'].onboardingSkill}`);
  console.log(`  review: ${manifest.extensions['com.openai'].review.test_cases.positive.length} positive, ${manifest.extensions['com.openai'].review.test_cases.negative.length} negative; countries: ${manifest.extensions['com.openai'].publication.countries?.join(', ') ?? '(unchanged)'}`);
  console.log('  files:');
  for (const [path, data] of contents) console.log(`    ${String(data.length).padStart(7)}  ${path}`);
}

// --- helpers -------------------------------------------------------------

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`${relative(root, path)}: ${error.message}`);
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

// A minimal, deterministic ZIP writer (deflate, no ZIP64): entries sorted by
// path, every timestamp 1980-01-01 00:00, so the same input gives the same bytes.
function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = (1 << 5) | 1; // 1980-01-01
  for (const path of [...entries.keys()].sort()) {
    const data = entries.get(path);
    const name = Buffer.from(path, 'utf8');
    const deflated = deflateRawSync(data, { level: 9 });
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = crc32(data);
    const method = stored ? 0 : 8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // made by: Unix, 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // -rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
