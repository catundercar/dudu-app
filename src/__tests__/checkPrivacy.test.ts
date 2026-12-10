// @vitest-environment node
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { buildRules, collectIdentity, parseAddedLines, scanLines, scanPath } from '../../scripts/check-privacy.mjs';

type Hit = { rule: string; match: string; line: number };

// Built from pieces so this file never contains the strings it tests for.
const j = (...parts: string[]) => parts.join('');

const identity = {
  words: ['zorblax'],
  literals: [j('100.', '99.1.2'), j('/Users/', 'zorblax')],
  prefixes: [j('192.168.', '77.')],
};

function rulesHit(text: string, extra: string[] = []): Hit[] {
  return scanLines('f.ts', [{ n: 1, text }], buildRules(identity, extra));
}

describe('check-privacy rules', () => {
  it('flags personal home paths but keeps neutral ones', () => {
    expect(rulesHit(j('/Users/', 'janedoe', '/repo')).map((h) => h.rule)).toContain('personal-home-path');
    expect(rulesHit('/Users/user/repo and /home/dev/x and /Users/$USER')).toEqual([]);
  });

  it("flags this machine's names, IPs and LAN subnet as whole words", () => {
    expect(rulesHit('host ZORBLAX here').map((h) => h.rule)).toEqual(['this-machine']);
    expect(rulesHit('notzorblaxed')).toEqual([]);
    expect(rulesHit(j('ip 100.', '99.1.2:7341')).map((h) => h.rule)).toEqual(['this-machine']);
    expect(rulesHit(j('ip 100.', '99.1.20'))).toEqual([]);
    expect(rulesHit(j('lan 192.168.', '77.40')).map((h) => h.rule)).toEqual(['this-machine']);
    expect(rulesHit('lan 192.168.1.40 and 100.64.20.83')).toEqual([]);
  });

  it("does not treat a shared account name such as CI's runner as identity", () => {
    const spy = vi.spyOn(os, 'userInfo').mockReturnValue({ username: 'runner' } as ReturnType<typeof os.userInfo>);
    try {
      expect(collectIdentity().words).not.toContain('runner');
    } finally {
      spy.mockRestore();
    }
  });

  it('flags real tailnet domains, personal mail and live-looking keys', () => {
    expect(rulesHit(j('a.tail', '1a2b3c', '.ts.net')).map((h) => h.rule)).toEqual(['tailnet-domain']);
    expect(rulesHit('mac.tailnet.ts.net')).toEqual([]);
    expect(rulesHit(j('x', '@', 'gmail.com')).map((h) => h.rule)).toEqual(['personal-email']);
    expect(rulesHit('user@example.com')).toEqual([]);
    expect(rulesHit(j('sk-', 'ant-', 'Q7wErTy9UiOpAsDfGhJkLzXcV')).map((h) => h.rule)).toEqual(['secret']);
    expect(rulesHit(j('sk-', 'ant-', '1234567890abcdef1234'))).toEqual([]);
  });

  it('flags signing team ids and personal bundle ids', () => {
    expect(rulesHit(j('DEVELOPMENT_TEAM = ', 'AB12CD34EF', ';')).map((h) => h.rule)).toEqual(['apple-signing-id']);
    expect(rulesHit('DEVELOPMENT_TEAM = "";')).toEqual([]);
    expect(rulesHit(j('local.', 'janedoe', '.dudu')).map((h) => h.rule)).toEqual(['personal-bundle-id']);
  });

  it('applies local blocklist patterns and honours privacy-allow', () => {
    expect(rulesHit('codename Quokka', ['quokka']).map((h) => h.rule)).toEqual(['local-blocklist']);
    expect(rulesHit('host zorblax // privacy-allow')).toEqual([]);
  });

  it('flags evidence files and personal names in paths', () => {
    const rules = buildRules(identity, []);
    expect(scanPath('evidence/x/shot.png', rules).map((h: Hit) => h.rule)).toEqual(['evidence']);
    expect(scanPath('app/java/local/zorblax/dudu/Main.kt', rules).map((h: Hit) => h.rule).sort()).toEqual([
      'personal-bundle-id',
      'this-machine',
    ]);
    expect(scanPath('src/App.tsx', rules)).toEqual([]);
  });
});

describe('parseAddedLines', () => {
  it('returns only added lines with their new line numbers', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -3,0 +4,2 @@',
      '+first',
      '+second',
      '@@ -10 +12 @@',
      '-old',
      '+new',
      'diff --git a/gone.ts b/gone.ts',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
    ].join('\n');
    const files = parseAddedLines(diff);
    expect([...files.keys()]).toEqual(['a.ts']);
    expect(files.get('a.ts')).toEqual([
      { n: 4, text: 'first' },
      { n: 5, text: 'second' },
      { n: 12, text: 'new' },
    ]);
  });
});
