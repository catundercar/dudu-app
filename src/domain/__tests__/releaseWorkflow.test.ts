import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import pkg from '../../../package.json';

type Step = { name?: string; run?: string; uses?: string; with?: Record<string, string> };
type Job = { if?: string; needs?: string | string[]; permissions?: Record<string, string>; env?: Record<string, string>; steps: Step[] };
const workflow = parse(fs.readFileSync(path.resolve('.github/workflows/release.yml'), 'utf8')) as {
  on: { push: { tags: string[] } } & Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
};
const { jobs } = workflow;
const runs = (job: Job) => job.steps.map(step => step.run ?? '').join('\n');
const step = (job: Job, name: string) => job.steps.find(s => s.name === name)!;
const RELEASE_FILES = [
  'dudu-macos-aarch64.dmg',
  'dudu-daemon-macos-aarch64.tar.gz',
  'THIRD-PARTY-NOTICES.txt',
  'dudu-windows-x64-setup.exe',
  'dudu-windows-x64.msi',
  'dudu-daemon-windows-x64.exe',
  'dudu-android-arm64.apk',
];
const ATTACHED = [
  'dudu-macos-aarch64.dmg', 'dudu-daemon-macos-aarch64.tar.gz', 'dudu-windows-x64-setup.exe', 'dudu-windows-x64.msi',
  'dudu-daemon-windows-x64.exe', 'dudu-android-arm64.apk', 'THIRD-PARTY-NOTICES.txt',
];

it('releases only for v* tags, after version, test and privacy checks', () => {
  expect(Object.keys(workflow.on)).toEqual(['push', 'workflow_dispatch']);
  expect(workflow.on.push.tags).toEqual(['v*']);
  // A manual run builds the macOS files only and never reaches the release job.
  for (const job of ['build-windows', 'build-android', 'draft-release']) expect(jobs[job].if, job).toBe("github.event_name == 'push'");
  expect(jobs['build-macos'].if).toBeUndefined();
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(runs(jobs.verify)).toContain('npm run check:privacy');
  expect(runs(jobs.verify)).toMatch(/npm run typecheck && npm test/);
  expect(jobs['build-macos'].needs).toBe('verify');
  expect(jobs['build-windows'].needs).toBe('verify');
  expect(jobs['build-android'].needs).toBe('verify');
  expect(jobs['draft-release'].needs).toEqual(['build-macos', 'build-windows', 'build-android']);
});

it('uploads exactly the fixed release file names to a draft release', () => {
  const uploaded = [jobs['build-macos'], jobs['build-windows'], jobs['build-android']]
    .flatMap(job => job.steps.filter(s => s.uses?.startsWith('actions/upload-artifact')))
    .flatMap(s => s.with!.path.trim().split('\n').map(p => path.posix.basename(p.trim())));
  expect(uploaded).toEqual(RELEASE_FILES);

  const release = jobs['draft-release'];
  expect(release.permissions).toEqual({ contents: 'write' });
  expect(step(release, 'Write SHA256SUMS.txt').run).toContain(`files="${ATTACHED.join(' ')}"`);
  const create = step(release, 'Create draft GitHub Release').run!;
  expect(create).toContain('gh release create "$GITHUB_REF_NAME" --draft');
  expect(create).not.toMatch(/--draft=false|release edit|--latest/);
  const attached = create.split(/\s+/).filter(word => /^[\w.-]+\.(dmg|gz|exe|msi|apk|txt)$/.test(word));
  expect(attached).toEqual([...ATTACHED, 'SHA256SUMS.txt']);
});

it('signs the APK with the release key and refuses a debug-signed one', () => {
  const android = jobs['build-android'];
  const required = step(android, 'Require the signing secrets');
  for (const secret of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD']) {
    expect(JSON.stringify((required as Step & { env?: Record<string, string> }).env)).toContain(`secrets.${secret}`);
  }
  expect(android.steps.findIndex(s => s.name === 'Require the signing secrets')).toBe(1);
  expect(step(android, 'Check the APK signature').run).toContain('CN=Android Debug');
  expect(step(android, 'Remove the keystore').run).toContain('keystore.properties');
});

it('writes the third-party notices into every app bundle before building it', () => {
  for (const [job, build] of [['build-macos', 'Build macOS app & dmg bundles'], ['build-windows', 'Build Windows NSIS and MSI installers'],
    ['build-android', 'Build the Android APK']]) {
    const names = jobs[job].steps.map(s => s.name);
    const write = names.indexOf('Write third-party notices into the bundle');
    expect(write, job).toBeGreaterThan(-1);
    expect(write, job).toBeLessThan(names.indexOf(build));
  }
});

it('fails the version check unless the tag matches package.json, Cargo.toml and tauri.conf.json', () => {
  const script = step(jobs.verify, 'Check tag matches app version').run!;
  const check = (ref: string, type = 'tag') => spawnSync('bash', ['-e', '-c', script], {
    encoding: 'utf8', env: { ...process.env, GITHUB_REF_NAME: ref, GITHUB_REF_TYPE: type },
  });
  const ok = check(`v${pkg.version}`);
  expect(ok.status, ok.stderr).toBe(0);
  const wrong = check('v99.0.0');
  expect(wrong.status).not.toBe(0);
  for (const file of ['package.json', 'src-tauri/Cargo.toml', 'src-tauri/tauri.conf.json']) {
    expect(wrong.stderr).toContain(`${file} has version ${pkg.version}, tag wants 99.0.0`);
  }
  expect(check(`v${pkg.version}`, 'branch').status).not.toBe(0);
});

it('signs and notarizes the macOS app, dmg and daemon, and checks Gatekeeper accepts them', () => {
  const mac = jobs['build-macos'];
  const names = mac.steps.map(s => s.name);
  const at = (name: string) => {
    const i = names.indexOf(name);
    expect(i, name).toBeGreaterThan(-1);
    return i;
  };
  expect(mac.env).toMatchObject({
    APPLE_SIGNING_IDENTITY: '${{ vars.APPLE_SIGNING_IDENTITY }}',
    APPLE_API_KEY: '${{ secrets.APPLE_API_KEY_ID }}',
    APPLE_API_ISSUER: '${{ secrets.APPLE_API_ISSUER }}',
  });
  const importCert = step(mac, 'Import the Developer ID certificate') as Step & { env?: Record<string, string> };
  expect(importCert.env).toMatchObject({ CERT: '${{ secrets.APPLE_CERTIFICATE }}', CERT_PASSWORD: '${{ secrets.APPLE_CERTIFICATE_PASSWORD }}' });
  expect(importCert.run).toContain('exit 1');

  expect(at('Import the Developer ID certificate')).toBeLessThan(at('Sign the bundled runtime'));
  expect(at('Stage macOS bundled Python, pmlib & hc runtime')).toBeLessThan(at('Sign the bundled runtime'));
  expect(at('Sign the bundled runtime')).toBeLessThan(at('Build macOS app & dmg bundles'));
  expect(step(mac, 'Sign the bundled runtime').run).toContain("! -path '*/herdr-core/*'");
  expect(at('Build dudu-daemon')).toBeLessThan(at('Sign and notarize the dmg and dudu-daemon'));
  expect(at('Sign and notarize the dmg and dudu-daemon')).toBeLessThan(at('Collect release files'));
  expect(at('Collect release files')).toBeLessThan(at('Check Gatekeeper accepts the app'));
  expect(at('Check Gatekeeper accepts the app')).toBeLessThan(at('Upload macOS release files'));
  const cleanup = mac.steps[mac.steps.length - 1] as Step & { if?: string };
  expect(cleanup.name).toBe('Remove the signing keychain and API key');
  expect(cleanup.if).toBe('always()');
  const notarize = step(mac, 'Sign and notarize the dmg and dudu-daemon').run!;
  expect(notarize).toContain('xcrun stapler staple');
  expect(notarize).toContain('!= Accepted');
});
