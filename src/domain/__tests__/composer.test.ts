import { beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../../bridge/types';
import {
  applyMentionReplacement,
  buildMentionCandidates,
  buildOutgoingMessage,
  clearDraft,
  composeMessageWithMentions,
  detectMentionTrigger,
  DRAFT_LIMIT,
  draftKey,
  extractMentionLinksFromText,
  formatBytes,
  formatQuotedMessage,
  locateQuoteRange,
  mentionFromCandidate,
  mentionFromTask,
  readDrafts,
  saveDraft,
  splitMarkdownParagraphs,
  splitOutgoingMessage,
  splitQuotedMessage,
  stripMentionTrigger,
  withMention,
  withoutMention,
  withoutQuote,
  withQuote,
} from '../index';

describe('composer drafts, quotes, mentions & attachments', () => {
  beforeEach(() => {
    if (typeof localStorage !== 'undefined' && typeof localStorage?.clear === 'function') {
      localStorage.clear();
    }
  });

  it('keeps Windows path descriptions in the body while accepting drive and UNC attachments', () => {
    const body = String.raw`C:\project\log: 请看第 3 行`;
    const files = [String.raw`C:\资料\第 3 张.png`, String.raw`\\server\共享 文件\截图.png`];
    for (const prose of [body, String.raw`C:\project\log：请看第三行`, String.raw`C:\project\log.txt 请看第 3 行`]) {
      expect(splitOutgoingMessage(prose)).toMatchObject({ text: prose, files: [] });
    }
    const noExtension = String.raw`C:\资料\安装 说明`;
    expect(splitOutgoingMessage(buildOutgoingMessage('', [], [noExtension])).files).toEqual([noExtension]);
    expect(splitOutgoingMessage(buildOutgoingMessage(body, [], files))).toMatchObject({ text: body, files });
    expect(splitOutgoingMessage(buildOutgoingMessage('', [], files))).toMatchObject({ text: '', files });
  });

  it('persists per-project & per-thread drafts in localStorage and trims to DRAFT_LIMIT', () => {
    const pmKey = draftKey('pm', 'dudu');
    const thKey = draftKey('thread', 'auth-1');

    saveDraft(pmKey, {
      text: 'Check deployment logs',
      quotes: [{ id: 'q1', sourceEventKey: 'pm:1', fullText: 'Deploy ready', scope: 'message', preview: '', scopeLabel: '' }],
      attachments: ['/Users/user/Desktop/screen.png'],
      updatedAt: 1000,
    });
    saveDraft(thKey, { text: 'Run unit tests', updatedAt: 2000 });

    const loaded = readDrafts();
    expect(loaded[pmKey].text).toBe('Check deployment logs');
    expect(loaded[pmKey].quotes).toHaveLength(1);
    expect(loaded[pmKey].attachments[0]).toMatchObject({
      path: '/Users/user/Desktop/screen.png',
      name: 'screen.png',
      isImage: true,
    });
    expect(loaded[thKey].text).toBe('Run unit tests');

    // Clearing removes empty drafts cleanly
    clearDraft(pmKey);
    expect(readDrafts()[pmKey]).toBeUndefined();
    expect(readDrafts()[thKey]).toBeDefined();

    // Exceeding DRAFT_LIMIT evicts oldest drafts
    for (let i = 0; i < DRAFT_LIMIT + 5; i++) {
      saveDraft(`thread:t-${i}`, { text: `Draft ${i}`, updatedAt: 5000 + i });
    }
    const capped = readDrafts();
    expect(Object.keys(capped)).toHaveLength(DRAFT_LIMIT);
    expect(capped[thKey]).toBeUndefined();
    expect(capped[`thread:t-${DRAFT_LIMIT + 4}`]).toBeDefined();
  });

  it('round-trips multi-quote messages with paragraph/selection scopes and preserves answer prefixes', () => {
    let quotes = withQuote([], {
      id: 'q-msg',
      sourceEventKey: 'pm:2026-11-28 10:00:00:',
      author: 'PM',
      time: '10:00',
      fullText: 'We can ship dual-mode split sizing today.',
      scope: 'message',
    });
    // Duplicate quote is ignored
    quotes = withQuote(quotes, {
      sourceEventKey: 'pm:2026-11-28 10:00:00:',
      fullText: 'We can ship dual-mode split sizing today.',
      scope: 'message',
    });
    expect(quotes).toHaveLength(1);

    quotes = withQuote(quotes, {
      id: 'q-para',
      sourceEventKey: 'pm:2026-11-28 10:05:00:',
      author: 'PM',
      time: '10:05',
      fullText: 'Keep compact mode at ~340px.',
      scope: 'paragraph',
      range: { paragraph: 1, start: 28, end: 56 },
    });
    expect(quotes).toHaveLength(2);

    const wire = formatQuotedMessage('Sounds great, go ahead!', quotes, { to: 'Split sizing' });
    expect(wire).toContain('【Split sizing】');
    expect(wire).toContain('> [↩ PM · 10:00](quote:');
    expect(wire).toContain('> [↩ PM · 10:05 · ¶2](quote:');

    const split = splitQuotedMessage(wire);
    expect(split.text).toBe('【Split sizing】Sounds great, go ahead!');
    expect(split.quotes).toHaveLength(2);
    expect(split.quotes[0]).toMatchObject({
      sourceEventKey: 'pm:2026-11-28 10:00:00:',
      author: 'PM',
      time: '10:00',
      fullText: 'We can ship dual-mode split sizing today.',
      scope: 'message',
    });
    expect(split.quotes[1]).toMatchObject({
      sourceEventKey: 'pm:2026-11-28 10:05:00:',
      scope: 'paragraph',
      range: { paragraph: 1, start: 28, end: 56 },
    });

    const afterRemove = withoutQuote(quotes, 'q-msg');
    expect(afterRemove).toHaveLength(1);
    expect(afterRemove[0].id).toBe('q-para');

    // Paragraph splitting & quote range location
    const md = '# Heading\n\nFirst paragraph body.\n\n```ts\nconst x = 1;\n```';
    const blocks = splitMarkdownParagraphs(md);
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'code']);
    expect(locateQuoteRange(md, 'First paragraph body.')).toMatchObject({
      paragraph: 1,
      kind: 'paragraph',
    });
  });

  it('detects @ and # triggers accurately and builds ranked candidates + replacements', () => {
    expect(detectMentionTrigger('Check @split', 12)).toEqual({
      trigger: '@',
      start: 6,
      end: 12,
      query: 'split',
    });
    expect(detectMentionTrigger('Refer to #12', 12)).toEqual({
      trigger: '#',
      start: 9,
      end: 12,
      query: '12',
    });

    // Should NOT trigger on emails, URLs, Markdown ## headings, or inside existing links
    expect(detectMentionTrigger('Email dev@example.com', 21)).toBeNull();
    expect(detectMentionTrigger('## Section title', 16)).toBeNull();
    expect(detectMentionTrigger('See [@doc](library:docs/spec.md)', 12)).toBeNull();

    const tasks: TaskRecord[] = [
      { id: 'split-panel', pm: 'pm-dudu', number: 12, title: 'Dual-mode split panel', status: 'in_progress' },
      { id: 'old-task', pm: 'pm-dudu', number: 2, title: 'Initial setup', status: 'merged' },
    ];
    const sources = {
      tasks,
      repoFiles: ['src/domain/splitPanel.ts', 'docs/design/split.md', '.git/config'],
      libraryDocs: [
        { root: 'docs', path: 'roadmap.md', title: 'Product Roadmap' },
        { root: 'repo_docs', path: 'docs/design/split.md', title: 'Split Spec' },
      ],
      memories: [
        { root: 'memory', path: 'split-prefs.md', name: 'split-prefs', description: 'Prefer 47% split width' },
      ],
    };

    // `#12` ranks thread #12 at the very top and formats `[#12 Title](thread:...)`
    const hashTrigger = detectMentionTrigger('Link #12', 8)!;
    const hashCands = buildMentionCandidates(hashTrigger, sources);
    expect(hashCands).toHaveLength(1);
    expect(hashCands[0].id).toBe('split-panel');
    expect(hashCands[0].insertText).toBe('[#12 Dual-mode split panel](thread:split-panel)');

    const replacedHash = applyMentionReplacement('Link #12please', hashTrigger, hashCands[0]);
    expect(replacedHash.text).toBe('Link [#12 Dual-mode split panel](thread:split-panel) please');
    expect(replacedHash.cursorIndex).toBe('Link [#12 Dual-mode split panel](thread:split-panel) '.length);

    // `@split` surfaces threads, library docs, memories, and repo files (deduping repo_docs from raw repoFiles)
    const atTrigger = detectMentionTrigger('Inspect @split', 14)!;
    const atCands = buildMentionCandidates(atTrigger, sources);
    const kinds = new Set(atCands.map((c) => c.kind));
    expect(kinds.has('thread')).toBe(true);
    expect(kinds.has('doc')).toBe(true);
    expect(kinds.has('memory')).toBe(true);
    expect(kinds.has('file')).toBe(true);
    // `docs/design/split.md` appears once as `repo_docs` library doc, not duplicated as raw file
    expect(atCands.filter((c) => c.target.endsWith('docs/design/split.md'))).toHaveLength(1);
  });

  it('formats byte sizes and builds/splits outgoing messages with quotes and attachments', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');

    const quotes = withQuote([], {
      id: 'q1',
      sourceEventKey: 'pm:1',
      author: 'PM',
      time: '09:30',
      fullText: 'Upload the screenshot.',
      scope: 'message',
    });
    const fullWire = buildOutgoingMessage('Here is the capture', quotes, [
      { path: '/tmp/dudu-shot.png', name: 'dudu-shot.png', bytes: 4096, isImage: true },
    ]);
    const parsed = splitOutgoingMessage(fullWire);
    expect(parsed.text).toBe('Here is the capture');
    expect(parsed.quotes).toHaveLength(1);
    expect(parsed.files).toEqual(['/tmp/dudu-shot.png']);

    // Files-only message uses localized header and unwraps back to empty text + files
    const filesOnlyZh = buildOutgoingMessage('', [], ['/tmp/a.png', '/tmp/b.pdf'], { lang: 'zh' });
    expect(filesOnlyZh).toBe('附件：\n/tmp/a.png\n/tmp/b.pdf');
    expect(splitOutgoingMessage(filesOnlyZh)).toEqual({
      text: '',
      quotes: [],
      files: ['/tmp/a.png', '/tmp/b.pdf'],
    });
  });

  it('converts mention candidates into compact chips, extracts legacy/pasted links, persists drafts, and assembles canonical wire text', () => {
    const tasks: TaskRecord[] = [
      {
        id: 'dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma',
        pm: 'pm-dudu',
        number: 472,
        title: '经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max',
        status: 'done',
      },
    ];
    const hashTrigger = detectMentionTrigger('已经装了 #472', 9)!;
    const [threadCand] = buildMentionCandidates(hashTrigger, { tasks });
    const threadChip = mentionFromCandidate(threadCand);
    expect(threadChip).toMatchObject({
      key: 'thread:dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma',
      kind: 'thread',
      trigger: '#',
      number: 472,
      label: '经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max',
      wireText:
        '[#472 经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max](thread:dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma)',
    });

    // Cleanly strips trigger spans without leaving awkward double/trailing spaces
    expect(stripMentionTrigger('#472', { start: 0, end: 4 })).toEqual({ text: '', cursorIndex: 0 });
    expect(stripMentionTrigger('已经装了 #472', hashTrigger)).toEqual({
      text: '已经装了',
      cursorIndex: 4,
    });
    expect(stripMentionTrigger('Check #472 please', { start: 6, end: 10 })).toEqual({
      text: 'Check please',
      cursorIndex: 6,
    });
    expect(stripMentionTrigger('#472 已经装了', { start: 0, end: 4 })).toEqual({
      text: '已经装了',
      cursorIndex: 0,
    });

    // Extracts canonical thread/file/library links from legacy drafts or pasted text
    const rawPaste =
      '[#472 经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max](thread:dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma) [@Composer.tsx](file:src/components/conversation/Composer.tsx) [@split-prefs](library:memory/split-prefs.md) 已经装了';
    const extracted = extractMentionLinksFromText(rawPaste);
    expect(extracted.text).toBe('已经装了');
    expect(extracted.mentions).toHaveLength(3);
    expect(extracted.mentions[0]).toMatchObject({
      key: 'thread:dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma',
      kind: 'thread',
      number: 472,
    });
    expect(extracted.mentions[1]).toMatchObject({
      key: 'file:src/components/conversation/Composer.tsx',
      kind: 'file',
      label: 'Composer.tsx',
      subtitle: 'src/components/conversation',
    });
    expect(extracted.mentions[2]).toMatchObject({
      key: 'memory:memory/split-prefs.md',
      kind: 'memory',
      label: 'split-prefs',
    });

    // Leaves inline code spans, fenced code blocks, and file:// URLs untouched
    const withCode =
      'Keep `[#472 Code](thread:code-ref)` and [Abs](file:///Users/user/a.md)\n```md\n[@App.tsx](file:src/App.tsx)\n```';
    expect(extractMentionLinksFromText(withCode)).toEqual({ text: withCode, mentions: [] });

    // Leaves mid-sentence links in-place so sentence word order is never broken
    const midSentence = '对比 [a](file:x) 和 [b](file:y) 的差异';
    expect(extractMentionLinksFromText(midSentence)).toEqual({
      text: midSentence,
      mentions: [],
    });

    // Extracts standalone link-only lines while keeping surrounding prose intact
    const withStandaloneLine = '请参考下面两个文件：\n[@App.tsx](file:src/App.tsx)\n[#472 Title](thread:t-472)';
    const extractedStandalone = extractMentionLinksFromText(withStandaloneLine);
    expect(extractedStandalone.text).toBe('请参考下面两个文件：');
    expect(extractedStandalone.mentions.map((m) => m.key)).toEqual([
      'file:src/App.tsx',
      'thread:t-472',
    ]);

    // Deduplicates and removes chips cleanly
    const deduped = withMention([threadChip], threadChip, extracted.mentions[1]);
    expect(deduped).toHaveLength(2);
    expect(withoutMention(deduped, threadChip.key)).toHaveLength(1);

    // Persists mention-only drafts in localStorage and clears them cleanly
    const dKey = draftKey('pm', 'dudu');
    saveDraft(dKey, { text: '', mentions: [threadChip], updatedAt: 9000 });
    expect(readDrafts()[dKey]?.mentions).toEqual([threadChip]);
    clearDraft(dKey);
    expect(readDrafts()[dKey]).toBeUndefined();

    // Composes canonical wire text compatible with MarkdownContent
    expect(composeMessageWithMentions('已经装了', [threadChip])).toBe(
      '[#472 经 MBP 局域网装机最新 iOS release（3d26d25）到 iPhone 15 Pro Max](thread:dudu-mbp-ios-release-3d26d25-iphone-15-pro-ma) 已经装了',
    );
    expect(composeMessageWithMentions('', [threadChip])).toBe(threadChip.wireText);
    expect(composeMessageWithMentions('- bullet item', [threadChip])).toBe(
      `${threadChip.wireText}\n\n- bullet item`,
    );
    // Avoids duplicating a wire link if already present in prose
    expect(composeMessageWithMentions(`${threadChip.wireText} done`, [threadChip])).toBe(
      `${threadChip.wireText} done`,
    );
  });

  it('builds canonical thread mention chips directly from task records via mentionFromTask', () => {
    const numbered = mentionFromTask({
      id: 'electron-phase-1-rust-dudu-daemo',
      number: 860,
      title: 'Electron 桌面壳 [Phase 1]',
      branch: 'feat/electron-daemon',
      status: 'in_progress',
    });
    expect(numbered).toEqual({
      key: 'thread:electron-phase-1-rust-dudu-daemo',
      kind: 'thread',
      trigger: '#',
      target: 'electron-phase-1-rust-dudu-daemo',
      label: 'Electron 桌面壳 [Phase 1]',
      subtitle: '#860 · feat/electron-daemon · in_progress',
      number: 860,
      wireText: '[#860 Electron 桌面壳 (Phase 1)](thread:electron-phase-1-rust-dudu-daemo)',
    });

    const unnumbered = mentionFromTask({
      id: 'remote-a/task-adhoc',
      title: 'Remote adhoc task',
      status: 'paused',
    });
    expect(unnumbered).toEqual({
      key: 'thread:remote-a/task-adhoc',
      kind: 'thread',
      trigger: '#',
      target: 'remote-a/task-adhoc',
      label: 'Remote adhoc task',
      subtitle: 'paused',
      wireText: '[Remote adhoc task](thread:remote-a/task-adhoc)',
    });
  });
});
