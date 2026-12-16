#!/usr/bin/env node
/**
 * Hands an uploaded build to the public TestFlight group and submits it for beta review.
 *
 * Usage (from CI, after altool has uploaded the IPA):
 *   node scripts/testflight-public.mjs [--dry-run]
 *
 * Environment:
 *   APPLE_API_KEY        App Store Connect API key ID
 *   APPLE_API_ISSUER     issuer ID
 *   APPLE_API_KEY_PATH   path to AuthKey_<id>.p8
 *   BUNDLE_ID            e.g. io.github.catundercar.dudu
 *   BUILD_NUMBER         CFBundleVersion of the uploaded build (dry run: optional, uses the newest)
 *   APP_VERSION          CFBundleShortVersionString, e.g. 0.1.1
 *   PUBLIC_GROUP         external group name (default "Public")
 *   WHATS_NEW            "What to Test" text shown to testers
 *   PROCESSING_TIMEOUT   seconds to wait for Apple to finish processing (default 3600)
 *
 * Steps: wait until the build is VALID, add it to the group, set What to Test (en-US) and
 * submit it for beta app review. Each step is idempotent, so a rerun picks up where it stopped.
 * --dry-run only reads: it finds the app, the build and the group and prints what it would do.
 */
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const API = 'https://api.appstoreconnect.apple.com/v1';
const dryRun = process.argv.includes('--dry-run');
const env = (name, fallback) => {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing ${name}`);
  return v;
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function makeToken({ keyId, issuer, keyPem, now = Math.floor(Date.now() / 1000) }) {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iss: issuer, iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }));
  const input = `${header}.${payload}`;
  const sig = sign('sha256', Buffer.from(input), { key: createPrivateKey(keyPem), dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(sig)}`;
}

function client() {
  const keyId = env('APPLE_API_KEY');
  const issuer = env('APPLE_API_ISSUER');
  const keyPem = readFileSync(env('APPLE_API_KEY_PATH'), 'utf8');
  let token = null;
  let tokenAt = 0;
  return async function call(method, path, body) {
    if (!token || Date.now() - tokenAt > 10 * 60 * 1000) {
      token = makeToken({ keyId, issuer, keyPem });
      tokenAt = Date.now();
    }
    const res = await fetch(path.startsWith('http') ? path : API + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const detail = json?.errors?.map((e) => `${e.code}: ${e.detail}`).join('; ') || text;
      const err = new Error(`${method} ${path} -> ${res.status} ${detail}`);
      err.status = res.status;
      err.errors = json?.errors || [];
      throw err;
    }
    return json;
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A build that has just become VALID in /builds can be unknown to other endpoints for a
// short while: adding it to a group then answers 404 for that build id. Wait and try again.
export async function retryNotFound(fn, { attempts = 10, waitMs = 60_000, wait = sleep, onWait = () => {} } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (err.status !== 404 || attempt >= attempts) throw err;
      onWait(err);
      await wait(waitMs);
    }
  }
}

async function main() {
  const call = client();
  const bundleId = env('BUNDLE_ID');
  const groupName = process.env.PUBLIC_GROUP || 'Public';
  const version = env('APP_VERSION');
  const buildNumber = dryRun ? process.env.BUILD_NUMBER || '' : env('BUILD_NUMBER');
  const timeout = Number(process.env.PROCESSING_TIMEOUT || 3600) * 1000;

  const apps = await call('GET', `/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=1`);
  const app = apps.data[0];
  if (!app) throw new Error(`No App Store Connect app for ${bundleId}`);
  console.log(`app: ${app.attributes.name} (${app.id})`);

  const groups = await call('GET', `/betaGroups?filter[app]=${app.id}&filter[name]=${encodeURIComponent(groupName)}&limit=5`);
  const group = groups.data.find((g) => g.attributes.name === groupName && !g.attributes.isInternalGroup);
  if (!group) throw new Error(`No external TestFlight group named "${groupName}"`);
  console.log(`group: ${groupName} (${group.id}), public link: ${group.attributes.publicLink || 'off'}`);

  // Find the build; a fresh upload takes a few minutes to appear and longer to process.
  const query = `/builds?filter[app]=${app.id}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}`
    + (buildNumber ? `&filter[version]=${encodeURIComponent(buildNumber)}` : '')
    + '&sort=-uploadedDate&limit=1';
  const started = Date.now();
  let build;
  for (;;) {
    build = (await call('GET', query)).data[0];
    const state = build?.attributes.processingState;
    if (state === 'VALID') break;
    if (state === 'FAILED' || state === 'INVALID') throw new Error(`Build ${build.attributes.version} is ${state}`);
    if (dryRun && build) break;
    if (Date.now() - started > timeout) throw new Error(`Build ${buildNumber} not processed after ${timeout / 1000}s (state ${state || 'not found'})`);
    console.log(`waiting for build ${version} (${buildNumber || 'newest'}): ${state || 'not visible yet'}`);
    await sleep(60_000);
  }
  if (!build) throw new Error(`No build ${version} found`);
  console.log(`build: ${version} (${build.attributes.version}), ${build.attributes.processingState} (${build.id})`);

  const whatsNew = process.env.WHATS_NEW || '';
  if (dryRun) {
    console.log(`dry run: would add the build to "${groupName}", set What to Test (${whatsNew.length} chars) and submit it for beta review`);
    return;
  }

  await retryNotFound(
    // From the build's side. The group's side, POST /betaGroups/{id}/relationships/builds, answered
    // 404 for builds 41 and 51 of 0.1.2 although both were ready; this call added build 51 at once.
    () => call('POST', `/builds/${build.id}/relationships/betaGroups`, { data: [{ type: 'betaGroups', id: group.id }] }),
    { onWait: (err) => console.log(`build not found when adding it to the group, trying again in a minute: ${err.message}`) },
  );
  console.log(`added to ${groupName}`);

  if (whatsNew) {
    const locs = await call('GET', `/builds/${build.id}/betaBuildLocalizations?limit=50`);
    const en = locs.data.find((l) => l.attributes.locale === 'en-US');
    if (en) {
      await call('PATCH', `/betaBuildLocalizations/${en.id}`, { data: { type: 'betaBuildLocalizations', id: en.id, attributes: { whatsNew } } });
    } else {
      await call('POST', '/betaBuildLocalizations', {
        data: { type: 'betaBuildLocalizations', attributes: { locale: 'en-US', whatsNew }, relationships: { build: { data: { type: 'builds', id: build.id } } } },
      });
    }
    console.log('set What to Test');
  }

  try {
    const sub = await call('POST', '/betaAppReviewSubmissions', { data: { type: 'betaAppReviewSubmissions', relationships: { build: { data: { type: 'builds', id: build.id } } } } });
    console.log(`beta review: ${sub.data.attributes.betaReviewState}`);
  } catch (err) {
    // 409 when this build was already submitted, or a build of this version was already approved.
    if (err.status !== 409) throw err;
    console.log(`beta review not submitted again: ${err.message}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
