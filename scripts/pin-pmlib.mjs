#!/usr/bin/env node
// The backend that dudu bundles is a release of pmlib (https://github.com/catundercar/pmlib). Its source is kept here
// as scripts/vendor/pmlib-src.tar.gz, and scripts/backend-source.lock.json names the release and holds the digests.
//
//   node scripts/pin-pmlib.mjs --from <pmlib clone> --ref v0.2.0    write the archive and the lock from a release tag
//   node scripts/pin-pmlib.mjs --check --from <pmlib clone>          the archive and the lock are that release, unchanged
//
// Exit status: 0 done or unchanged, 1 the check found a difference, 2 wrong usage.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { pmlibDigests, readBackendPin } from './stage-bundle-runtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVE = path.join(HERE, 'vendor', 'pmlib-src.tar.gz');
const LOCK = path.join(HERE, 'backend-source.lock.json');
const REPO_URL = 'https://github.com/catundercar/pmlib';
const BIG = { maxBuffer: 256 << 20 };

const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], BIG);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function tagCommit(repo, tag) {
  try {
    return git(repo, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`).toString().trim();
  } catch {
    throw new Error(`${repo} has no tag ${tag}: dudu bundles pmlib releases only`);
  }
}

// What the backend in `srcRoot` says about itself: the app compares these two with the lock while it runs.
function runtimeIdentity(srcRoot) {
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); from pmlib.contracts.build import runtime_identity; print(json.dumps(runtime_identity()))';
  for (const python of ['python3', 'python']) {
    try {
      return JSON.parse(execFileSync(python, ['-I', '-B', '-c', code, srcRoot], { stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`could not ask the backend in ${srcRoot} for its identity`);
    }
  }
  throw new Error('python3 is needed to ask the backend for its identity');
}

// Unpacks a tar or tar.gz of LICENSE and src/ into a new folder and returns what the lock records about it.
function describe(archiveFile, work) {
  const unpacked = fs.mkdtempSync(path.join(work, 'src-'));
  execFileSync('tar', ['-xf', archiveFile, '-C', unpacked]);
  const srcRoot = path.join(unpacked, 'src');
  const digests = pmlibDigests(srcRoot);
  const identity = runtimeIdentity(srcRoot);
  if (identity.source_sha !== digests.source_sha) {
    throw new Error(`the backend reports source_sha ${identity.source_sha}, staging computes ${digests.source_sha}`);
  }
  return { ...digests, capabilities: identity.capabilities };
}

function releaseTar(repo, commit, work) {
  const file = path.join(work, `pmlib-${commit}.tar`);
  fs.writeFileSync(file, git(repo, 'archive', '--format=tar', commit, 'LICENSE', 'src'));
  return file;
}

function write(repo, tag, work) {
  const commit = tagCommit(repo, tag);
  const tar = releaseTar(repo, commit, work);
  const archive = gzipSync(fs.readFileSync(tar), { level: 9 });
  const lock = { repo: REPO_URL, tag, commit, ...describe(tar, work), archive_sha256: sha256(archive) };
  const ordered = Object.fromEntries(
    ['repo', 'tag', 'commit', 'source_sha', 'capabilities', 'payload_sha256', 'archive_sha256'].map(key => [key, lock[key]]));
  fs.writeFileSync(ARCHIVE, archive);
  fs.writeFileSync(LOCK, JSON.stringify(ordered, null, 2) + '\n');
  console.log(`pin-pmlib: pinned pmlib ${tag} (${commit.slice(0, 12)}), source_sha ${lock.source_sha}`);
  return 0;
}

function check(repo, work) {
  const pin = readBackendPin();
  const wrong = [];
  const same = (what, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${what}: ${JSON.stringify(got)}, the lock says ${JSON.stringify(want)}`);
  };
  same('commit of tag ' + pin.tag, tagCommit(repo, pin.tag), pin.commit);
  same('sha256 of the archive', sha256(fs.readFileSync(ARCHIVE)), pin.archive_sha256);
  for (const [name, file] of [['the release', releaseTar(repo, pin.commit, work)], ['the archive', ARCHIVE]]) {
    const found = describe(file, work);
    for (const key of ['source_sha', 'payload_sha256', 'capabilities']) same(`${key} of ${name}`, found[key], pin[key]);
  }
  if (wrong.length) {
    console.error(`pin-pmlib: the bundled backend is not pmlib ${pin.tag} as locked:\n  ` + wrong.join('\n  '));
    console.error(`  To pin a release: node scripts/pin-pmlib.mjs --from <pmlib clone> --ref <tag>`);
    return 1;
  }
  console.log(`pin-pmlib: the archive and the lock are pmlib ${pin.tag} (${pin.commit.slice(0, 12)})`);
  return 0;
}

function main(argv) {
  const value = flag => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const repo = value('--from');
  const tag = value('--ref');
  const checking = argv.includes('--check');
  if (!repo || checking === Boolean(tag) || !fs.existsSync(path.join(repo, 'src', 'pmlib'))) {
    console.error('Usage: node scripts/pin-pmlib.mjs --from <pmlib clone> (--ref <tag> | --check)');
    return 2;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-pin-pmlib-'));
  try {
    return checking ? check(repo, work) : write(repo, tag, work);
  } catch (error) {
    console.error(`pin-pmlib: ${error.message}`);
    return 1;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

process.exit(main(process.argv.slice(2)));
