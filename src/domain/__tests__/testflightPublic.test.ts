import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { makeToken, retryNotFound } from '../../../scripts/testflight-public.mjs';

describe('testflight-public', () => {
  it('signs an ES256 App Store Connect token that the public key verifies', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const token: string = makeToken({ keyId: 'KEY123', issuer: 'issuer-id', keyPem, now: 1000 });
    const [h, p, s] = token.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY123', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iss: 'issuer-id', iat: 1000, exp: 1900, aud: 'appstoreconnect-v1' });
    const sig = Buffer.from(s, 'base64url');
    expect(sig.length).toBe(64);
    expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig)).toBe(true);
  });

  it('tries again when a fresh build is not found, and stops on any other error', async () => {
    const notFound = Object.assign(new Error('404'), { status: 404 });
    const waits: number[] = [];
    const wait = async (ms: number) => { waits.push(ms); };
    let calls = 0;
    const result = await retryNotFound(async () => {
      calls += 1;
      if (calls < 3) throw notFound;
      return 'added';
    }, { wait, waitMs: 5 });
    expect(result).toBe('added');
    expect(calls).toBe(3);
    expect(waits).toEqual([5, 5]);

    calls = 0;
    await expect(retryNotFound(async () => { calls += 1; throw notFound; }, { attempts: 2, wait })).rejects.toBe(notFound);
    expect(calls).toBe(2);

    const conflict = Object.assign(new Error('409'), { status: 409 });
    calls = 0;
    await expect(retryNotFound(async () => { calls += 1; throw conflict; }, { wait })).rejects.toBe(conflict);
    expect(calls).toBe(1);
  });

  it('runs after the upload and before the key is removed', () => {
    const wf = parse(readFileSync('.github/workflows/testflight.yml', 'utf8'));
    const names: string[] = wf.jobs.testflight.steps.map((s: { name: string }) => s.name);
    const publish = names.indexOf('Hand the build to the public TestFlight group');
    expect(publish).toBeGreaterThan(names.indexOf('Upload to TestFlight'));
    expect(publish).toBeLessThan(names.indexOf('Remove the App Store Connect key'));
  });
});
