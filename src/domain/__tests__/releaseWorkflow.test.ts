import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import pkg from '../../../package.json';

type Step = { name?: string; run?: string; uses?: string; with?: Record<string, string> };
type Job = { needs?: string | string[]; permissions?: Record<string, string>; steps: Step[] };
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

it('runs only for v* tags, after version, test and privacy checks', () => {
  expect(Object.keys(workflow.on)).toEqual(['push']);
  expect(workflow.on.push.tags).toEqual(['v*']);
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
