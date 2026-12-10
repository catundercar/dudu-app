import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fetchHerdrCoreArchive,
  herdrCoreTargetKey,
  lockedHerdrCoreArtifact,
  readHerdrCoreLock,
  stageHerdrCore,
} from '../../../scripts/stage-bundle-runtime.mjs';

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-hc-stage-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A release-shaped tarball: `Herdr Core.app`, LICENSE and THIRD-PARTY-NOTICES at the top. */
function fakeRelease(): { archive: string; sha256: string } {
  const src = path.join(dir, 'release');
  const macos = path.join(src, 'Herdr Core.app/Contents/MacOS');
  fs.mkdirSync(macos, { recursive: true });
  fs.writeFileSync(path.join(macos, 'herdr-core'), '#!/bin/sh\necho hc 9.9.9\n', { mode: 0o755 });
  fs.writeFileSync(path.join(src, 'LICENSE'), 'Apache License 2.0\n');
  fs.writeFileSync(path.join(src, 'THIRD-PARTY-NOTICES'), 'notices\n');
  const archive = path.join(dir, 'herdr-core-macos-aarch64.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', src, 'Herdr Core.app', 'LICENSE', 'THIRD-PARTY-NOTICES']);
  return { archive, sha256: createHash('sha256').update(fs.readFileSync(archive)).digest('hex') };
}

function lockFor(sha256: string) {
  return {
    version: '9.9.9',
    generation: 1,
    generation_min_version: '9.0.0',
    macos_codesign_requirement: '=identifier "dev.herdr.core"',
    targets: {
      'macos-aarch64': { url: 'https://releases.herdr.dev/core/9.9.9/herdr-core-macos-aarch64.tar.gz', sha256 },
    },
  };
}

describe('Herdr Core lock', () => {
  it('pins every published target to the official release server', () => {
    const lock = readHerdrCoreLock();
    expect(Object.keys(lock.targets).sort()).toEqual([
      'linux-aarch64', 'linux-x86_64', 'macos-aarch64', 'macos-x86_64', 'windows-x86_64',
    ]);
    for (const [key, entry] of Object.entries(lock.targets) as [string, { url: string; sha256: string }][]) {
      expect(entry.url.startsWith(`https://releases.herdr.dev/core/${lock.version}/herdr-core-${key}.`)).toBe(true);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(lock.macos_codesign_requirement).toContain('2W9652Q7QR');
  });

  it('maps build targets to release targets and rejects unknown ones', () => {
    expect(herdrCoreTargetKey('macos', 'arm64')).toBe('macos-aarch64');
    expect(herdrCoreTargetKey('macos', 'x64')).toBe('macos-x86_64');
    expect(herdrCoreTargetKey('windows', 'x64')).toBe('windows-x86_64');
    expect(() => herdrCoreTargetKey('windows', 'ia32')).toThrow(/No Herdr Core build/);
    const lock = readHerdrCoreLock();
    expect(lockedHerdrCoreArtifact(lock, 'windows-x86_64').cacheName).toBe(`herdr-core-${lock.version}-windows-x86_64.zip`);
    expect(() => lockedHerdrCoreArtifact(lock, 'windows-aarch64')).toThrow(/no usable entry/);
    expect(() => lockedHerdrCoreArtifact({ ...lock, targets: { x: { url: 'http://a', sha256: 'zz' } } }, 'x')).toThrow();
  });
});

describe('staging Herdr Core', () => {
  it('stages the whole verified app with its licenses and stays offline once cached', () => {
    const { archive, sha256 } = fakeRelease();
    const cacheDir = path.join(dir, 'cache');
    const downloads: string[] = [];
    const signed: string[] = [];
    const options = {
      target: 'macos', arch: 'arm64', lock: lockFor(sha256), cacheDir, override: '',
      download: (url: string, dest: string) => { downloads.push(url); fs.copyFileSync(archive, dest); },
      verifySignature: (app: string) => { signed.push(app); },
    };
    const first = stageHerdrCore(path.join(dir, 'one'), options);
    expect(fs.existsSync(path.join(first, 'Herdr Core.app/Contents/MacOS/herdr-core'))).toBe(true);
    expect(fs.statSync(path.join(first, 'Herdr Core.app/Contents/MacOS/herdr-core')).mode & 0o111).toBeTruthy();
    expect(fs.readFileSync(path.join(first, 'LICENSE'), 'utf8')).toContain('Apache');
    expect(fs.existsSync(path.join(first, 'THIRD-PARTY-NOTICES'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(first, 'herdr-core.json'), 'utf8'))).toMatchObject({
      version: '9.9.9', generation: 1, generation_min_version: '9.0.0', sha256, target: 'macos-aarch64',
    });
    // Checked in the archive and again where it was staged.
    expect(signed).toEqual([expect.stringContaining('Herdr Core.app'), path.join(first, 'Herdr Core.app')]);
    expect(fs.readdirSync(cacheDir)).toEqual(['herdr-core-9.9.9-macos-aarch64.tar.gz']);

    stageHerdrCore(path.join(dir, 'two'), options);
    expect(downloads).toHaveLength(1);
  });

  it('fails hard on a download or cached archive that does not match the lock', () => {
    const { archive, sha256 } = fakeRelease();
    const cacheDir = path.join(dir, 'cache');
    const wrong = '0'.repeat(64);
    const artifact = lockedHerdrCoreArtifact(lockFor(wrong), 'macos-aarch64');
    expect(() => fetchHerdrCoreArchive(artifact, {
      cacheDir, download: (_url: string, dest: string) => fs.copyFileSync(archive, dest),
    })).toThrow(/SHA-256 mismatch/);
    expect(fs.readdirSync(cacheDir)).toEqual([]);

    fs.writeFileSync(path.join(cacheDir, artifact.cacheName), 'tampered');
    expect(() => stageHerdrCore(path.join(dir, 'bad'), {
      target: 'macos', arch: 'arm64', lock: lockFor(sha256), cacheDir, override: '',
      download: () => { throw new Error('must not download over a cached file'); },
      verifySignature: () => {},
    })).toThrow(/SHA-256 mismatch/);
    expect(fs.existsSync(path.join(dir, 'bad/herdr-core/Herdr Core.app'))).toBe(false);
  });

  it('refuses an app whose signature does not verify', () => {
    const { archive, sha256 } = fakeRelease();
    expect(() => stageHerdrCore(path.join(dir, 'out'), {
      target: 'macos', arch: 'arm64', lock: lockFor(sha256), cacheDir: path.join(dir, 'cache'), override: '',
      download: (_url: string, dest: string) => fs.copyFileSync(archive, dest),
      verifySignature: (app: string) => { throw new Error(`${app} is not a signed Herdr release`); },
    })).toThrow(/not a signed Herdr release/);
    expect(fs.existsSync(path.join(dir, 'out/herdr-core/Herdr Core.app'))).toBe(false);
  });
});
