#!/usr/bin/env node
/**
 * Privacy gate for dudu-app: keeps personal data out of commits.
 *
 * Usage:
 *   node scripts/check-privacy.mjs            # scan every tracked file (release / sync gate)
 *   node scripts/check-privacy.mjs --staged   # scan only lines added in the index (pre-commit hook)
 *
 * Two kinds of rules:
 *  - Generic rules, committed here: personal home paths, real Tailscale tailnet domains,
 *    personal mailboxes, key/token material, Apple team IDs and device UDIDs, `local.<user>.dudu`
 *    bundle ids and tracked `evidence/` files.
 *  - Identity rules, read from this machine at run time and never written to the repo: the login
 *    name and home directory, host and computer names, the git email, the tailnet's IPs and device
 *    names (`tailscale status --json`), and the machine's LAN addresses.
 *
 * Extra patterns (one regex per line, `#` comments) come from `DUDU_PRIVACY_BLOCKLIST` or from
 * `.privacy-blocklist.local` in the main checkout (gitignored), so project names you never want
 * published stay local too.
 *
 * A line containing `privacy-allow` is skipped. Bypass the hook once with `git commit --no-verify`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SAFE_USERS = new Set([
  'admin', 'alice', 'bob', 'default', 'demo', 'dev', 'example', 'foo', 'legacy', 'linuxbrew',
  'me', 'name', 'public', 'remote-a', 'remote-b', 'root', 'runner', 'shared', 'synth', 'test',
  'tester', 'u', 'ubuntu', 'user', 'user-a', 'user-b', 'username', 'vscode', 'you',
]);

// Words that show up in device names but are ordinary words in code and docs.
export const GENERIC_NAME_WORDS = new Set([
  'air', 'android', 'authkey', 'desktop', 'device', 'galaxy', 'gen', 'home', 'imac', 'important',
  'ipad', 'iphone', 'kvm', 'laptop', 'linux', 'local', 'localhost', 'mac', 'macbook', 'max', 'mini',
  'node', 'noble', 'office', 'phone', 'pixel', 'plus', 'pro', 'router', 'server', 'studio', 'test',
  'ubuntu', 'ultra', 'wifi', 'win', 'windows', 'work', 'workstation',
]);

const COMMON_TEST_SUBNETS = new Set(['192.168.0', '192.168.1', '10.0.0', '172.16.0']);

const PERSONAL_MAIL_DOMAINS =
  /\b[A-Za-z0-9._%+-]+@(?:gmail\.com|googlemail\.com|qq\.com|foxmail\.com|163\.com|126\.com|yeah\.net|sina\.com|outlook\.com|hotmail\.com|live\.com|icloud\.com|me\.com|yahoo\.com|proton\.me|protonmail\.com|privaterelay\.appleid\.com)\b/gi;

const FAKE_SECRET_HINT = /(?:0123456789|123456|abcdef|xxxx|example|fake|dummy|test|secret|redacted)/i;

export const GENERIC_RULES = [
  {
    id: 'personal-home-path',
    hint: 'use a neutral path such as /Users/user or /home/dev',
    find(line) {
      const hits = [];
      const re = /(?:\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2})([A-Za-z0-9_.-]+)/g;
      for (const m of line.matchAll(re)) {
        const user = m[1].toLowerCase();
        if (user.startsWith('.') || user.startsWith('$') || SAFE_USERS.has(user)) continue;
        hits.push(m[0]);
      }
      return hits;
    },
  },
  {
    id: 'tailnet-domain',
    hint: 'a real tailnet domain; use host.example.ts.net or tailnet.ts.net',
    find: (line) => [...line.matchAll(/\btail[0-9a-f]{6}\.ts\.net\b/gi)].map((m) => m[0]),
  },
  {
    id: 'personal-email',
    hint: 'use user@example.com',
    find: (line) => [...line.matchAll(PERSONAL_MAIL_DOMAINS)].map((m) => m[0]),
  },
  {
    id: 'secret',
    hint: 'key or token material; use an obviously fake value',
    find(line) {
      const hits = [];
      for (const re of [
        /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g,
        /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g,
        /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
        /\bAIza[0-9A-Za-z_-]{30,}\b/g,
        /\bAKIA[0-9A-Z]{16}\b/g,
        /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
      ]) {
        for (const m of line.matchAll(re)) if (!FAKE_SECRET_HINT.test(m[0])) hits.push(m[0]);
      }
      return hits;
    },
  },
  {
    id: 'apple-signing-id',
    hint: 'leave DEVELOPMENT_TEAM empty and keep device UDIDs out of the repo',
    find(line) {
      const hits = [];
      for (const re of [
        /\bDEVELOPMENT_TEAM\s*[:=]\s*"?[A-Z0-9]{10}\b/g,
        /\bDevelopmentTeam\s*[:=]\s*"?[A-Z0-9]{10}\b/g,
        /\b0000[0-9]{4}-[0-9A-F]{16}\b/g,
      ]) {
        for (const m of line.matchAll(re)) hits.push(m[0]);
      }
      return hits;
    },
  },
  {
    id: 'personal-bundle-id',
    hint: 'a `local.<user>.dudu` bundle id',
    find: (line) => [...line.matchAll(/\blocal\.[a-z0-9_-]+\.dudu\b/gi)].map((m) => m[0]),
  },
];

const SKIP_CONTENT = new Set(['package-lock.json', 'src-tauri/Cargo.lock', 'scripts/vendor/pmlib-src.tar.gz']);

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, ...opts });
  } catch {
    return '';
  }
}

function nameTokens(raw) {
  return String(raw || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 5 && !/^\d+$/.test(t) && !GENERIC_NAME_WORDS.has(t));
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Reads this machine's identity. Every value stays in memory; nothing is written anywhere. */
export function collectIdentity({ cwd = process.cwd() } = {}) {
  const words = new Set();
  const literals = new Set();
  const prefixes = new Set();
  const allow = new Set();

  const publicName = run('git', ['config', 'user.name'], { cwd }).trim().toLowerCase();
  if (publicName) allow.add(publicName); // the handle the project is published under

  const user = os.userInfo().username;
  // Shared account names (CI's "runner", "ubuntu", ...) are ordinary words, not identity.
  if (user && !SAFE_USERS.has(user.toLowerCase())) {
    for (const t of nameTokens(user)) words.add(t);
    if (user.length >= 3) words.add(user.toLowerCase());
  }
  const home = os.homedir();
  if (home && home.split(/[\\/]/).filter(Boolean).length >= 2) literals.add(home);

  const hostNames = [os.hostname()];
  if (process.platform === 'darwin') {
    hostNames.push(run('scutil', ['--get', 'ComputerName']), run('scutil', ['--get', 'LocalHostName']));
  }
  for (const h of hostNames) for (const t of nameTokens(h)) words.add(t);

  const email = run('git', ['config', 'user.email'], { cwd }).trim();
  if (email.includes('@') && !/noreply/i.test(email)) {
    literals.add(email);
    for (const t of nameTokens(email.split('@')[0])) words.add(t);
  }

  const tsJson = run('tailscale', ['status', '--json']);
  if (tsJson) {
    try {
      const status = JSON.parse(tsJson);
      const nodes = [status.Self, ...Object.values(status.Peer || {})].filter(Boolean);
      for (const n of nodes) {
        for (const ip of n.TailscaleIPs || []) literals.add(ip);
        for (const t of nameTokens(n.HostName)) words.add(t);
        for (const t of nameTokens(String(n.DNSName || '').split('.')[0])) words.add(t);
      }
      const suffix = String(status.MagicDNSSuffix || '').split('.')[0];
      if (suffix.length >= 5) words.add(suffix.toLowerCase());
    } catch {
      /* tailscale output unreadable: skip */
    }
  }

  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.internal || a.family !== 'IPv4') continue;
      if (!/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(a.address)) continue;
      literals.add(a.address);
      const subnet = a.address.split('.').slice(0, 3).join('.');
      if (!COMMON_TEST_SUBNETS.has(subnet)) prefixes.add(`${subnet}.`);
    }
  }

  for (const a of allow) words.delete(a);
  return { words: [...words], literals: [...literals], prefixes: [...prefixes] };
}

export function loadExtraPatterns({ cwd = process.cwd() } = {}) {
  const candidates = [];
  if (process.env.DUDU_PRIVACY_BLOCKLIST) candidates.push(process.env.DUDU_PRIVACY_BLOCKLIST);
  const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd }).trim();
  if (common) candidates.push(path.join(path.dirname(common), '.privacy-blocklist.local'));
  const top = run('git', ['rev-parse', '--show-toplevel'], { cwd }).trim();
  if (top) candidates.push(path.join(top, '.privacy-blocklist.local'));
  const patterns = [];
  for (const file of new Set(candidates)) {
    if (!fs.existsSync(file)) continue;
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (line && !line.startsWith('#')) patterns.push(line);
    }
  }
  return patterns;
}

/**
 * Builds the rule list for one run from the generic rules plus identity and extra patterns.
 * @param {{ words: string[], literals: string[], prefixes: string[] }} [identity]
 * @param {string[]} [extraPatterns]
 */
export function buildRules(identity = { words: [], literals: [], prefixes: [] }, extraPatterns = []) {
  const rules = [...GENERIC_RULES];
  const tokens = [
    ...identity.words.map((w) => `(?<![A-Za-z0-9])${escapeRe(w)}(?![A-Za-z0-9])`),
    ...identity.literals.map((l) => `(?<![A-Za-z0-9.:])${escapeRe(l)}(?![0-9])`),
    ...identity.prefixes.map((p) => `(?<![0-9.])${escapeRe(p)}\\d{1,3}\\b`),
  ];
  if (tokens.length) {
    const re = new RegExp(tokens.join('|'), 'gi');
    rules.push({
      id: 'this-machine',
      hint: "this machine's user, host, tailnet, LAN or email; use made-up values",
      find: (line) => [...line.matchAll(re)].map((m) => m[0]),
    });
  }
  if (extraPatterns.length) {
    const res = extraPatterns.map((p) => new RegExp(p, 'gi'));
    rules.push({
      id: 'local-blocklist',
      hint: 'matches .privacy-blocklist.local',
      find: (line) => res.flatMap((re) => [...line.matchAll(re)].map((m) => m[0])),
    });
  }
  return rules;
}

export function scanPath(file, rules) {
  const out = [];
  if (file === 'evidence' || file.startsWith('evidence/')) {
    out.push({ file, line: 0, rule: 'evidence', match: file, hint: 'evidence/ stays local' });
  }
  for (const rule of rules) {
    if (rule.id === 'personal-home-path' || rule.id === 'personal-email') continue;
    for (const match of rule.find(file.replace(/\//g, '.'))) {
      out.push({ file, line: 0, rule: rule.id, match, hint: rule.hint });
    }
  }
  return out;
}

export function scanLines(file, lines, rules) {
  const out = [];
  for (const { n, text } of lines) {
    if (text.includes('privacy-allow')) continue;
    for (const rule of rules) {
      for (const match of rule.find(text)) out.push({ file, line: n, rule: rule.id, match, hint: rule.hint });
    }
  }
  return out;
}

function isBinary(buf) {
  const limit = Math.min(buf.length, 8000);
  for (let i = 0; i < limit; i++) if (buf[i] === 0) return true;
  return false;
}

/** Lines added in the index, keyed by file, with their new line numbers. */
export function parseAddedLines(diff) {
  const files = new Map();
  let file = null;
  let n = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line === '+++ /dev/null' ? null : line.slice(6);
      if (file && !files.has(file)) files.set(file, []);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      n = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (line.startsWith('+')) {
      files.get(file).push({ n, text: line.slice(1) });
      n += 1;
    } else if (!line.startsWith('-') && !line.startsWith('\\')) {
      n += 1;
    }
  }
  return files;
}

function main() {
  const staged = process.argv.includes('--staged');
  const rules = buildRules(collectIdentity(), loadExtraPatterns());
  const found = [];
  let count = 0;

  if (staged) {
    const names = run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], { maxBuffer: 64 << 20 })
      .split('\n')
      .filter(Boolean);
    count = names.length;
    for (const f of names) found.push(...scanPath(f, rules));
    const diff = run('git', ['diff', '--cached', '-U0', '--no-color', '--no-ext-diff', '--diff-filter=ACMR'], {
      maxBuffer: 256 << 20,
    });
    for (const [f, lines] of parseAddedLines(diff)) {
      if (!SKIP_CONTENT.has(f)) found.push(...scanLines(f, lines, rules));
    }
  } else {
    const names = run('git', ['ls-files'], { maxBuffer: 64 << 20 }).split('\n').filter(Boolean);
    count = names.length;
    for (const f of names) {
      found.push(...scanPath(f, rules));
      if (SKIP_CONTENT.has(f) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) continue;
      const buf = fs.readFileSync(f);
      if (isBinary(buf)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/).map((text, i) => ({ n: i + 1, text }));
      found.push(...scanLines(f, lines, rules));
    }
  }

  if (found.length) {
    console.error(`check-privacy: ${found.length} problem(s) in ${staged ? 'staged changes' : 'tracked files'}:`);
    for (const v of found.slice(0, 200)) {
      const at = v.line ? `${v.file}:${v.line}` : v.file;
      console.error(`  ${at}  [${v.rule}] ${JSON.stringify(v.match)}  (${v.hint})`);
    }
    if (found.length > 200) console.error(`  ... and ${found.length - 200} more`);
    console.error('Replace these with made-up values. A line with `privacy-allow` is skipped;');
    console.error('`git commit --no-verify` skips the check once.');
    process.exit(1);
  }
  console.log(`check-privacy: OK (${count} ${staged ? 'staged' : 'tracked'} file(s))`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
