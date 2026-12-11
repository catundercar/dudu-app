import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { makeToken } from '../../../scripts/testflight-public.mjs';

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

  it('runs after the upload and before the key is removed', () => {
    const wf = parse(readFileSync('.github/workflows/testflight.yml', 'utf8'));
    const names: string[] = wf.jobs.testflight.steps.map((s: { name: string }) => s.name);
    const publish = names.indexOf('Hand the build to the public TestFlight group');
    expect(publish).toBeGreaterThan(names.indexOf('Upload to TestFlight'));
    expect(publish).toBeLessThan(names.indexOf('Remove the App Store Connect key'));
  });
});
