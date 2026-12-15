#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const RESOURCES_DIR = path.join(REPO_ROOT, 'src-tauri', 'resources');
const CACHE_DIR = path.join(os.homedir(), '.cache', 'dudu-build');

const WIN_PYTHON_URL = 'https://www.python.org/ftp/python/3.12.9/python-3.12.9-embed-amd64.zip';
const WIN_PYTHON_CACHE = 'python-3.12.9-embed-amd64.zip';

const MAC_PYTHON_URL =
  'https://github.com/astral-sh/python-build-standalone/releases/download/20261124/cpython-3.12.16%2B20261124-aarch64-apple-darwin-install_only_stripped.tar.gz';
const MAC_PYTHON_CACHE = 'cpython-3.12.16-aarch64-apple-darwin.tar.gz';

function parseTarget() {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--target');
  const raw = idx >= 0 ? args[idx + 1] : args[0];
  if (raw === 'windows' || raw === 'macos' || raw === 'clean') {
    return raw;
  }
  console.error('Usage: node scripts/stage-bundle-runtime.mjs --target <windows|macos|clean>');
  process.exit(1);
}

const ACTIVE_RUNTIME = 'active-runtime.txt';
const GENERATION = /^runtime-[0-9a-f-]{36}$/;

function cleanStagedDirs() {
  if (!fs.existsSync(RESOURCES_DIR)) return;
  for (const name of fs.readdirSync(RESOURCES_DIR)) {
    if (['python', 'pmlib', 'bin', ACTIVE_RUNTIME].includes(name) || GENERATION.test(name)) {
      fs.rmSync(path.join(RESOURCES_DIR, name), { recursive: true, force: true });
    }
  }
}

// The pinned archive in scripts/vendor is the default. Sibling checkouts (../pmlib,
// ../dudu) are never picked up implicitly: they track other commits and would fail the
// SHA pin. Set DUDU_PMLIB_SRC to stage from an external source tree on purpose.
export function resolvePmlibSource(env = process.env) {
  return env.DUDU_PMLIB_SRC ? path.resolve(env.DUDU_PMLIB_SRC) : null;
}

function copyFilteredDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (
      entry.name === '__pycache__' ||
      entry.name === '.DS_Store' ||
      entry.name === 'tests' ||
      entry.name.endsWith('.pyc') ||
      entry.name.endsWith('.egg-info')
    ) {
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// The producer's source_sha covers shared Python and schemas. The second digest also
// pins entry points (including rpc.py), fixtures and installer data to their source commit.
function stagedDigests(root) {
  const adapters = new Set(['__init__.py', '__main__.py', 'rpc.py', 'installer.py']);
  const core = createHash('sha256');
  const payload = createHash('sha256');
  const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map(rel => rel.split(path.sep).join('/')).sort();
  for (const rel of files) {
    const file = path.join(root, rel);
    if (!fs.statSync(file).isFile()) continue;
    const normalized = fs.readFileSync(file, 'latin1').replace(/\r\n/g, '\n');
    const digest = createHash('sha256').update(normalized, 'latin1').digest();
    payload.update(rel + '\0').update(digest);
    if (!rel.startsWith('pmlib/')) continue;
    const key = rel.slice('pmlib/'.length);
    if (key.split('/').some(dir => ['.git', '__pycache__', 'skill_data'].includes(dir)) ||
        adapters.has(key) || path.posix.basename(key).startsWith('test_')) continue;
    if (key.endsWith('.py') || /^contracts\/[^/]+\.schema\.json$/.test(key)) {
      core.update(key + '\0').update(digest);
    }
  }
  return { source_sha: core.digest('hex'), payload_sha256: payload.digest('hex') };
}

// Copies what is staged from the `src` folder of a pmlib release (https://github.com/catundercar/pmlib) into the
// empty folder `dest`, and returns the digests of the copy.
function copyPmlib(srcRoot, dest) {
  for (const file of ['__init__.py', 'contracts/build.py', '__main__.py', 'rpc.py', 'installer.py']) {
    if (!fs.statSync(path.join(srcRoot, 'pmlib', file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Incomplete backend: missing pmlib/${file} in ${srcRoot}`);
    }
  }
  for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
    if (entry.isFile() && /^pm.*\.py$/i.test(entry.name)) {
      fs.copyFileSync(path.join(srcRoot, entry.name), path.join(dest, entry.name));
    }
  }
  copyFilteredDir(path.join(srcRoot, 'pmlib'), path.join(dest, 'pmlib'));
  return stagedDigests(dest);
}

// The digests that staging `srcRoot` would give, whatever the lock says (scripts/pin-pmlib.mjs writes the lock from them).
export function pmlibDigests(srcRoot) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-pmlib-digest-'));
  try {
    return copyPmlib(srcRoot, temp);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function readBackendPin() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'backend-source.lock.json'), 'utf8'));
}

export function stagePmlib(srcRoot = resolvePmlibSource(), destRoot = path.join(RESOURCES_DIR, 'pmlib')) {
  if (!srcRoot) throw new Error('pmlib source not given. Set DUDU_PMLIB_SRC or stage from scripts/vendor/pmlib-src.tar.gz.');
  const pin = readBackendPin();
  fs.mkdirSync(path.dirname(destRoot), { recursive: true });
  const temp = fs.mkdtempSync(destRoot + '.tmp-');
  try {
    const digests = copyPmlib(srcRoot, temp);
    if (digests.source_sha !== pin.source_sha || digests.payload_sha256 !== pin.payload_sha256) {
      throw new Error(`Backend SHA mismatch for pmlib ${pin.tag}@${pin.commit} from ${srcRoot}: expected source_sha ${pin.source_sha}, payload ${pin.payload_sha256}; staged source_sha ${digests.source_sha}, payload ${digests.payload_sha256}`);
    }
    const identity = { ...digests, build_id: 'sha256:' + digests.source_sha, pmlib: pin.tag, commit: pin.commit };
    fs.writeFileSync(path.join(temp, 'build-identity.json'), JSON.stringify(identity, null, 2) + '\n');
    fs.renameSync(temp, destRoot);
    console.log(`[stage-bundle-runtime] staged pmlib ${pin.tag}@${pin.commit.slice(0, 12)} (source_sha ${digests.source_sha})`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function ensureCachedDownload(url, cacheFileName) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const target = path.join(CACHE_DIR, cacheFileName);
  if (fs.existsSync(target) && fs.statSync(target).size > 1024 * 1024) {
    console.log(`[stage-bundle-runtime] using cached ${target}`);
    return target;
  }
  console.log(`[stage-bundle-runtime] downloading ${url}`);
  const tmpFile = `${target}.${randomUUID()}.part`;
  try {
    execFileSync('curl', ['-fsSL', '-o', tmpFile, url], { stdio: 'inherit' });
    fs.renameSync(tmpFile, target);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
  return target;
}

function stageWindowsRuntime(root) {
  const zipPath = ensureCachedDownload(WIN_PYTHON_URL, WIN_PYTHON_CACHE);
  const pyDest = path.join(root, 'python');
  fs.mkdirSync(pyDest, { recursive: true });

  unzip(zipPath, pyDest);

  const pthFile = fs.readdirSync(pyDest).find((f) => /^python\d+\._pth$/i.test(f));
  if (pthFile) {
    const pthFull = path.join(pyDest, pthFile);
    const lines = fs
      .readFileSync(pthFull, 'utf8')
      .split(/\r?\n/)
      .map((line) => (line.trim() === '#import site' ? 'import site' : line));
    if (!lines.some((l) => l.trim() === '../pmlib')) {
      lines.unshift('../pmlib');
    }
    if (!lines.some((l) => l.trim() === 'import site')) {
      lines.push('import site');
    }
    fs.writeFileSync(pthFull, `${lines.filter(Boolean).join('\r\n')}\r\n`, 'utf8');
  }

  // Strip unused GUI Tcl/Tk/pip overhead if present, keep stdlib + zip intact.
  console.log('[stage-bundle-runtime] staged Windows embeddable Python 3.12.9');
}

function stageMacosRuntime(root) {
  const tarPath = ensureCachedDownload(MAC_PYTHON_URL, MAC_PYTHON_CACHE);
  const pyDest = path.join(root, 'python');
  fs.mkdirSync(pyDest, { recursive: true });
  execFileSync('tar', ['-xzf', tarPath, '--strip-components=1', '-C', pyDest], { stdio: 'inherit' });

  // Trim static/dev headers if any to keep macOS bundle lean
  for (const trimDir of ['include', 'share']) {
    fs.rmSync(path.join(pyDest, trimDir), { recursive: true, force: true });
  }
  console.log('[stage-bundle-runtime] staged macOS standalone Python 3.12');
}

// Herdr Core (hc) is pinned in herdr-core.lock.json, copied from the release manifest at
// https://releases.herdr.dev/core/<version>/manifest.json. The archive is downloaded once into
// ~/.cache/dudu-build, checked against the pinned SHA-256 every time it is used, and staged
// whole: on macOS the signed `Herdr Core.app` (never a binary copied out of it, which would
// break its signature), on Windows herdr-core.exe with the ConPTY files beside it. Herdr's
// LICENSE and THIRD-PARTY-NOTICES ship in the same archive and are staged next to it.
// DUDU_HC_BIN stages a developer build instead (a herdr-core binary or a `.app`).
const HC_LOCK_FILE = path.join(__dirname, 'herdr-core.lock.json');
const HC_DIR = 'herdr-core';
const HC_APP = 'Herdr Core.app';

export function readHerdrCoreLock(file = HC_LOCK_FILE) {
  const lock = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(lock.version ?? '') || !Number.isInteger(lock.generation) ||
      !lock.targets || typeof lock.targets !== 'object') {
    throw new Error(`Malformed Herdr Core lock: ${file}`);
  }
  return lock;
}

/** @param {string} target @param {string} [arch] */
export function herdrCoreTargetKey(target, arch = process.arch) {
  const cpu = { arm64: 'aarch64', aarch64: 'aarch64', x64: 'x86_64', x86_64: 'x86_64' }[arch];
  if (!cpu) throw new Error(`No Herdr Core build for CPU ${arch}`);
  return `${target}-${cpu}`;
}

export function lockedHerdrCoreArtifact(lock, key) {
  const entry = lock.targets[key];
  if (!entry || !/^https:\/\//.test(entry.url ?? '') || !/^[0-9a-f]{64}$/.test(entry.sha256 ?? '')) {
    throw new Error(`Herdr Core ${lock.version} lock has no usable entry for ${key}`);
  }
  const ext = entry.url.endsWith('.zip') ? '.zip' : '.tar.gz';
  return { key, url: entry.url, sha256: entry.sha256, cacheName: `herdr-core-${lock.version}-${key}${ext}` };
}

export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function verifySha256(file, expected) {
  const actual = sha256File(file);
  if (actual !== expected) {
    throw new Error(`Herdr Core archive SHA-256 mismatch for ${file}: expected ${expected}, got ${actual}. ` +
      'Delete the file to download it again, or update scripts/herdr-core.lock.json from the release manifest.');
  }
}

function curlDownload(url, dest) {
  execFileSync('curl', ['-fsSL', '--retry', '2', '-o', dest, url], { stdio: 'inherit' });
}

/** The pinned archive from the cache, downloading it first when absent. Never trusts an unchecked file. */
export function fetchHerdrCoreArchive(artifact, { cacheDir = CACHE_DIR, download = curlDownload } = {}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const target = path.join(cacheDir, artifact.cacheName);
  if (fs.existsSync(target)) {
    verifySha256(target, artifact.sha256);
    console.log(`[stage-bundle-runtime] using cached ${target}`);
    return target;
  }
  console.log(`[stage-bundle-runtime] downloading ${artifact.url}`);
  const part = `${target}.${randomUUID()}.part`;
  try {
    download(artifact.url, part);
    verifySha256(part, artifact.sha256);
    fs.renameSync(part, target);
  } finally {
    fs.rmSync(part, { force: true });
  }
  console.log(`[stage-bundle-runtime] downloaded ${artifact.cacheName} (${fs.statSync(target).size} bytes)`);
  return target;
}

function verifyHerdrCoreSignature(app, requirement) {
  if (process.platform !== 'darwin') {
    throw new Error('Staging Herdr Core for macOS needs macOS: its signature is checked with codesign');
  }
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', '-R', requirement, app], { stdio: 'pipe' });
  } catch (err) {
    throw new Error(`${app} is not a signed Herdr release: ${String(err.stderr || err.message).trim()}`);
  }
}

function copyTree(src, dest) {
  // ditto keeps a bundle's signature, symlinks and extended attributes intact.
  if (process.platform === 'darwin') execFileSync('/usr/bin/ditto', [src, dest]);
  else fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
}

// Unpacks a .zip into dest. On Windows this uses the system's bsdtar
// (%SystemRoot%\\System32\\tar.exe, Windows 10 1803 and later), which reads zip
// files; a tar found earlier on PATH may be GNU tar (Git Bash), which cannot.
// Windows PowerShell 5.1's Expand-Archive is only the fallback: on GitHub's
// Windows runners it fails with "Cannot find an overload for ExtractToDirectory".
function unzip(zipPath, dest) {
  fs.mkdirSync(dest, { recursive: true });
  if (process.platform !== 'win32') {
    execFileSync('unzip', ['-qo', zipPath, '-d', dest], { stdio: 'inherit' });
    return;
  }
  const systemTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (fs.existsSync(systemTar)) {
    execFileSync(systemTar, ['-xf', zipPath, '-C', dest], { stdio: 'inherit' });
    return;
  }
  execFileSync(
    'powershell',
    ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:DUDU_ZIP -DestinationPath $env:DUDU_DEST -Force'],
    { stdio: 'inherit', env: { ...process.env, DUDU_ZIP: zipPath, DUDU_DEST: dest } },
  );
}

function extractArchive(archive, dest) {
  fs.mkdirSync(dest, { recursive: true });
  if (!archive.endsWith('.zip')) {
    execFileSync('tar', ['-xzf', archive, '-C', dest]);
  } else {
    unzip(archive, dest);
  }
}

function binaryVersion(bin) {
  const out = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10_000 });
  return /(\d+\.\d+\.\d+)/.exec(out.stdout ?? '')?.[1] ?? null;
}

function stageHerdrCoreOverride(dest, target, override) {
  const real = fs.realpathSync(override);
  const app = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(real)?.[1] ?? (real.endsWith('.app') ? real : null);
  fs.mkdirSync(dest, { recursive: true });
  let bin;
  if (app && target === 'macos') {
    copyTree(app, path.join(dest, HC_APP));
    bin = path.join(dest, HC_APP, 'Contents', 'MacOS', 'herdr-core');
  } else {
    bin = path.join(dest, target === 'windows' ? 'herdr-core.exe' : 'herdr-core');
    fs.copyFileSync(real, bin);
    fs.chmodSync(bin, 0o755);
  }
  console.warn(`[stage-bundle-runtime] DUDU_HC_BIN: staged developer build ${real}, not the pinned release`);
  const runnable = process.platform === (target === 'windows' ? 'win32' : 'darwin');
  return { version: runnable ? binaryVersion(bin) : null, source: 'DUDU_HC_BIN' };
}

/**
 * @param {string} root
 * @param {{ target: string, arch?: string, lock?: any, cacheDir?: string, override?: string,
 *   download?: (url: string, dest: string) => void, verifySignature?: (app: string, requirement: string) => void }} options
 */
export function stageHerdrCore(root, {
  target, arch = process.arch, lock = readHerdrCoreLock(), cacheDir = CACHE_DIR,
  download = curlDownload, verifySignature = verifyHerdrCoreSignature, override = process.env.DUDU_HC_BIN,
} = {}) {
  const dest = path.join(root, HC_DIR);
  let meta;
  if (override) {
    meta = stageHerdrCoreOverride(dest, target, override);
  } else {
    const artifact = lockedHerdrCoreArtifact(lock, herdrCoreTargetKey(target, arch));
    const archive = fetchHerdrCoreArchive(artifact, { cacheDir, download });
    fs.mkdirSync(root, { recursive: true });
    const unpacked = fs.mkdtempSync(path.join(root, '.herdr-core-'));
    try {
      extractArchive(archive, unpacked);
      fs.mkdirSync(dest, { recursive: true });
      const payload = target === 'macos' ? [HC_APP] : ['herdr-core.exe', 'conpty'];
      for (const name of [...payload, 'LICENSE', 'THIRD-PARTY-NOTICES']) {
        if (!fs.existsSync(path.join(unpacked, name))) throw new Error(`${artifact.cacheName} holds no ${name}`);
      }
      if (target === 'macos') verifySignature(path.join(unpacked, HC_APP), lock.macos_codesign_requirement);
      for (const name of [...payload, 'LICENSE', 'THIRD-PARTY-NOTICES']) {
        copyTree(path.join(unpacked, name), path.join(dest, name));
      }
      if (target === 'macos') verifySignature(path.join(dest, HC_APP), lock.macos_codesign_requirement);
    } finally {
      fs.rmSync(unpacked, { recursive: true, force: true });
    }
    meta = { version: lock.version, source: artifact.url, sha256: artifact.sha256, target: artifact.key };
  }
  const identity = { ...meta, generation: lock.generation, generation_min_version: lock.generation_min_version };
  fs.writeFileSync(path.join(dest, 'herdr-core.json'), JSON.stringify(identity, null, 2) + '\n');
  console.log(`[stage-bundle-runtime] staged Herdr Core ${identity.version ?? '(version unknown)'} for ${target}`);
  return dest;
}

// The default source holds LICENSE and src/ of the pmlib release that scripts/backend-source.lock.json names.
// scripts/pin-pmlib.mjs writes the archive and the lock together, and checks them against the pmlib repository.
function unpackPinnedSource(temp) {
  const archive = path.join(__dirname, 'vendor', 'pmlib-src.tar.gz');
  const pin = readBackendPin();
  const sha = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  if (sha !== pin.archive_sha256) throw new Error('Pinned pmlib source archive SHA mismatch');
  const unpacked = path.join(temp, 'source');
  fs.mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  return path.join(unpacked, 'src');
}

function stageRuntime(target) {
  fs.mkdirSync(RESOURCES_DIR, { recursive: true });
  const temp = fs.mkdtempSync(path.join(path.dirname(RESOURCES_DIR), '.runtime-stage-'));
  const root = path.join(temp, 'runtime');
  const generation = 'runtime-' + randomUUID();
  const active = path.join(RESOURCES_DIR, ACTIVE_RUNTIME);
  try {
    const src = resolvePmlibSource() ?? unpackPinnedSource(temp);
    stagePmlib(src, path.join(root, 'pmlib'));
    if (target === 'windows') stageWindowsRuntime(root);
    else stageMacosRuntime(root);
    stageHerdrCore(root, { target });
    const python = path.join(root, 'python', target === 'windows' ? 'python.exe' : 'bin/python3');
    const pythonFile = fs.statSync(python, { throwIfNoEntry: false });
    if (!pythonFile?.isFile() || !pythonFile.size) throw new Error(`Missing staged Python: ${python}`);

    // rename over a nonempty directory is not portable. Publish the whole generation
    // with one atomic file replacement; readers can only select a complete runtime.
    const selector = path.join(temp, ACTIVE_RUNTIME);
    fs.writeFileSync(selector, generation + '\n');
    const previous = fs.existsSync(active) ? fs.readFileSync(active, 'utf8').trim() : '';
    const final = path.join(RESOURCES_DIR, generation);
    fs.renameSync(root, final);
    try {
      fs.renameSync(selector, active);
    } catch (err) {
      fs.rmSync(final, { recursive: true, force: true });
      throw err;
    }
    if (GENERATION.test(previous)) fs.rmSync(path.join(RESOURCES_DIR, previous), { recursive: true, force: true });
    for (const legacy of ['python', 'pmlib', 'bin']) {
      fs.rmSync(path.join(RESOURCES_DIR, legacy), { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === __filename) {
  const target = parseTarget();
  if (target === 'clean') cleanStagedDirs();
  else stageRuntime(target);
}
