import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import type { PmStatePayload } from '../../bridge/types';
import { resolveUpstreamSharedDir } from '../../../scripts/sync-shared.mjs';
import { stagePmlib } from '../../../scripts/stage-bundle-runtime.mjs';
import pin from '../../../scripts/backend-source.lock.json';
import { buildMultiQuoteOutgoingMessage, parseAnnotatedQuoteMessage } from '../../components/conversation/quoteStack';
import {
  buildAdviseConfigArgv, buildTaskTree, composeMessageWithMentions, detectSlashTrigger,
  extractMentionLinksFromText, filterTokenSlice, mergeMachineStates, normalizeQuote,
  normalizeStatePayload, parseTokenAnalytics, readDrafts, saveDraft, selectTokenScope, splitMessageAttachments,
} from '../index';

const shared = resolveUpstreamSharedDir().dir;
const sharedParent = shared && path.dirname(shared);
// DUDU_SHARED_DIR can point to a shared-only export without either producer host.
const repo = process.env.DUDU_REPO ||
  (sharedParent && fs.existsSync(path.join(sharedParent, 'mods')) ? sharedParent : null);
const scripts = repo && path.join(repo, 'mods/pm-dash/skill/scripts');
const fixture = (name: string) => fs.readFileSync(path.join(scripts!, 'pmlib/contracts/fixtures', name + '.fixture.json'), 'utf8');
const archivedTask = { id: 'alpha-0', title: 'Archived', status: 'done', pm: 'pm-alpha', archived_at: '2026-11-27' };
const state = normalizeStatePayload(scripts ? JSON.parse(fixture('state')) : {
  source_sha: '0'.repeat(64), build_id: 'sha256:' + '0'.repeat(64), capabilities: ['advisor', 'task_archive'],
  pms: [{ name: 'pm-alpha', archived_tasks: [archivedTask] }], tasks: [archivedTask], events: [],
}) as PmStatePayload;

it('preserves producer identity and places alpha-0 only in Archived, locally and remotely', () => {
  expect(state.source_sha).toMatch(/^[0-9a-f]{64}$/);
  expect(state.build_id).toBe('sha256:' + state.source_sha);
  expect(state.capabilities).toEqual(expect.arrayContaining(['advisor', 'task_archive']));
  const merged = mergeMachineStates(state, { peer: state });
  for (const pm of merged.pms.filter(pm => pm.sourceName === 'pm-alpha')) {
    const id = pm.machine ? 'peer/alpha-0' : 'alpha-0';
    const tree = buildTaskTree(merged.tasks, [], pm, { retiredParts: merged.retired_parts });
    expect(tree.finished.map(row => row.id)).not.toContain(id);
    expect(tree.archived.filter(row => row.id === id)).toMatchObject([{ group: 'archived' }]);
  }
  expect(merged.pms.filter(pm => pm.sourceName === 'pm-alpha')).toHaveLength(2);
});

it('retains nonzero advisor tokens through the App analytics reader and bucket segments', () => {
  const raw = scripts ? fixture('tokens') : JSON.stringify({ version: 1, projects: { __all__: { ranges: { today: {
    by_model: [{ is_advisor: true, total_tokens: 7 }],
    buckets: [{ by_agent_tokens: { claude: 10 }, advisor_tokens: 7 }],
  } } } } });
  const today = selectTokenScope(parseTokenAnalytics(raw))?.ranges?.today;
  const advisor = today?.by_model?.filter(r => r.is_advisor).reduce((n, r) => n + r.total_tokens, 0);
  expect(advisor).toBeGreaterThan(0);
  const plotted = filterTokenSlice(today).buckets.flatMap(b => b.segments).filter(s => s.key === 'fable');
  expect(plotted.reduce((n, segment) => n + segment.value, 0)).toBe(advisor);
});

it('round-trips session chips, annotated messages and advisor options through both hosts', () => {
  const herdr = repo && createRequire(import.meta.url)(path.join(repo, 'mods/pm-project/model.js'));
  for (const maxCalls of [10, 15, 20]) {
    const opts = { scope: 'global' as const, profile: 'deep', maxCalls };
    const argv = buildAdviseConfigArgv(opts);
    expect(argv).toEqual(['advise', 'config', '--profile', 'deep', '--max-calls', String(maxCalls), '--json']);
    if (herdr) expect(herdr.buildAdviseConfigArgv(opts)).toEqual(argv);
  }
  const trigger = detectSlashTrigger(' /adv');
  expect(trigger).toEqual({ start: 1, end: 5, query: 'adv' });
  if (herdr) expect(herdr.detectSlashCommandQuery(' /adv')).toEqual(trigger);

  const link = '[@S](session:t1)';
  const { mentions, text } = extractMentionLinksFromText(link);
  expect(mentions).toMatchObject([{ kind: 'session', target: 't1', label: 'S' }]);
  expect(composeMessageWithMentions(text, mentions)).toBe(link);
  if (herdr) expect(herdr.parseMentionSpans(link)).toMatchObject([{ raw: link, label: 'S' }]);

  const quote = normalizeQuote({ targetKey: 'event(1)', fullText: 'line', author: 'PM' })!;
  const reply = 'remark\n---\nsecond line';
  const overall = 'overall\n\n---\n\nend';
  const wire = buildMultiQuoteOutgoingMessage(overall, [{ quote, reply }], [], { to: 'PM' });
  const app = parseAnnotatedQuoteMessage(wire);
  expect(app).toMatchObject({ isAnnotated: true, answerPrefix: '【PM】', overallText: overall, segments: [{ reply }] });
  if (herdr) {
    expect(herdr.splitQuotedMessage(wire)).toMatchObject({ text: '【PM】' + overall, quotes: [{ reply, targetKey: quote.targetKey }] });
    const incoming = herdr.formatQuotedMessage([{ ...quote, reply }], overall, { to: 'PM' });
    expect(parseAnnotatedQuoteMessage(incoming)).toEqual(app);
    const pm = state.pms.find(p => p.name === 'pm-alpha')!;
    const tree = herdr.taskTree(pm, state.tasks, state.events);
    expect(tree.archived.map((row: {task: string}) => row.task)).toContain('alpha-0');
    expect(tree.finished.map((row: {task: string}) => row.task)).not.toContain('alpha-0');
  }
});

it('keeps every distinct session link from paste through draft normalization and send', () => {
  const links = Array.from({ length: 17 }, (_, i) => `[@S${i}](session:t${i})`);
  const { text, mentions } = extractMentionLinksFromText(links.join(' '));
  expect(text).toBe('');
  expect(mentions.map(chip => chip.wireText)).toEqual(links);
  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
  };
  saveDraft('paste', { text, mentions }, storage);
  const restored = readDrafts(storage).paste;
  expect(composeMessageWithMentions(restored.text, restored.mentions)).toBe(links.join(' '));
});

it('preserves absolute paths inside counted quote remarks with and without trailing attachments', () => {
  const quote = normalizeQuote({ targetKey: 'event', fullText: 'Review' })!;
  for (const reply of ['/tmp/review.txt', 'notes\n\n/tmp/a.txt\n/tmp/b.txt']) {
    for (const files of [[], ['/tmp/attached.png', '/tmp/second.png']]) {
      const wire = buildMultiQuoteOutgoingMessage('', [{ quote, reply }], files);
      expect(splitMessageAttachments(wire).files).toEqual(files);
      expect(parseAnnotatedQuoteMessage(wire)).toMatchObject({
        isAnnotated: true, segments: [{ reply }], overallText: '',
      });
    }
  }
});

it('fails staging with missing sources and detects drift in copied backend bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-bundle-gate-'));
  try {
    expect(() => stagePmlib(path.join(dir, 'absent'), dir)).toThrow(/missing/);
    expect(() => stagePmlib(dir, path.join(dir, 'out'))).toThrow(/missing/);
    // Drift is checked against the pinned archive, not a sibling checkout on another commit.
    const vendored = path.join(dir, 'vendored');
    fs.mkdirSync(vendored);
    execFileSync('tar', ['-xzf', path.resolve('scripts/vendor/pmlib-src.tar.gz'), '-C', vendored]);
    const copy = path.join(dir, 'copy');
    stagePmlib(path.join(vendored, 'src'), copy);
    expect(JSON.parse(fs.readFileSync(path.join(copy, 'build-identity.json'), 'utf8'))).toMatchObject({
      variant: 'standalone', source_sha: pin.source_sha, dudu_commit: pin.dudu_commit,
      commit: pin.standalone.commit, payload_sha256: pin.standalone.payload_sha256,
    });
    stagePmlib(copy, path.join(dir, 'restaged'));
    const launcher = path.join(copy, 'pmlib/rpc.py');
    const original = fs.readFileSync(launcher);
    fs.appendFileSync(launcher, '\n# modified entrypoint\n');
    expect(() => stagePmlib(copy, path.join(dir, 'drift'))).toThrow(/SHA mismatch/);
    fs.writeFileSync(launcher, original);
    fs.appendFileSync(path.join(copy, 'pmlib/views/state.py'), '\n# drift\n');
    expect(() => stagePmlib(copy, path.join(dir, 'drift'))).toThrow(/SHA mismatch/);
    expect(fs.existsSync(path.join(dir, 'drift'))).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
