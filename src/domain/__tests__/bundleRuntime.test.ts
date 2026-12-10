import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import pin from '../../../scripts/backend-source.lock.json';
import { resolvePmlibSource } from '../../../scripts/stage-bundle-runtime.mjs';

it('uses an external pmlib source only when DUDU_PMLIB_SRC is set', () => {
  expect(resolvePmlibSource({})).toBeNull();
  expect(resolvePmlibSource({ DUDU_PMLIB_SRC: '' })).toBeNull();
  expect(resolvePmlibSource({ DUDU_PMLIB_SRC: 'ext/src' })).toBe(path.resolve('ext/src'));
});

it('publishes a clean checkout from the pinned archive and retains its active runtime on failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-stage-'));
  try {
    const app = path.join(dir, 'app');
    const scripts = path.join(app, 'scripts');
    const resources = path.join(app, 'src-tauri/resources');
    fs.mkdirSync(scripts, { recursive: true });
    for (const file of ['stage-bundle-runtime.mjs', 'backend-source.lock.json', 'herdr-core.lock.json', 'vendor']) {
      fs.cpSync(path.resolve('scripts', file), path.join(scripts, file), { recursive: true });
    }
    const cache = path.join(dir, '.cache/dudu-build');
    fs.mkdirSync(cache, { recursive: true });
    const tarball = path.join(cache, 'cpython-3.12.16-aarch64-apple-darwin.tar.gz');
    const bin = path.join(dir, 'python/bin');
    fs.mkdirSync(bin, { recursive: true });
    // A local archive large enough for the cache; only exercise extraction and publication.
    fs.writeFileSync(path.join(bin, 'python3'), randomBytes(1100000));
    execFileSync('tar', ['-czf', tarball, '-C', dir, 'python']);
    // Sibling checkouts track other commits; staging must not pick them up on its own.
    for (const sibling of ['pmlib/src', 'dudu/mods/pm-dash/skill/scripts']) {
      fs.mkdirSync(path.join(dir, sibling, 'pmlib'), { recursive: true });
      fs.writeFileSync(path.join(dir, sibling, 'pmlib/__init__.py'), '# unpinned\n');
    }
    const stage = (pmlibSrc = '') => spawnSync(process.execPath, [path.join(scripts, 'stage-bundle-runtime.mjs'), 'macos'], {
      cwd: app, encoding: 'utf8',
      env: { ...process.env, HOME: dir, USERPROFILE: dir, DUDU_PMLIB_SRC: pmlibSrc, DUDU_HC_BIN: path.join(bin, 'python3') },
    });
    const selector = path.join(resources, 'active-runtime.txt');
    const active = () => path.join(resources, fs.readFileSync(selector, 'utf8').trim());
    const first = stage();
    expect(first.status, first.stderr).toBe(0);
    const previous = active();
    const identityPath = path.join(previous, 'pmlib/build-identity.json');
    expect(JSON.parse(fs.readFileSync(identityPath, 'utf8'))).toMatchObject({
      variant: 'standalone', source_sha: pin.source_sha, commit: pin.standalone.commit,
    });
    // DUDU_HC_BIN stages a developer hc build instead of downloading the pinned release.
    expect(fs.existsSync(path.join(previous, 'herdr-core/herdr-core'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(previous, 'herdr-core/herdr-core.json'), 'utf8')))
      .toMatchObject({ source: 'DUDU_HC_BIN', generation: 1 });

    // A failure after pmlib validation must leave the old Python and backend together.
    fs.writeFileSync(tarball, Buffer.alloc(1100000, 1));
    const failed = stage();
    expect(failed.status).not.toBe(0);
    expect(active()).toBe(previous);
    expect(fs.existsSync(identityPath)).toBe(true);
    expect(fs.existsSync(path.join(previous, 'python/bin/python3'))).toBe(true);
    expect(fs.readdirSync(resources).sort()).toEqual(['active-runtime.txt', path.basename(previous)]);

    execFileSync('tar', ['-czf', tarball, '-C', dir, 'python']);
    const second = stage();
    expect(second.status, second.stderr).toBe(0);
    expect(active()).not.toBe(previous);
    expect(fs.existsSync(previous)).toBe(false);
    const verified = active();
    const explicit = stage(path.join(dir, 'pmlib/src'));
    expect(explicit.status).not.toBe(0);
    expect(explicit.stderr).toContain('Incomplete backend');
    expect(active()).toBe(verified);
    fs.appendFileSync(path.join(scripts, 'vendor/pmlib-src.tar.gz'), 'drift');
    const corrupt = stage();
    expect(corrupt.status).not.toBe(0);
    expect(corrupt.stderr).toContain('source archive SHA mismatch');
    expect(active()).toBe(verified);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
