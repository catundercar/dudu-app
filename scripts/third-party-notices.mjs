#!/usr/bin/env node
// Writes THIRD-PARTY-NOTICES.txt: every npm package and Rust crate that ships inside
// the dudu apps, with its licence text. Packages that share a licence text are listed
// together above one copy of it.
//
//   node scripts/third-party-notices.mjs [out]   (default: src-tauri/resources/THIRD-PARTY-NOTICES.txt)
//
// Needs `npm ci` (licence files are read from node_modules) and cargo (crate sources
// are read from the cargo registry; `cargo metadata` fetches them if missing).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(process.argv[2] ?? path.join(ROOT, 'src-tauri/resources/THIRD-PARTY-NOTICES.txt'));
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)([-._].*)?$/i;

// Android libraries from src-tauri/gen/android/app/build.gradle.kts (and the Kotlin
// standard library they pull in). All are Apache-2.0; the Apache text is printed once
// below together with the Rust crates under it.
const ANDROID = [
  'androidx.webkit:webkit', 'androidx.appcompat:appcompat', 'androidx.activity:activity-ktx',
  'com.google.android.material:material', 'androidx.lifecycle:lifecycle-process',
  'org.jetbrains.kotlin:kotlin-stdlib',
];

function licenseTexts(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter(name => LICENSE_FILE.test(name) && fs.statSync(path.join(dir, name)).isFile())
    .sort()
    .map(name => fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n').trim());
}

/** Production npm packages, from package-lock.json (dev-only packages are left out). */
function npmPackages() {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const out = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key.startsWith('node_modules/') || entry.dev) continue;
    const dir = path.join(ROOT, key);
    if (!fs.existsSync(dir)) continue; // optional package for another platform
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    out.push({
      kind: 'npm',
      name: pkg.name ?? key.slice(key.lastIndexOf('node_modules/') + 13),
      version: pkg.version ?? entry.version,
      license: typeof pkg.license === 'string' ? pkg.license : (entry.license ?? 'see licence text'),
      texts: licenseTexts(dir),
    });
  }
  return out;
}

/** Rust crates linked into the apps: normal (not dev or build) dependencies of the workspace. */
function crates() {
  const meta = JSON.parse(execFileSync('cargo', [
    'metadata', '--format-version', '1', '--manifest-path', path.join(ROOT, 'src-tauri/Cargo.toml'),
  ], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
  const byId = new Map(meta.packages.map(p => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map(n => [n.id, n]));
  const members = new Set(meta.workspace_members);
  const seen = new Set();
  const queue = [...members];
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (dep.dep_kinds.some(k => k.kind === null)) queue.push(dep.pkg);
    }
  }
  return [...seen].filter(id => !members.has(id)).map(id => {
    const p = byId.get(id);
    const dir = path.dirname(p.manifest_path);
    const texts = licenseTexts(dir);
    if (!texts.length && p.license_file) {
      texts.push(fs.readFileSync(path.join(dir, p.license_file), 'utf8').replace(/\r\n/g, '\n').trim());
    }
    return { kind: 'crate', name: p.name, version: p.version, license: p.license ?? 'see licence text', texts };
  });
}

function main() {
  const all = [...npmPackages(), ...crates()].sort((a, b) =>
    a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const android = ANDROID.map(name => ({ kind: 'android', name, version: '', license: 'Apache-2.0', texts: [] }));

  // Group packages by their exact licence text so each text is printed once.
  const groups = new Map();
  const missing = [];
  for (const p of all) {
    if (!p.texts.length) { missing.push(p); continue; }
    const text = p.texts.join('\n\n' + '-'.repeat(40) + '\n\n');
    const key = crypto.createHash('sha256').update(text).digest('hex');
    if (!groups.has(key)) groups.set(key, { text, packages: [] });
    groups.get(key).packages.push(p);
  }
  const label = p => `${p.name}${p.version ? ' ' + p.version : ''} (${p.license})`;
  const rule = '='.repeat(78);
  const lines = [
    'THIRD-PARTY NOTICES',
    '',
    'dudu (MIT, https://github.com/catundercar/dudu-app) includes the open-source',
    'software listed below. Each licence text is followed by the packages it covers.',
    '',
    'Also bundled, with their own notices shipped next to them inside the desktop app:',
    '- Herdr Core (Apache-2.0): herdr-core/LICENSE and herdr-core/THIRD-PARTY-NOTICES',
    '- CPython (PSF License), built by python-build-standalone (MPL-2.0): LICENSE.txt',
    '  inside the bundled python folder',
    '',
    `npm packages: ${all.filter(p => p.kind === 'npm').length}; Rust crates: ${all.filter(p => p.kind === 'crate').length}; ` +
      `Android libraries: ${android.length}`,
    '',
    'Android app only (Apache-2.0, text below with the Apache-2.0 crates):',
    ...android.map(p => `- ${p.name}`),
  ];
  if (missing.length) {
    lines.push('', 'Packages that ship no licence file; their declared licence applies:');
    lines.push(...missing.map(p => `- ${label(p)}`));
  }
  const ordered = [...groups.values()].sort((a, b) => b.packages.length - a.packages.length);
  for (const g of ordered) {
    lines.push('', rule, '');
    lines.push(...g.packages.map(p => `- ${label(p)}`));
    lines.push('', g.text);
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, lines.join('\n') + '\n');
  console.log(`third-party-notices: ${all.length} packages, ${ordered.length} licence texts, ` +
    `${missing.length} without a licence file -> ${path.relative(ROOT, OUT)}`);
}

main();
