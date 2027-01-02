#!/usr/bin/env node
// Syncs the Claude-only plugin package, plugins/computesdk-claude/, from the
// canonical plugin folder, plugins/computesdk-router/, and checks it against
// the Claude directory's rules.
//
//   node scripts/sync-claude-plugin.mjs           # copy, remove stale files, then check
//   node scripts/sync-claude-plugin.mjs --check   # change nothing; exit 1 on any drift (CI)
//
// Synced byte for byte (edit the source, never the copy):
//   skills/**   <- plugins/computesdk-router/skills/**
//   README.md   <- plugins/computesdk-router/README.md
//   .mcp.json   <- plugins/computesdk-router/.mcp.json
//   LICENSE     <- LICENSE (repo root)
// Kept by hand in plugins/computesdk-claude/:
//   .claude-plugin/plugin.json and .claude-plugin/icon.png
// Any other file there is stale: a sync removes it and --check reports it.
//
// It also checks that
//   - version matches in plugins/computesdk-router/plugin.json,
//     plugins/computesdk-claude/.claude-plugin/plugin.json and the
//     computesdk-router entry of .claude-plugin/marketplace.json, whose source
//     must be ./plugins/computesdk-claude;
//   - .claude-plugin/icon.png is the only image or font in the folder: a
//     complete, square PNG of 512 to 2048 px under 2 MB, and no text names an
//     image or font file except plugin.json's "icon" (Claude's directory
//     refuses a plugin otherwise, as "Images or fonts that can't be checked");
//   - the folder has no ChatGPT, Cursor or Devin files, system files,
//     symlinks, non-UTF-8 text, files of 256 KiB or more, or names Windows or
//     macOS can't hold; the README has 40 words outside code blocks; and each
//     skills/<name>/SKILL.md has a name and a single-line text description.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
const SOURCE = 'plugins/computesdk-router';
const TARGET = 'plugins/computesdk-claude';
const MARKETPLACE = '.claude-plugin/marketplace.json';
const PLUGIN_NAME = 'computesdk-router';
const MANIFEST = '.claude-plugin/plugin.json';
const ICON = '.claude-plugin/icon.png';
const ICON_FIELD = `./${ICON}`;
const OWNED = new Set([MANIFEST, ICON]);
const SYNC_COMMAND = 'node scripts/sync-claude-plugin.mjs';

// Image and font files, by name and by content.
const IMAGE_OR_FONT_FILE = /\.(png|jpe?g|gif|webp|svg|ico|ttf|otf|woff2?)$/i;
const NAMES_IMAGE_OR_FONT = /\.(png|jpe?g|gif|webp|svg|ico|ttf|otf|woff2?)\b/i;
const MAGIC = [
  [Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'PNG'],
  [Buffer.from([0xff, 0xd8, 0xff]), 'JPEG'],
  [Buffer.from('GIF8'), 'GIF'],
  [Buffer.from('wOFF'), 'WOFF'],
  [Buffer.from('wOF2'), 'WOFF2'],
  [Buffer.from('OTTO'), 'OpenType'],
];
// Files that belong to the other clients' manifests, not to Claude.
const OTHER_CLIENTS = [
  [/^(plugin\.json|mcp\.json|\.app\.json)$/, 'ChatGPT'],
  [/^assets\//, 'ChatGPT, Cursor and Devin'],
  [/^\.cursor-plugin\//, 'Cursor'],
  [/^\.devin-plugin\//, 'Devin'],
  [/^\.codex-plugin\//, 'Codex'],
];
const SYSTEM_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '__MACOSX']);
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const CREDENTIAL_FROM_ENV = /process\.env|os\.environ|\$\{?[A-Z][A-Z0-9_]*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*\}?/;

const check = process.argv.includes('--check');
const unknown = process.argv.slice(2).filter((arg) => arg !== '--check');
if (unknown.length) fail(`Unknown argument ${unknown.join(' ')}. Usage: ${SYNC_COMMAND} [--check]`);

const abs = (path) => join(root, path);
const target = (path) => `${TARGET}/${path}`;
const synced = syncedFiles();
const errors = [];
let drift = false;

if (!check) sync();
checkSync();
checkVersions();
checkFolder();

if (errors.length) {
  console.error(`${TARGET} failed ${errors.length} check(s):`);
  for (const message of errors) console.error(`  - ${message}`);
  if (drift) console.error(`\nEdit ${SOURCE}/ (or the root LICENSE), then run: ${SYNC_COMMAND}`);
  process.exit(1);
}
const version = readJson(abs(target(MANIFEST))).version;
const { width, height } = pngInfo(readFileSync(abs(target(ICON))));
console.log(`${TARGET} is in sync with ${SOURCE}: ${synced.size} synced files, version ${version}, icon ${width}x${height}.`);

// -------------------------------------------------------------------------

// Target path (inside TARGET) -> source path (from the repo root), sorted.
function syncedFiles() {
  const map = new Map([
    ['.mcp.json', `${SOURCE}/.mcp.json`],
    ['LICENSE', 'LICENSE'],
    ['README.md', `${SOURCE}/README.md`],
  ]);
  for (const path of walk(abs(`${SOURCE}/skills`))) {
    const rel = toPosix(relative(abs(SOURCE), path));
    map.set(rel, `${SOURCE}/${rel}`);
  }
  for (const [, source] of map) if (!existsSync(abs(source))) fail(`${source} is missing: it is a source of ${TARGET}.`);
  return new Map([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function sync() {
  for (const [path, source] of synced) {
    const data = readFileSync(abs(source));
    const out = abs(target(path));
    if (existsSync(out) && !lstatSync(out).isSymbolicLink() && readFileSync(out).equals(data)) continue;
    rmSync(out, { force: true });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, data);
    console.log(`wrote   ${target(path)}  (from ${source})`);
  }
  for (const path of targetFiles()) {
    if (synced.has(path) || OWNED.has(path)) continue;
    rmSync(abs(target(path)), { force: true });
    console.log(`removed ${target(path)}  (not synced from ${SOURCE} and not kept by hand)`);
  }
  removeEmptyDirs(abs(TARGET));
}

function checkSync() {
  for (const [path, source] of synced) {
    const out = abs(target(path));
    if (!existsSync(out)) {
      drift = true;
      errors.push(`${target(path)} is missing (a copy of ${source}).`);
    } else if (lstatSync(out).isSymbolicLink() || !readFileSync(out).equals(readFileSync(abs(source)))) {
      drift = true;
      errors.push(`${target(path)} differs from ${source}. Don't edit the copy: change ${source} instead.`);
    }
  }
  for (const path of targetFiles()) {
    if (synced.has(path) || OWNED.has(path)) continue;
    drift = true;
    const other = OTHER_CLIENTS.find(([re]) => re.test(path));
    const named = SYSTEM_FILES.has(path.split('/').pop()) || IMAGE_OR_FONT_FILE.test(path) || lstatSync(abs(target(path))).isSymbolicLink();
    if (other) errors.push(`${target(path)} is a ${other[1]} file. It belongs in ${SOURCE}/ only; remove it from ${TARGET}/.`);
    else if (named) continue; // checkFolder names the problem
    else if (path.startsWith('skills/')) errors.push(`${target(path)} is stale: ${SOURCE}/${path} doesn't exist.`);
    else errors.push(`${target(path)} is not synced and not kept by hand (only ${[...OWNED].join(' and ')} are). Remove it, or add it to ${SOURCE}/ if it is synced content.`);
  }
  for (const path of OWNED) {
    if (!existsSync(abs(target(path)))) errors.push(`${target(path)} is missing. It is kept by hand in ${TARGET}/, not synced.`);
  }
}

function checkVersions() {
  const router = readJson(abs(`${SOURCE}/plugin.json`));
  const manifestPath = abs(target(MANIFEST));
  if (!existsSync(manifestPath)) return;
  const manifest = readJson(manifestPath);
  const marketplace = readJson(abs(MARKETPLACE));
  if (manifest.name !== PLUGIN_NAME) errors.push(`${target(MANIFEST)}: name must stay "${PLUGIN_NAME}" (installs use ${PLUGIN_NAME}@computesdk and /${PLUGIN_NAME}:<skill>).`);
  if (manifest.icon !== ICON_FIELD) errors.push(`${target(MANIFEST)}: "icon" must be "${ICON_FIELD}".`);
  const entry = (marketplace.plugins ?? []).find((plugin) => plugin.name === PLUGIN_NAME);
  if (!entry) return errors.push(`${MARKETPLACE}: no "${PLUGIN_NAME}" plugin entry.`);
  if (entry.source !== `./${TARGET}`) errors.push(`${MARKETPLACE}: the "${PLUGIN_NAME}" entry's source must be "./${TARGET}" (it is "${entry.source}").`);
  const versions = [
    [`${SOURCE}/plugin.json`, router.version],
    [target(MANIFEST), manifest.version],
    [`${MARKETPLACE} (${PLUGIN_NAME})`, entry.version],
  ];
  if (new Set(versions.map(([, v]) => v)).size !== 1 || !/^\d+\.\d+\.\d+$/.test(router.version ?? '')) {
    errors.push(`version must be the same x.y.z everywhere: ${versions.map(([file, v]) => `${file} ${v ?? '(none)'}`).join(', ')}.`);
  }
}

function checkFolder() {
  const files = targetFiles();
  if (files.length > 512) errors.push(`${TARGET} has ${files.length} files (at most 512; the Claude directory holds a larger plugin for review).`);
  const names = new Map();
  for (const path of [...files, ...targetDirs()]) {
    const key = path.toLowerCase();
    if (names.has(key) && names.get(key) !== path) errors.push(`${target(path)} and ${target(names.get(key))} differ only by capitalization.`);
    names.set(key, path);
    for (const part of path.split('/')) {
      if (SYSTEM_FILES.has(part)) errors.push(`${target(path)} is a macOS or Windows system file: remove it.`);
      if (/[:<>"|?*\\\u0000-\u001f]/.test(part) || /[. ]$/.test(part) || WINDOWS_DEVICE.test(part)) errors.push(`${target(path)}: "${part}" is not a valid Windows and macOS file name.`);
    }
  }

  const manifestText = existsSync(abs(target(MANIFEST))) ? readFileSync(abs(target(MANIFEST)), 'utf8') : '';
  for (const path of files) {
    const full = abs(target(path));
    if (lstatSync(full).isSymbolicLink()) {
      errors.push(`${target(path)} is a symbolic link. Commit a regular file.`);
      continue;
    }
    const data = readFileSync(full);
    const kind = IMAGE_OR_FONT_FILE.test(path) ? path.split('.').pop().toUpperCase() : MAGIC.find(([magic]) => data.subarray(0, magic.length).equals(magic))?.[1];
    if (kind) {
      if (path !== ICON) errors.push(`${target(path)} is an image or font (${kind}). Only ${ICON} may be one: Claude's directory refuses any other. Remove it.`);
      else checkIcon(data);
      continue;
    }
    if (!synced.has(path) && path !== MANIFEST) continue; // already reported as not belonging here
    if (data.length >= 256 * 1024) errors.push(`${target(path)} is ${data.length} bytes (files must be under 256 KiB).`);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      errors.push(`${target(path)} is not UTF-8 text.`);
      continue;
    }
    if (path === MANIFEST) {
      const matches = manifestText.match(new RegExp(NAMES_IMAGE_OR_FONT.source, 'gi')) ?? [];
      const manifest = JSON.parse(text);
      if (matches.length > 1 || NAMES_IMAGE_OR_FONT.test(JSON.stringify({ ...manifest, icon: undefined }))) {
        errors.push(`${target(MANIFEST)} names an image or font file outside "icon". Only "icon": "${ICON_FIELD}" may.`);
      }
      continue;
    }
    text.split('\n').forEach((line, i) => {
      if (NAMES_IMAGE_OR_FONT.test(line)) errors.push(`${target(path)}:${i + 1} names an image or font file ("${line.trim().slice(0, 80)}"). Claude's directory refuses that; reword it in ${synced.get(path) ?? target(path)}.`);
      if (CREDENTIAL_FROM_ENV.test(line)) errors.push(`${target(path)}:${i + 1} reads a credential from the environment ("${line.trim().slice(0, 80)}"). Remove it from ${synced.get(path) ?? target(path)}.`);
    });
    if (path === 'README.md') {
      const words = text.replace(/```[\s\S]*?```/g, ' ').match(/\S+/g)?.length ?? 0;
      if (words < 40) errors.push(`${target(path)} has ${words} words outside code blocks (at least 40).`);
    }
    const skill = path.match(/^skills\/([^/]+)\/SKILL\.md$/)?.[1];
    if (skill) checkSkill(path, skill, text);
  }
  if (!files.some((path) => /^skills\/[^/]+\/SKILL\.md$/.test(path))) errors.push(`${TARGET} has no skills/<name>/SKILL.md.`);
}

function checkIcon(data) {
  if (data.length >= 2 * 1024 * 1024) errors.push(`${target(ICON)} is ${data.length} bytes (under 2 MB).`);
  const info = pngInfo(data);
  if (info.error) return errors.push(`${target(ICON)} ${info.error}. It must be a complete PNG.`);
  const { width, height } = info;
  if (width !== height || width < 512 || width > 2048) errors.push(`${target(ICON)} is ${width}x${height}. It must be square, 512 to 2048 px per side.`);
}

function checkSkill(path, folder, text) {
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1];
  if (front === undefined) return errors.push(`${target(path)} has no YAML front matter.`);
  const name = front.match(/^name:[ \t]*(.*)$/m)?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2');
  if (name !== folder) errors.push(`${target(path)}: front matter name must be "${folder}" (it is "${name ?? ''}").`);
  const description = front.match(/^description:[ \t]*(.*)$/m)?.[1]?.trim();
  if (!description) errors.push(`${target(path)}: front matter needs a description on the description: line.`);
  else if (/^[-[{]/.test(description)) errors.push(`${target(path)}: description must be a single text value, not a list or map.`);
}

// PNG width and height, after checking the signature, every chunk's CRC and
// the closing IEND chunk; or { error }.
function pngInfo(data) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (data.length < 45 || !data.subarray(0, 8).equals(signature)) return { error: 'is not a PNG' };
  let offset = 8;
  let size;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > data.length) return { error: `has a truncated ${type} chunk` };
    if (crc32(data.subarray(offset + 4, offset + 8 + length)) !== data.readUInt32BE(offset + 8 + length)) return { error: `has a bad CRC in its ${type} chunk` };
    if (offset === 8) {
      if (type !== 'IHDR') return { error: 'does not start with an IHDR chunk' };
      size = { width: data.readUInt32BE(offset + 8), height: data.readUInt32BE(offset + 12) };
    }
    offset = end;
    if (type === 'IEND') return offset === data.length ? size : { error: 'has data after its IEND chunk' };
  }
  return { error: 'has no IEND chunk' };
}

// --- helpers -------------------------------------------------------------

function targetFiles() {
  return existsSync(abs(TARGET)) ? walk(abs(TARGET)).map((path) => toPosix(relative(abs(TARGET), path))) : [];
}

function targetDirs() {
  const dirs = [];
  const visit = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        dirs.push(toPosix(relative(abs(TARGET), path)));
        visit(path);
      }
    }
  };
  if (existsSync(abs(TARGET))) visit(abs(TARGET));
  return dirs;
}

// Every file under dir, sorted; symlinks are listed, never followed.
function walk(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      return lstatSync(path).isDirectory() ? walk(path) : [path];
    });
}

function removeEmptyDirs(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) removeEmptyDirs(path);
  }
  if (dir !== abs(TARGET) && readdirSync(dir).length === 0) {
    rmSync(dir, { recursive: true });
    console.log(`removed ${toPosix(relative(root, dir))}/  (empty)`);
  }
}

function toPosix(path) {
  return path.split(sep).join('/');
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`${toPosix(relative(root, path))}: ${error.message}`);
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
