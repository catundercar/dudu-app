import { describe, expect, it } from 'vitest';
import type { PmStatePayload, QuickSessionRecord } from '../../bridge/types';
import { mergeMachineStates } from '../board';
import {
  buildOutboxMuteArgs,
  buildOutboxSnoozeArgs,
  buildQuickDisplayTurns,
  buildQuickHandoffArgs,
  buildQuickLinkArgs,
  buildQuickPromoteArgs,
  buildQuickQuestionCard,
  buildQuickSendArgs,
  buildQuickStartArgs,
  buildQuickTurnQuestionCard,
  buildQuickUnlinkArgs,
  extractQuickQuestion,
  filterQuickSessionsByScope,
  formatQuickExecError,
  formatQuickToolInput,
  isInlineQuickQuestionSuperseded,
  isQuickMarkdownFile,
  parseQuickQuestionStep,
  isQuickPromptInTurns,
  pruneReconciledOptimisticPrompts,
  QUICK_SIDE_PANEL_DEFAULT_PX,
  QUICK_SIDE_PANEL_MIN_PX,
  QUICK_SIDE_PANEL_WIDTH_KEY,
  quickAttachmentPlaceholderText,
  quickCodeLanguageLabel,
  quickEngineDisplay,
  quickLinkedProjectsSummary,
  quickQuestionFingerprint,
  quickSessionForTerminal,
  quickSessionMachine,
  quickSessionProjectName,
  quickSessionProjectSlug,
  quickSessionsForProject,
  quickSessionSourceId,
  quickStatusLabel,
  QUICK_IDLE_PENDING_GRACE_MS,
  readQuickSidePanelWidth,
  resolveQuickLiveState,
  resolveQuickPendingDelivery,
  resolveQuickSandboxRelativePath,
  resolveQuickSidePanelLayout,
  resolveQuestionStepIndex,
  saveQuickSidePanelWidth,
  splitArchivedQuickSessions,
  splitQuickUserAttachments,
  stripQuickRecommendedMarker,
  stripQuickUserPromptEnvelope,
} from '../quick';
import { classifyPmDialog } from '../terminals';
import { timeline } from '../conversation';
import { splitQuotedMessage } from '../composer';
import { parseAnnotatedQuoteMessage } from '../../components/conversation/quoteStack';
import { parseSessionTurns } from '../threads';
import { selectTokenScope } from '../tokens';

function makeQuick(overrides: Partial<QuickSessionRecord> = {}): QuickSessionRecord {
  return {
    id: 'q-20261129-1',
    title: 'Check Docker overlay2 disk',
    title_source: 'auto',
    status: 'idle',
    profile: 'carbon',
    kind: 'agy',
    model: 'carbon',
    effort: 'high',
    terminal: 't2a4',
    pane: 'hc:t2a4',
    cwd: '/Users/user/.dudu/quick/q-20261129-1/work',
    turn_count: 2,
    scratch_files_count: 1,
    created_at: '2026-11-29 00:10:00',
    updated_at: '2026-11-29 00:12:00',
    last_active_ms: 1795929120000,
    archived_at: null,
    promoted_to: null,
    ...overrides,
  };
}

describe('No Workspace / QuickSessions domain helpers', () => {
  it('merges local and remote quick_sessions with machine namespacing and active-first sort', () => {
    const localState: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [
        makeQuick({ id: 'q-local-old', last_active_ms: 1000 }),
        makeQuick({ id: 'q-local-arch', status: 'archived', archived_at: '2026-11-28 10:00:00', last_active_ms: 9000 }),
      ],
    };
    const devState: PmStatePayload = {
      home: '/home/dev/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [
        makeQuick({ id: 'q-dev-1', terminal: 't9', pane: 'hc:t9', last_active_ms: 5000 }),
      ],
    };

    const merged = mergeMachineStates(localState, { dev: devState });
    expect(merged.quick_sessions.map((q) => q.id)).toEqual([
      'dev/q-dev-1',
      'q-local-old',
      'q-local-arch',
    ]);
    expect(quickSessionSourceId(merged.quick_sessions[0])).toBe('q-dev-1');
    expect(quickSessionMachine(merged.quick_sessions[0])).toBe('dev');
    expect(merged.quick_sessions[0].terminal).toBe('dev/t9');
    expect(merged.quick_sessions[0].pane).toBe('hc:dev/t9');

    expect(quickSessionForTerminal(merged.quick_sessions, 'dev/t9')?.id).toBe('dev/q-dev-1');
    expect(quickSessionForTerminal(merged.quick_sessions, 't9')).toBeUndefined();

    const { active, archived } = splitArchivedQuickSessions(merged.quick_sessions);
    expect(active.map((q) => q.id)).toEqual(['dev/q-dev-1', 'q-local-old']);
    expect(archived.map((q) => q.id)).toEqual(['q-local-arch']);
  });

  it('builds CLI args for quick start, send, and promote accurately', () => {
    expect(
      buildQuickStartArgs({
        text: 'Check overlay2',
        presetId: 'agy:carbon',
        msgId: 'm-1',
        attachments: ['/tmp/a.png'],
      }),
    ).toEqual([
      'quick',
      'start',
      '--text=Check overlay2',
      '--profile',
      'carbon',
      '--msg-id',
      'm-1',
      '--attachment',
      '/tmp/a.png',
      '--async',
      '--json',
    ]);

    expect(
      buildQuickSendArgs({
        sourceId: 'q-1',
        text: 'Prune images',
        msgId: 'm-2',
        question: 'AskUserQuestion',
      }),
    ).toEqual([
      'quick',
      'send',
      'q-1',
      '--text=Prune images',
      '--question',
      'AskUserQuestion',
      '--msg-id',
      'm-2',
      '--async',
      '--json',
    ]);

    // Remote quick send omits `--async` (even if `asyncSend: true` is passed) so remote exec waits for delivery.
    expect(
      buildQuickSendArgs({
        sourceId: 'q-remote-1',
        text: 'Check status',
        msgId: 'm-3',
        machine: 'peer-box',
        asyncSend: true,
      }),
    ).toEqual([
      'quick',
      'send',
      'q-remote-1',
      '--text=Check status',
      '--msg-id',
      'm-3',
      '--json',
    ]);

    // Local quick send keeps `--async` when machine is empty/null, and respects explicit `asyncSend: false`.
    expect(
      buildQuickSendArgs({
        sourceId: 'q-local-1',
        text: 'Local ping',
        machine: '',
      }),
    ).toEqual(['quick', 'send', 'q-local-1', '--text=Local ping', '--async', '--json']);

    expect(
      buildQuickSendArgs({
        sourceId: 'q-local-1',
        text: 'Sync local',
        asyncSend: false,
      }),
    ).toEqual(['quick', 'send', 'q-local-1', '--text=Sync local', '--json']);

    expect(
      buildQuickPromoteArgs({
        sourceId: 'q-1',
        name: 'docker-cleaner',
        folders: ['~/repos/docker-cleaner'],
        gitInit: true,
        keepQuick: true,
      }),
    ).toEqual([
      'quick',
      'promote',
      'q-1',
      '--name',
      'docker-cleaner',
      '--folder',
      '~/repos/docker-cleaner',
      '--git-init',
      '--keep-quick',
      '--json',
    ]);
  });

  it('parses fallback role=user quick session turns and deduplicates pending prompts', () => {
    const fallbackTurns = parseSessionTurns(
      [
        { role: 'user', text: 'First prompt', ts: '2026-11-29 00:10:00', msg_id: 'm1' },
        { type: 'text', text: 'Answer text', at: '2026-11-29 00:10:10' },
      ],
      { lang: 'en' },
    );
    expect(fallbackTurns).toHaveLength(2);
    expect(fallbackTurns[0].role).toBe('user');
    expect(fallbackTurns[1].role).toBe('assistant');

    const mergedTurns = buildQuickDisplayTurns(
      {
        items: [
          { type: 'user', text: 'First prompt', at: '2026-11-29 00:10:00' },
          { type: 'text', text: 'Working on it', at: '2026-11-29 00:10:05' },
        ],
        prompts_pending: [
          { msg_id: 'm1', text: 'First prompt', ts: '2026-11-29 00:10:00' },
          { msg_id: 'm2', text: 'Follow up question', ts: '2026-11-29 00:11:00' },
        ],
      },
      [{ msgId: 'm2', text: 'Follow up question', tsMs: 1795929120000 }],
      { lang: 'zh' },
    );
    expect(mergedTurns.filter((t) => t.role === 'user').map((t) => (t.role === 'user' ? t.text : ''))).toEqual([
      'First prompt',
      'Follow up question',
    ]);
  });

  it('extracts questions from quick session record and formats __no_workspace__ token scope', () => {
    const q = makeQuick({
      status: 'blocked',
      question: {
        tool: 'AskUserQuestion',
        questions: [
          {
            header: 'Cleanup',
            question: 'Delete dangling images older than 14 days?',
            options: [
              { label: 'Prune dangling only', why: 'Safe for running containers', recommended: true },
              { label: 'Keep all', recommended: false },
            ],
          },
        ],
      },
    });

    const extracted = extractQuickQuestion(q);
    expect(extracted?.question).toBe('Delete dangling images older than 14 days?');
    expect(extracted?.options.map((o) => o.label)).toEqual(['Prune dangling only', 'Keep all']);
    expect(extracted?.options[0].recommended).toBe(true);
    expect(quickEngineDisplay(q)).toBe('agy · Carbon');
    expect(
      quickEngineDisplay({
        kind: 'agy --flag --model synthetic-a',
        model: 'synthetic-a',
      }),
    ).toBe('agy · synthetic-a');
    expect(
      quickEngineDisplay({
        kind: '/usr/local/bin/claude --flag --model synthetic-b',
        model: 'sonnet',
      }),
    ).toBe('Claude · Sonnet');
    expect(
      quickEngineDisplay({
        kind: 'C:\\Tools\\codex.exe --flag',
        model: 'synthetic-c',
      }),
    ).toBe('Codex · synthetic-c');

    const scoped = selectTokenScope(
      {
        projects: {
          __no_workspace__: {
            pm_name: '__no_workspace__',
            ranges: {},
          },
        },
      },
      '__no_workspace__',
      [],
    );
    expect(scoped?.label).toBe('Temp Sessions');
  });

  it('deduplicates optimistic turns by msg_id and timestamp window without swallowing repeated identical messages', () => {
    const t0 = 1795929000000;

    // Case 1: Two rapid identical "继续" prompts with distinct msgIds stay both visible
    const rapidTurns = buildQuickDisplayTurns(
      {
        items: [],
        prompts_pending: [{ msg_id: 'm1', text: '继续', ts_ms: t0 }],
      },
      [
        { msgId: 'm1', text: '继续', tsMs: t0 },
        { msgId: 'm2', text: '继续', tsMs: t0 + 1000 },
      ],
      { lang: 'zh' },
    );
    expect(rapidTurns.filter((t) => t.role === 'user').map((t) => (t.role === 'user' ? t.text : ''))).toEqual([
      '继续',
      '继续',
    ]);

    // Case 2: Transcript already has an older "继续" (5 minutes earlier) without msg_id;
    // a new "继续" sent 5 minutes later must NOT be swallowed, while an in-window match is deduped 1-to-1.
    const repeatLaterTurns = buildQuickDisplayTurns(
      {
        items: [
          { type: 'user', text: '继续', at_ms: t0 - 300_000 },
          { type: 'text', text: 'Done phase 1', at_ms: t0 - 290_000 },
          { type: 'user', text: '继续', at_ms: t0 + 500 },
        ],
        prompts_pending: [],
      },
      [
        { msgId: 'm-in-window', text: '继续', tsMs: t0 },
        { msgId: 'm-second-follow', text: '继续', tsMs: t0 + 2_000 },
        { msgId: 'm-later', text: '继续', tsMs: t0 + 300_000 },
      ],
      { lang: 'zh' },
    );
    expect(repeatLaterTurns.filter((t) => t.role === 'user').map((t) => (t.role === 'user' ? t.text : ''))).toEqual([
      '继续',
      '继续',
      '继续',
      '继续',
    ]);
  });

  it('prunes reconciled optimistic prompts and handles busy >2min delays, untimed transcript items, and msgId preservation', () => {
    const t0 = 1795929000000;

    // 1. parseSessionTurns preserves msgId directly on parsed user turns even when empty/result items are interleaved
    const parsedWithFiltered = parseSessionTurns([
      { type: 'user', text: '   ', msg_id: 'm-empty' },
      { type: 'result', text: 'ignored' },
      { type: 'user', text: '<system-reminder>only</system-reminder>', msg_id: 'm-sys' },
      { type: 'user', text: '真实消息', msg_id: 'm-real' },
    ]);
    expect(parsedWithFiltered).toHaveLength(1);
    expect(parsedWithFiltered[0].role === 'user' ? parsedWithFiltered[0].msgId : '').toBe('m-real');

    // 2. Agent busy > 2 minutes before flushing transcript (+300s): deduplicates AND prunes optimistic prompt
    const delayedRes = {
      items: [{ type: 'user', text: '继续', at_ms: t0 + 300_000 }],
      prompts_pending: [],
    };
    const delayedOpt = [{ msgId: 'm-busy', text: '继续', tsMs: t0 }];
    const delayedTurns = buildQuickDisplayTurns(delayedRes, delayedOpt, { lang: 'zh' });
    expect(delayedTurns.filter((t) => t.role === 'user').map((t) => (t.role === 'user' ? t.text : ''))).toEqual([
      '继续',
    ]);
    expect(pruneReconciledOptimisticPrompts(delayedRes, delayedOpt, { lang: 'zh' })).toEqual([]);

    // 3. Untimed transcript items fall back to 1-to-1 consumption: 2 rapid "继续" against 1 untimed turn keeps 2nd
    const untimedRes = {
      items: [{ type: 'user', text: '继续' }],
      prompts_pending: [],
    };
    const twoUntimedOpts = [
      { msgId: 'm-u1', text: '继续', tsMs: t0 },
      { msgId: 'm-u2', text: '继续', tsMs: t0 + 500 },
    ];
    const untimedTurns = buildQuickDisplayTurns(untimedRes, twoUntimedOpts, { lang: 'zh' });
    expect(untimedTurns.filter((t) => t.role === 'user').map((t) => (t.role === 'user' ? t.text : ''))).toEqual([
      '继续',
      '继续',
    ]);
    expect(pruneReconciledOptimisticPrompts(untimedRes, twoUntimedOpts, { lang: 'zh' })).toEqual([
      twoUntimedOpts[1],
    ]);

    // 4. With priorSameTextCount = 1 before send: pre-existing untimed "继续" does NOT swallow new send,
    //    then prunes once server transcript adds the 2nd untimed "继续".
    const newWithPrior = [{ msgId: 'm-after', text: '继续', tsMs: t0 + 10_000, priorSameTextCount: 1 }];
    expect(buildQuickDisplayTurns(untimedRes, newWithPrior, { lang: 'zh' }).filter((t) => t.role === 'user')).toHaveLength(2);
    expect(pruneReconciledOptimisticPrompts(untimedRes, newWithPrior, { lang: 'zh' })).toEqual(newWithPrior);

    const untimedTwoRes = {
      items: [{ type: 'user', text: '继续' }, { type: 'user', text: '继续' }],
      prompts_pending: [],
    };
    expect(buildQuickDisplayTurns(untimedTwoRes, newWithPrior, { lang: 'zh' }).filter((t) => t.role === 'user')).toHaveLength(2);
    expect(pruneReconciledOptimisticPrompts(untimedTwoRes, newWithPrior, { lang: 'zh' })).toEqual([]);

    // 5. prompts_pending matching an untimed transcript item also reconciles the matching msgId optimistic entry
    const pendingMatchedRes = {
      items: [{ type: 'user', text: '继续' }],
      prompts_pending: [{ msg_id: 'm-p1', text: '继续', ts_ms: t0 }],
    };
    const optP1 = [{ msgId: 'm-p1', text: '继续', tsMs: t0 }];
    expect(buildQuickDisplayTurns(pendingMatchedRes, optP1, { lang: 'zh' }).filter((t) => t.role === 'user')).toHaveLength(1);
    expect(pruneReconciledOptimisticPrompts(pendingMatchedRes, optP1, { lang: 'zh' })).toEqual([]);
  });

  it('strips pm.py delivery envelopes and EN/ZH sandbox preambles while preserving user text and quote annotations', () => {
    const enSandbox = [
      '[No Workspace Sandbox] You are running in an isolated empty sandbox directory: /Users/user/.dudu/quick/q-20261129-9042/work',
      '- Write any scripts, data files, or reports inside this sandbox directory.',
      '- Do not modify existing code repositories or system configuration unless the user explicitly names the path and asks you to.',
      '- Check personal preferences with `pm.py recall` if needed; use your native question tool (`AskUserQuestion` / `ask_question` / `request_user_input`) when the user needs to choose.',
      '',
      'hi',
    ].join('\n');

    const zhSandbox = [
      '【无工作区沙箱】你当前运行在独立空沙箱目录：/Users/user/.dudu/quick/q-20261129-9042/work',
      '- 生成的脚本、临时数据与报告请直接写在该沙箱目录内。',
      '- 未经用户明确指定路径并要求，不要修改现有代码仓库或系统级配置。',
      '- 需要查用户个人偏好记忆时可运行 `pm.py recall`；需要用户拍板做选择时直接调用原生提问工具（`AskUserQuestion` / `ask_question` / `request_user_input`）。',
      '',
      '- 用户自己的第一条列表',
      '- 用户自己的第二条列表',
    ].join('\n');

    // 1. Bare delivery envelope (single-line and multiline `#env_` variants)
    expect(stripQuickUserPromptEnvelope('[from pm.py cmd #env_01a227a31fd7_d72af66f] hi')).toBe('hi');
    expect(stripQuickUserPromptEnvelope('[from pm.py cmd\n#env_01a227b0f9b5_7d38b588] 你好')).toBe('你好');
    expect(stripQuickUserPromptEnvelope('[from pm.py #env_01a227a31fd7_d72af66f]\n你好')).toBe('你好');
    expect(
      stripQuickUserPromptEnvelope(
        '#env_01a255fb9596_5fcdf347\n检查状态[from pm.py supervisor #env_01a255fdb2ef_b85bcce9] The previous turn was interrupted.',
      ),
    ).toBe('检查状态');
    expect(
      stripQuickUserPromptEnvelope(
        '#env_01a256009cb1_fc677be5\n第一句内容#env_01a25600f4a5_d9f3c022\n第二句内容',
      ),
    ).toBe('第一句内容\n第二句内容');
    // Leading protocol prefixes on quick/worker instructions only strip the prefix and keep body text.
    expect(
      stripQuickUserPromptEnvelope(
        '[from pm.py escalate #env_01a255fdb2ef_b85bcce9] Switch profile and continue task',
      ),
    ).toBe('Switch profile and continue task');
    expect(
      stripQuickUserPromptEnvelope(
        '[from pm.py approval #env_01a255fdb2ef_b85bcce9] Approved action details',
      ),
    ).toBe('Approved action details');
    expect(
      stripQuickUserPromptEnvelope(
        '为什么我看到 [from pm.py supervisor] 这种提示？另外请看日志',
      ),
    ).toBe('为什么我看到 [from pm.py supervisor] 这种提示？另外请看日志');

    // 2. EN and ZH sandbox preambles (preserving user's own markdown bullets after blank line)
    expect(stripQuickUserPromptEnvelope(enSandbox)).toBe('hi');
    expect(stripQuickUserPromptEnvelope(zhSandbox)).toBe('- 用户自己的第一条列表\n- 用户自己的第二条列表');

    // 3. Combined envelope + sandbox + resumed + question-answered prefixes
    const combined =
      `[from pm.py cmd #env_01a227a31fd7_d72af66f] ${enSandbox.replace('\n\nhi', '')}\n\n` +
      '[Resumed quick session q-20261129-9042; prior user prompts: hi]\n\n' +
      '[Question answered: AskUserQuestion]\n\n' +
      'Prune dangling layers';
    expect(stripQuickUserPromptEnvelope(combined)).toBe('Prune dangling layers');

    // 4. Normal user text mentioning brackets is untouched
    expect(stripQuickUserPromptEnvelope('[URGENT] check logs')).toBe('[URGENT] check logs');
    expect(stripQuickUserPromptEnvelope('[No Workspace Sandbox] why did this appear?')).toBe(
      '[No Workspace Sandbox] why did this appear?',
    );
    expect(stripQuickUserPromptEnvelope('Why did I see [from pm.py cmd #env_01a227a31fd7_d72af66f] earlier?')).toBe(
      'Why did I see [from pm.py cmd #env_01a227a31fd7_d72af66f] earlier?',
    );

    // 5. Enveloped single-quote and multi-quote annotated messages remain parseable
    const singleQuoteWire =
      '[from pm.py cmd #env_01a227a31fd7_d72af66f] > [↩ Assistant](quote:a:1)\n> Found 19.8 GB of reclaimable layers\n\n先只清理悬空层';
    const cleanedSingle = stripQuickUserPromptEnvelope(singleQuoteWire);
    const splitSingle = splitQuotedMessage(cleanedSingle);
    expect(splitSingle.quotes).toHaveLength(1);
    expect(splitSingle.quotes[0].fullText).toContain('Found 19.8 GB');
    expect(splitSingle.text).toBe('先只清理悬空层');

    const annotatedWire =
      '[from pm.py cmd #env_01a227a31fd7_d72af66f] > [↩ Assistant](quote:a:1)\n> Point A\n\n批注A\n\n' +
      '> [↩ Assistant](quote:a:1)\n> Point B\n\n批注B\n\n---\n\n整体确认';
    const cleanedAnnotated = stripQuickUserPromptEnvelope(annotatedWire);
    const parsedAnnotated = parseAnnotatedQuoteMessage(cleanedAnnotated);
    expect(parsedAnnotated.isAnnotated).toBe(true);
    expect(parsedAnnotated.segments.map((s) => s.reply)).toEqual(['批注A', '批注B']);
    expect(parsedAnnotated.overallText).toBe('整体确认');

    // 6. buildQuickDisplayTurns cleans transcript user turns AND reconciles prompts_pending + optimistic prompts
    const t0 = 1795929000000;
    const turns = buildQuickDisplayTurns(
      {
        items: [
          { type: 'user', text: enSandbox, at_ms: t0 },
          { type: 'text', text: 'Hi — what do you want to work on?', at_ms: t0 + 2_000 },
          { type: 'user', text: '[from pm.py cmd #env_01a227a31fd7_d72af66f] hi', at_ms: t0 + 10_000 },
          { type: 'text', text: 'Hi — I am here.', at_ms: t0 + 12_000 },
        ],
        prompts_pending: [{ msg_id: 'm2', text: 'hi', ts_ms: t0 + 9_500 }],
      },
      [{ msgId: 'm2', text: 'hi', tsMs: t0 + 9_500 }],
      { lang: 'zh' },
    );

    const userTurns = turns.filter((t) => t.role === 'user');
    expect(userTurns.map((t) => (t.role === 'user' ? t.text : ''))).toEqual(['hi', 'hi']);
    expect(userTurns[0].role === 'user' && userTurns[0].long).toBe(false);
    expect(userTurns[0].role === 'user' && userTurns[0].preview).toBe('hi');
    expect(
      pruneReconciledOptimisticPrompts(
        {
          items: [
            { type: 'user', text: enSandbox, at_ms: t0 },
            { type: 'user', text: '[from pm.py cmd #env_01a227a31fd7_d72af66f] hi', at_ms: t0 + 10_000 },
          ],
          prompts_pending: [],
        },
        [{ msgId: 'm2', text: 'hi', tsMs: t0 + 9_500 }],
        { lang: 'zh' },
      ),
    ).toEqual([]);
  });

  it('reconciles enveloped/sandboxed transcript turns against prompts_pending and optimistic queue with zero duplicate bubbles (IMG_6539 regression)', () => {
    const t0 = 1795960000000;
    const sandboxFirst = [
      '[No Workspace Sandbox] You are running in an isolated empty sandbox directory: ~/.dudu/quick/q-20261129-9042/work',
      '- Write any scripts, data files, or reports inside this sandbox directory.',
      '- Do not modify existing code repositories or system configuration unless the user explicitly names the path and asks you to.',
      '- Check personal preferences with `python3 ~/project/repos/pmlib/src/pm.py recall` if needed; use your native question tool (`AskUserQuestion` / `ask_question` / `request_user_input`) when the user needs to choose.',
      '',
      'hi',
    ].join('\n');

    const response = {
      items: [
        { type: 'user', text: sandboxFirst, at_ms: t0 },
        { type: 'text', text: 'Hi — what do you want to work on?', at_ms: t0 + 2_000 },
        { type: 'user', text: '[from pm.py cmd\n#env_01a227a31fd7_d72af66f] hi', at_ms: t0 + 60_000 },
        { type: 'text', text: 'Hi — I’m here. What should we do next?', at_ms: t0 + 62_000 },
        { type: 'user', text: '[from pm.py cmd #env_01a227b0f9b5_7d38b588] 你好', at_ms: t0 + 120_000 },
        { type: 'text', text: '你好，需要我帮你做什么？', at_ms: t0 + 122_000 },
      ],
      prompts_pending: [
        { msg_id: 'm-hi-1', text: 'hi', ts_ms: t0 - 500 },
        { msg_id: 'm-hi-2', text: 'hi', ts_ms: t0 + 59_500 },
        { msg_id: 'm-nihao', text: '你好', ts_ms: t0 + 119_500 },
      ],
    };
    const optimistic = [
      { msgId: 'm-nihao', text: '你好', tsMs: t0 + 119_500, priorSameTextCount: 0 },
    ];

    const displayTurns = buildQuickDisplayTurns(response, optimistic, { lang: 'zh' });
    expect(displayTurns).toHaveLength(6);
    expect(displayTurns.map((t) => t.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    const userTexts = displayTurns
      .filter((t): t is Extract<typeof t, { role: 'user' }> => t.role === 'user')
      .map((t) => t.text);
    expect(userTexts).toEqual(['hi', 'hi', '你好']);
    expect(pruneReconciledOptimisticPrompts(response, optimistic, { lang: 'zh' })).toEqual([]);
  });

  it('handles project linkage, legacy degradation without project_slug, filtering, CLI builders, and linked preambles', () => {
    const pmAlpha = {
      name: 'pm-project-alpha',
      sourceName: 'pm-project-alpha',
      slug: 'project-alpha',
      project: 'project-alpha',
      display_name: 'Project Alpha',
      repo: '/workspace/project-alpha',
      status: 'idle',
    };
    const pmBeta = {
      name: 'remote-a/pm-project-beta',
      sourceName: 'pm-project-beta',
      slug: 'project-beta',
      project: 'project-beta',
      display_name: 'Project Beta',
      repo: '/workspace/project-beta',
      machine: 'remote-a',
      status: 'idle',
    };

    const legacyUnlinked = makeQuick({ id: 'q-legacy-1', title: 'Legacy quick check' });
    const linkedAlpha = makeQuick({
      id: 'q-alpha-1',
      title: 'Explore Alpha auth',
      project_slug: 'project-alpha',
      project_name: 'Project Alpha',
      last_active_ms: 1795930000000,
    });
    const linkedBetaRemote = makeQuick({
      id: 'remote-a/q-beta-1',
      sourceId: 'q-beta-1',
      machine: 'remote-a',
      title: 'Inspect Beta logs',
      project_slug: 'project-beta',
      project_name: 'Project Beta',
      last_active_ms: 1795929500000,
    });

    const merged = mergeMachineStates(
      { home: '/tmp/home', pms: [pmAlpha], tasks: [], events: [], quick_sessions: [legacyUnlinked, linkedAlpha] } as PmStatePayload,
      {
        'remote-a': {
          home: '/tmp/remote',
          pms: [{ ...pmBeta, name: 'pm-project-beta', machine: undefined }],
          tasks: [],
          events: [],
          quick_sessions: [{ ...linkedBetaRemote, id: 'q-beta-1', machine: undefined }],
        } as PmStatePayload,
      },
    );

    const legacyMerged = merged.quick_sessions.find((q) => q.id === 'q-legacy-1');
    expect(legacyMerged?.project_slug).toBeNull();
    expect(quickSessionProjectSlug(legacyMerged)).toBe('');
    expect(quickSessionProjectName(legacyMerged, merged.pms)).toBe('');

    const alphaMerged = merged.quick_sessions.find((q) => q.id === 'q-alpha-1');
    expect(quickSessionProjectSlug(alphaMerged)).toBe('project-alpha');
    expect(quickSessionProjectName(alphaMerged, merged.pms)).toBe('Project Alpha');

    expect(quickSessionsForProject(merged.quick_sessions, pmAlpha).map((q) => q.id)).toEqual(['q-alpha-1']);
    expect(quickSessionsForProject(merged.quick_sessions, pmBeta).map((q) => q.id)).toEqual(['remote-a/q-beta-1']);

    expect(filterQuickSessionsByScope(merged.quick_sessions, 'all').map((q) => q.id)).toHaveLength(3);
    expect(filterQuickSessionsByScope(merged.quick_sessions, 'unlinked').map((q) => q.id)).toEqual(['q-legacy-1']);
    expect(filterQuickSessionsByScope(merged.quick_sessions, 'by_project').map((q) => q.id)).toEqual([
      'q-alpha-1',
      'remote-a/q-beta-1',
    ]);
    expect(
      filterQuickSessionsByScope(merged.quick_sessions, 'project:::project-alpha').map((q) => q.id),
    ).toEqual(['q-alpha-1']);
    expect(quickLinkedProjectsSummary(merged.quick_sessions, merged.pms)).toEqual([
      { slug: 'project-alpha', name: 'Project Alpha', machine: '', count: 1 },
      { slug: 'project-beta', name: 'Project Beta', machine: 'remote-a', count: 1 },
    ]);

    expect(
      buildQuickStartArgs({ text: 'Check schema', presetId: 'auto', project: 'project-alpha', msgId: 'm-1' }),
    ).toEqual(['quick', 'start', '--text=Check schema', '--project', 'project-alpha', '--msg-id', 'm-1', '--async', '--json']);
    expect(buildQuickLinkArgs('q-1', 'project-alpha')).toEqual(['quick', 'link', 'q-1', '--project', 'project-alpha', '--json']);
    expect(buildQuickUnlinkArgs('q-1')).toEqual(['quick', 'unlink', 'q-1', '--json']);
    expect(
      buildQuickHandoffArgs({ sourceId: 'q-1', to: 'pm', project: 'project-alpha', text: 'Key findings', msgId: 'h-1' }),
    ).toEqual(['quick', 'handoff', 'q-1', '--to', 'pm', '--project', 'project-alpha', '--text=Key findings', '--msg-id', 'h-1', '--json']);
    expect(
      buildQuickHandoffArgs({ sourceId: 'q-1', to: 'library', project: 'project-alpha', docPath: 'quick/q-1.md' }),
    ).toEqual(['quick', 'handoff', 'q-1', '--to', 'library', '--project', 'project-alpha', '--path', 'quick/q-1.md', '--json']);
    expect(buildOutboxSnoozeArgs({ projectSlug: 'project-alpha', item: 'quick:q-1', duration: '1d' })).toEqual([
      'outbox', 'snooze', '--item', 'quick:q-1', '--for', '1d', '--project', 'project-alpha', '--json',
    ]);
    expect(buildOutboxMuteArgs({ projectSlug: 'project-alpha', item: 'quick:q-1' })).toEqual([
      'outbox', 'mute', '--item', 'quick:q-1', '--project', 'project-alpha', '--json',
    ]);

    expect(
      stripQuickUserPromptEnvelope(
        '【临时会话 · 关联项目 Project Alpha（project-alpha）】你当前运行在独立沙箱目录：/tmp/q/work\n' +
          '- 关联项目：Project Alpha（project-alpha）。\n\n帮我看看 auth.ts',
      ),
    ).toBe('帮我看看 auth.ts');
    expect(
      stripQuickUserPromptEnvelope(
        '[Linked to project Project Alpha (project-alpha). Independent temporary session; do not create tasks/branches unless asked.]\n\nCheck routes',
      ),
    ).toBe('Check routes');

    expect(formatQuickExecError('zh', 'link', { code: 2, stderr: "invalid choice: 'link'", stdout: '' })).toContain(
      '请先升级 dudu',
    );
  });

  it('parses P2 Outbox 24h stale reminder events into top-level ReminderTimelineBlock without waking PM turns', () => {
    const blocks = timeline(
      [
        {
          at: '2026-12-05 10:00:00',
          at_ms: 1796482800000,
          type: 'reminder',
          by: 'harness',
          source: 'outbox',
          wake: false,
          event_key: 'outbox:project-alpha:oc-abc1234567',
          card: 'oc-abc1234567',
          topic: 'stale',
          priority: 'digest',
          title: '1 项搁置超过 24 小时',
          text: '- 排查缓存击穿 · 临时会话 · 搁置 26 小时',
          items: [
            {
              item: 'quick:q-stale-1',
              kind: 'quick_session',
              quick_id: 'q-stale-1',
              title: '排查缓存击穿',
              idle_h: 26,
              since_ms: 1796389200000,
            },
          ],
          actions: [
            { id: 'snooze', args: ['outbox', 'snooze', '--topic', 'stale', '--for', '1d'] },
            { id: 'mute_item', args: ['outbox', 'mute', '--item', '<item>'] },
          ],
        },
      ],
      [],
      { lang: 'zh', today: '2026-12-05' },
    );

    const reminders = blocks.filter((b) => b.kind === 'reminder');
    expect(reminders).toHaveLength(1);
    const rem = reminders[0];
    if (rem.kind === 'reminder') {
      expect(rem.cardId).toBe('oc-abc1234567');
      expect(rem.topic).toBe('stale');
      expect(rem.title).toBe('1 项搁置超过 24 小时');
      expect(rem.items).toHaveLength(1);
      expect(rem.items[0]).toMatchObject({
        item: 'quick:q-stale-1',
        kind: 'quick_session',
        quickId: 'q-stale-1',
        title: '排查缓存击穿',
        idleHours: 26,
      });
    }
  });

  it('reconciles live terminal state by label/name when session.json lost terminal, strictly scoped by machine', () => {
    const lostTermSession = makeQuick({
      id: 'q-20260101-lost',
      status: 'idle',
      terminal: '',
      pane: '',
      machine: '',
    });

    const resolved = resolveQuickLiveState(lostTermSession, [
      {
        address: 'dev/t1',
        name: 'quick-q-20260101-lost',
        labels: { quick: 'q-20260101-lost' },
        state: 'live',
        status: { state: 'working', app: 'agy' },
        cwd: '/remote/work',
        argv: [],
        created_ms: 1,
      },
      {
        address: 't88',
        name: 'quick-q-20260101-lost',
        labels: { quick: 'q-20260101-lost', 'dudu.role': 'quick' },
        state: 'live',
        status: { state: 'blocked', app: 'agy', kind: 'question' },
        cwd: '/tmp/synthetic/work',
        argv: [],
        created_ms: 2,
      },
    ]);

    expect(resolved.terminal).toBe('t88');
    expect(resolved.pane).toBe('hc:t88');
    expect(resolved.status).toBe('blocked');
    expect(resolved.isBlocked).toBe(true);
    expect(resolved.isBlockedQuestion).toBe(true);
    expect(quickStatusLabel('zh', resolved.status)).toBe('等待确认');
    expect(quickStatusLabel('en', 'working')).toBe('Running');

    const archived = resolveQuickLiveState(
      makeQuick({ id: 'q-20260101-lost', status: 'archived', archived_at: '2026-01-01 00:00:00' }),
      [
        {
          address: 't88',
          name: 'quick-q-20260101-lost',
          labels: { quick: 'q-20260101-lost' },
          state: 'live',
          status: { state: 'working', app: 'agy' },
          cwd: '/tmp/synthetic/work',
          argv: [],
          created_ms: 2,
        },
      ],
    );
    expect(archived.status).toBe('archived');
    expect(archived.hasLiveTerminal).toBe(false);
  });

  it('formats long or backend-clipped tool inputs with clean ellipsis and categorizes run_command/search_web', () => {
    const longCmd = `echo "${'x'.repeat(240)}"`;
    const formatted = formatQuickToolInput(longCmd, 120);
    expect(formatted.truncated).toBe(true);
    expect(formatted.preview.endsWith('…')).toBe(true);
    expect(formatted.preview.length).toBeLessThanOrEqual(121);

    // Unclosed quote/paren at ~230 chars simulates backend hard clip without ellipsis
    const clipped = `${'a'.repeat(215)} print(f"{item['id']`;
    const formattedClipped = formatQuickToolInput(clipped, 300);
    expect(formattedClipped.truncated).toBe(true);
    expect(formattedClipped.preview.endsWith('…')).toBe(true);

    const parsed = parseSessionTurns(
      [
        { type: 'user', text: 'Inspect system runtime' },
        { type: 'tool', id: 'c1', name: 'run_command', input: 'uname -a' },
        { type: 'tool', id: 'c2', name: 'search_web', input: 'synthetic query' },
      ],
      { lang: 'zh' },
    );
    expect(parsed).toHaveLength(2);
    const assistant = parsed[1];
    expect(assistant.role).toBe('assistant');
    if (assistant.role === 'assistant' && assistant.parts[0]?.kind === 'tools') {
      expect(assistant.parts[0].label).toContain('跑了 1 条命令');
      expect(assistant.parts[0].label).toContain('查了 1 次网页');
    }
  });

  it('extracts unanswered ask_question past trailing pending prompts, strips Recommended marker cleanly, and classifies agy question screens', () => {
    const turns = buildQuickDisplayTurns(
      {
        items: [
          { type: 'user', text: 'Install synthetic toolchain' },
          {
            type: 'tool',
            id: 'call-syn-q1',
            name: 'ask_question',
            output: '',
            questions: [
              {
                header: 'Question 1/1',
                question: 'Choose a synthetic package variant:',
                options: [
                  { label: '(Recommended) acme/pkg-alpha', description: 'Standard build' },
                  { label: 'acme/pkg-beta', description: 'Compact build' },
                ],
              },
            ],
          },
        ],
        prompts_pending: [
          { msg_id: 'm-pending-1', text: '1', ts_ms: 1795929120000 },
        ],
      },
      [],
      { lang: 'zh' },
    );

    // Tail turn is a pending user prompt ("1"), yet extractQuickQuestion MUST still locate the open ask_question!
    expect(turns[turns.length - 1].role).toBe('user');
    const extracted = extractQuickQuestion(makeQuick({ question: null }), null, turns);
    expect(extracted).not.toBeNull();
    expect(extracted?.tool).toBe('ask_question');
    expect(extracted?.options.map((o) => o.label)).toEqual(['acme/pkg-alpha', 'acme/pkg-beta']);
    expect(extracted?.options.map((o) => o.recommended)).toEqual([true, false]);

    // Recommended marker stripping & no false-positive option[0] recommendation
    expect(stripQuickRecommendedMarker('(Recommended) Alpha')).toEqual({
      label: 'Alpha',
      recommended: true,
    });
    const noRecQ = extractQuickQuestion(
      makeQuick({
        question: {
          tool: 'request_user_input',
          questions: [
            {
              header: 'Mode',
              question: 'Pick mode',
              options: [
                { label: 'Fast' },
                { label: '（推荐）Balanced' },
              ],
            },
          ],
        },
      }),
    );
    expect(noRecQ?.options.map((o) => o.recommended)).toEqual([false, true]);
    expect(noRecQ?.options[1].label).toBe('Balanced');

    // Committed transcript user message supersedes earlier unanswered question
    const committedAfter = parseSessionTurns(
      [
        {
          type: 'tool',
          id: 'call-old',
          name: 'ask_question',
          output: '',
          questions: [{ header: 'Old', question: 'Old Q?', options: [{ label: 'Opt 1' }] }],
        },
        { type: 'user', text: 'Moved on to next topic' },
      ],
      { lang: 'en' },
    );
    expect(extractQuickQuestion(makeQuick({ question: null }), null, committedAfter)).toBeNull();
    expect(isInlineQuickQuestionSuperseded(committedAfter, 0, 0)).toBe(true);

    // Fingerprint matches between screen pending_question and inline transcript turn
    const fpInline = quickQuestionFingerprint([
      {
        question: 'Choose a synthetic package variant:',
        options: [{ label: '(Recommended) acme/pkg-alpha' }, { label: 'acme/pkg-beta' }],
      },
    ]);
    const fpScreen = quickQuestionFingerprint([
      {
        question: 'Choose a synthetic package variant:',
        options: [{ label: 'acme/pkg-alpha' }, { label: 'acme/pkg-beta' }],
      },
    ]);
    expect(fpInline).toBe(fpScreen);

    // buildQuickQuestionCard builds canonical settled card with custom answeredSummary
    const settledCard = buildQuickQuestionCard(extracted!, {
      sessionId: 'q-syn-1',
      lang: 'zh',
      answered: true,
      answeredText: 'Custom write-in choice',
    });
    expect(settledCard.open).toBe(false);
    expect(settledCard.answered).toBe(true);
    expect(settledCard.answeredSummary).toBe('Custom write-in choice');
    expect(settledCard.recommendedIndex).toBe(0);

    // buildQuickTurnQuestionCard preserves multiSelect override from live screen
    const assistantTurn = turns.find((tr) => tr.role === 'assistant');
    expect(assistantTurn?.role).toBe('assistant');
    if (assistantTurn?.role === 'assistant') {
      const qPart = assistantTurn.parts.find((p) => p.kind === 'question');
      expect(qPart?.kind).toBe('question');
      if (qPart?.kind === 'question') {
        const turnCard = buildQuickTurnQuestionCard(qPart, {
          sessionId: 'q-syn-1',
          lang: 'en',
          multiSelectOverride: true,
        });
        expect(turnCard?.multiSelect).toBe(true);
        expect(turnCard?.open).toBe(true);
      }
    }

    // classifyPmDialog must classify agy Question 1/1 screen as 'question' (never 'permission' or 'unknown')
    const agyScreen = [
      'Question 1/1: Choose a synthetic package variant:',
      '',
      '> 1. (Recommended) acme/pkg-alpha',
      '  2. acme/pkg-beta',
      '  3. Write-in...',
      '',
      '  ↑/↓ Navigate · enter Select · esc Skip',
      'esc to cancel',
    ].join('\n');
    const classified = classifyPmDialog(
      {
        address: 't1',
        state: 'live',
        cwd: '/tmp/synth',
        argv: ['agy'],
        labels: {},
        created_ms: 1,
        status: { state: 'blocked', app: 'antigravity' },
      },
      agyScreen,
    );
    expect(classified?.kind).toBe('question');
  });

  it('resolveQuickPendingDelivery stops spinner/polling on exited or stale-idle prompts while preserving fresh in-flight delivery', () => {
    const nowMs = 1_796_000_200_000;
    const baseSession = makeQuick({
      id: 'q-syn-pend',
      status: 'idle',
      terminal: 't501',
      pane: 'hc:t501',
    });
    const makeTerm = (state: 'idle' | 'working' | 'blocked' | 'error') => ({
      address: 't501',
      name: 'quick-q-syn-pend',
      labels: { quick: 'q-syn-pend' },
      state: 'live' as const,
      status: { state, app: 'agy' },
      cwd: '/tmp/synth',
      argv: [],
      created_ms: nowMs - 120_000,
    });

    // 1. Exited/dead terminal (terminalsLoaded=true, no live terminal): NEVER pending or polling even with fresh prompt
    const exitedLiveState = resolveQuickLiveState(baseSession, []);
    const exitedRes = resolveQuickPendingDelivery({
      liveState: exitedLiveState,
      turnsResponse: {
        items: [{ type: 'user', text: 'hello', at_ms: nowMs - 30_000 }],
        prompts_pending: [{ msg_id: 'm-recent', text: '1', ts_ms: nowMs - 2_000 }],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(exitedRes.terminalExited).toBe(true);
    expect(exitedRes.pendingDelivery).toBe(false);
    expect(exitedRes.shouldPoll).toBe(false);
    expect(exitedRes.graceExpiresInMs).toBeNull();

    // 2. Exited terminal WHILE actively sending IPC -> temporarily shows pendingDelivery
    const exitedSending = resolveQuickPendingDelivery({
      liveState: exitedLiveState,
      sending: true,
      terminalsLoaded: true,
      nowMs,
    });
    expect(exitedSending.pendingDelivery).toBe(true);

    // 3. Live idle terminal with stale prompt (older than grace window) -> immediately stops
    const idleLiveState = resolveQuickLiveState(baseSession, [makeTerm('idle')]);
    const staleIdleRes = resolveQuickPendingDelivery({
      liveState: idleLiveState,
      turnsResponse: {
        items: [
          { type: 'user', text: 'hello', at_ms: nowMs - 120_000 },
          { type: 'text', text: 'done', at_ms: nowMs - 115_000 },
        ],
        prompts_pending: [{ msg_id: 'm-old', text: '1', ts_ms: nowMs - 45_000 }],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(staleIdleRes.pendingDelivery).toBe(false);
    expect(staleIdleRes.shouldPoll).toBe(false);
    expect(staleIdleRes.graceExpiresInMs).toBeNull();

    // 4. Live idle terminal with fresh prompt (<15s) BUT superseded by later transcript reply -> immediately stops
    const supersededIdleRes = resolveQuickPendingDelivery({
      liveState: idleLiveState,
      turnsResponse: {
        items: [
          { type: 'user', text: 'Question', at_ms: nowMs - 10_000 },
          { type: 'text', text: 'Reply after swallowed prompt', at_ms: nowMs - 2_000 },
        ],
        prompts_pending: [{ msg_id: 'm-swallowed', text: '1', ts_ms: nowMs - 5_000 }],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(supersededIdleRes.pendingDelivery).toBe(false);
    expect(supersededIdleRes.shouldPoll).toBe(false);

    // 5. Live idle terminal with already-reconciled enveloped prompt -> immediately stops
    const reconciledIdleRes = resolveQuickPendingDelivery({
      liveState: idleLiveState,
      turnsResponse: {
        items: [
          { type: 'user', text: '[from pm.py cmd #env_abc] hi', at_ms: nowMs - 3_000 },
        ],
        prompts_pending: [{ msg_id: 'm-env', text: 'hi', ts_ms: nowMs - 3_500 }],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(reconciledIdleRes.pendingDelivery).toBe(false);
    expect(reconciledIdleRes.shouldPoll).toBe(false);

    // 6. Live idle terminal with fresh (<15s) unreconciled prompt and NO later reply -> stays in pendingDelivery with grace timer
    const freshIdleRes = resolveQuickPendingDelivery({
      liveState: idleLiveState,
      turnsResponse: {
        items: [
          { type: 'user', text: 'prev', at_ms: nowMs - 60_000 },
          { type: 'text', text: 'prev reply', at_ms: nowMs - 55_000 },
        ],
        prompts_pending: [{ msg_id: 'm-fresh', text: 'new question', ts_ms: nowMs - 4_000 }],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(freshIdleRes.pendingDelivery).toBe(true);
    expect(freshIdleRes.shouldPoll).toBe(true);
    expect(freshIdleRes.graceExpiresInMs).toBe(QUICK_IDLE_PENDING_GRACE_MS - 4_000);

    // 7. Exact grace boundary -> expires cleanly
    const expiredBoundaryRes = resolveQuickPendingDelivery({
      liveState: idleLiveState,
      turnsResponse: {
        items: [],
        prompts_pending: [
          { msg_id: 'm-fresh', text: 'new question', ts_ms: nowMs - QUICK_IDLE_PENDING_GRACE_MS },
        ],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(expiredBoundaryRes.pendingDelivery).toBe(false);
    expect(expiredBoundaryRes.shouldPoll).toBe(false);
    expect(expiredBoundaryRes.graceExpiresInMs).toBeNull();

    // 8. Live working & blocked terminals -> normal polling preserved; error & archived -> stopped
    const workingRes = resolveQuickPendingDelivery({
      liveState: resolveQuickLiveState(baseSession, [makeTerm('working')]),
      terminalsLoaded: true,
      nowMs,
    });
    expect(workingRes.shouldPoll).toBe(true);

    const blockedRes = resolveQuickPendingDelivery({
      liveState: resolveQuickLiveState(baseSession, [makeTerm('blocked')]),
      turnsResponse: {
        items: [],
        prompts_pending: [{ msg_id: 'm-blk', text: '1', ts_ms: nowMs - 2_000 }],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(blockedRes.pendingDelivery).toBe(false);
    expect(blockedRes.shouldPoll).toBe(true);

    const errorRes = resolveQuickPendingDelivery({
      liveState: resolveQuickLiveState(baseSession, [makeTerm('error')]),
      turnsResponse: {
        items: [],
        prompts_pending: [{ msg_id: 'm-err', text: 'retry', ts_ms: nowMs - 1_000 }],
      },
      terminalsLoaded: true,
      nowMs,
    });
    expect(errorRes.pendingDelivery).toBe(false);
    expect(errorRes.shouldPoll).toBe(false);
  });

  it('parses step indices, isolates sequential multi-question keys, and prefers fresh live screen steps over stale session.question', () => {
    expect(parseQuickQuestionStep('Question 2/3')).toEqual({
      step: 2,
      totalSteps: 3,
      questionIndex: 1,
    });
    expect(parseQuickQuestionStep('问题 3/3')).toEqual({
      step: 3,
      totalSteps: 3,
      questionIndex: 2,
    });
    expect(parseQuickQuestionStep('Step 1 of 4')).toEqual({
      step: 1,
      totalSteps: 4,
      questionIndex: 0,
    });
    expect(parseQuickQuestionStep('Choose layout')).toBeNull();

    // Sequential steps with identical text & options MUST still yield distinct keys and 0-based questionIndex
    const step1 = extractQuickQuestion(makeQuick({ question: null }), {
      items: [],
      pending_question: {
        tool: 'ask_question',
        source: 'screen',
        input: {
          questions: [
            {
              header: 'Question 1/3',
              question: 'Confirm choice?',
              options: [{ label: 'Yes' }, { label: 'No' }],
            },
          ],
        },
      },
    });
    const step2 = extractQuickQuestion(makeQuick({ question: null }), {
      items: [],
      pending_question: {
        tool: 'ask_question',
        source: 'screen',
        input: {
          questions: [
            {
              header: 'Question 2/3',
              question: 'Confirm choice?',
              options: [{ label: 'Yes' }, { label: 'No' }],
            },
          ],
        },
      },
    });
    expect(step1).not.toBeNull();
    expect(step2).not.toBeNull();
    expect(step1!.key).not.toBe(step2!.key);
    expect(step1!.questionIndex).toBe(0);
    expect(step2!.questionIndex).toBe(1);

    const card2 = buildQuickQuestionCard(step2!, { sessionId: 'q-step', lang: 'zh' });
    expect(card2.questionIndex).toBe(1);
    expect(resolveQuestionStepIndex(card2, 0)).toBe(1);

    // Live screen pending_question (Question 2/3) MUST take precedence over stale single-step session.question (Question 1/3)
    const liveOverStale = extractQuickQuestion(
      makeQuick({
        question: {
          tool: 'ask_question',
          questions: [
            {
              header: 'Question 1/3',
              question: 'Stale step 1?',
              options: [{ label: 'Old A' }],
            },
          ],
        },
      }),
      {
        items: [],
        pending_question: {
          tool: 'ask_question',
          source: 'screen',
          input: {
            questions: [
              {
                header: 'Question 2/3',
                question: 'Fresh step 2?',
                questionIndex: 1,
                step: 2,
                totalSteps: 3,
                options: [{ label: 'New A', recommended: true }, { label: 'New B' }],
              },
            ],
          },
        },
      },
    );
    expect(liveOverStale?.header).toBe('Question 2/3');
    expect(liveOverStale?.question).toBe('Fresh step 2?');
    expect(liveOverStale?.questionIndex).toBe(1);
  });

  it('persists and clamps Quick side-panel width, handles narrow overlay layout, and classifies Markdown/code/sandbox paths', () => {
    const storeMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v);
      },
    };

    expect(readQuickSidePanelWidth(fakeStorage)).toBe(QUICK_SIDE_PANEL_DEFAULT_PX);
    expect(saveQuickSidePanelWidth(540, fakeStorage)).toBe(540);
    expect(storeMap.get(QUICK_SIDE_PANEL_WIDTH_KEY)).toBe('540');
    expect(readQuickSidePanelWidth(fakeStorage)).toBe(540);
    // Clamps below minimum
    expect(saveQuickSidePanelWidth(120, fakeStorage)).toBe(QUICK_SIDE_PANEL_MIN_PX);

    const wideLayout = resolveQuickSidePanelLayout(1440, 520);
    expect(wideLayout.isOverlay).toBe(false);
    expect(wideLayout.width).toBe(520);
    expect(wideLayout.maxWidth).toBeLessThanOrEqual(1440 - 360);

    const narrowLayout = resolveQuickSidePanelLayout(640, 520);
    expect(narrowLayout.isOverlay).toBe(true);
    expect(narrowLayout.width).toBeLessThanOrEqual(616);

    expect(isQuickMarkdownFile('pm-review-flywheel.md')).toBe(true);
    expect(isQuickMarkdownFile('/tmp/synthetic/README.MARKDOWN')).toBe(true);
    expect(isQuickMarkdownFile('/tmp/synthetic/review.py')).toBe(false);

    expect(quickCodeLanguageLabel('review.py')).toBe('python');
    expect(quickCodeLanguageLabel('QuickSideWorkbench.tsx')).toBe('tsx');
    expect(quickCodeLanguageLabel('Makefile')).toBe('makefile');
    expect(quickCodeLanguageLabel('cache_savings_7d.csv')).toBe('csv');

    expect(
      resolveQuickSandboxRelativePath(
        '/Users/demo/.dudu/quick/q-1/work/pm-review-flywheel.md',
        '/Users/demo/.dudu/quick/q-1/work',
      ),
    ).toBe('pm-review-flywheel.md');
    expect(
      resolveQuickSandboxRelativePath(
        '~/.dudu/quick/q-1/work/sub/notes.md',
        '/Users/demo/.dudu/quick/q-1/work',
      ),
    ).toBe('sub/notes.md');
    expect(
      resolveQuickSandboxRelativePath(
        '/Users/demo/repos/sample/review.py',
        '/Users/demo/.dudu/quick/q-1/work',
      ),
    ).toBeNull();
  });

  it('splits [Attachments], 【附件】, and trailing paths from quick user turns and reconciles optimistic/pending/transcript attachments without duplicates', () => {
    const enSplit = splitQuickUserAttachments(
      'Check this UI bug\n\n[Attachments]\n- /tmp/synthetic-ledger/quick/q-1/attachments/screen-1.png\n- /tmp/synthetic-ledger/quick/q-1/attachments/trace.log',
    );
    expect(enSplit.text).toBe('Check this UI bug');
    expect(enSplit.files).toEqual([
      '/tmp/synthetic-ledger/quick/q-1/attachments/screen-1.png',
      '/tmp/synthetic-ledger/quick/q-1/attachments/trace.log',
    ]);

    const zhSplit = splitQuickUserAttachments(
      '看看这张截图\n\n【附件】\n- /tmp/synthetic-ledger/quick/q-1/attachments/shot.webp\n- C:\\Users\\demo\\shot.png',
    );
    expect(zhSplit.text).toBe('看看这张截图');
    expect(zhSplit.files).toEqual([
      '/tmp/synthetic-ledger/quick/q-1/attachments/shot.webp',
      'C:\\Users\\demo\\shot.png',
    ]);

    const legacySplit = splitQuickUserAttachments(
      'Compare screenshot\n\n/tmp/synthetic-ledger/tmp/attachments/clip.png',
    );
    expect(legacySplit.text).toBe('Compare screenshot');
    expect(legacySplit.files).toEqual(['/tmp/synthetic-ledger/tmp/attachments/clip.png']);

    expect(quickAttachmentPlaceholderText('zh')).toBe('请查看附件');
    expect(quickAttachmentPlaceholderText('en')).toBe('Please see attached');

    // Optimistic turn with image attachment before backend transcript catches up
    const opt = [
      {
        msgId: 'ui-att-1',
        text: '请查看这张报错图',
        tsMs: 1_796_000_000_000,
        priorSameTextCount: 0,
        attachments: [
          { name: 'err.png', path: '/tmp/synthetic-ledger/tmp/attachments/err.png' },
        ],
      },
    ];
    const optTurns = buildQuickDisplayTurns(
      { quick_id: 'q-att', items: [], prompts_pending: [] },
      opt,
      { lang: 'zh' },
    );
    expect(optTurns).toHaveLength(1);
    expect(optTurns[0].role).toBe('user');
    if (optTurns[0].role === 'user') {
      expect(optTurns[0].text).toBe('请查看这张报错图');
      expect(optTurns[0].files).toEqual(['/tmp/synthetic-ledger/tmp/attachments/err.png']);
    }

    // Backend prompts_pending carries attachments -> reconciles optimistic without duplicating
    const pendingRes = {
      quick_id: 'q-att',
      items: [],
      prompts_pending: [
        {
          id: 'p-1',
          msg_id: 'ui-att-1',
          text: '请查看这张报错图',
          at: '2026-12-07 10:00:00',
          attachments: [
            { name: 'err.png', path: '/tmp/synthetic-ledger/quick/q-att/attachments/err.png' },
          ],
        },
      ],
    };
    const pendingTurns = buildQuickDisplayTurns(pendingRes, opt, { lang: 'zh' });
    expect(pendingTurns).toHaveLength(1);
    expect(pruneReconciledOptimisticPrompts(pendingRes, opt, { lang: 'zh' })).toEqual([]);
    if (pendingTurns[0].role === 'user') {
      expect(pendingTurns[0].files).toEqual([
        '/tmp/synthetic-ledger/quick/q-att/attachments/err.png',
      ]);
    }

    // Backend transcript lands with pm.py envelope + [Attachments] block -> reconciles both optimistic & pending
    const landedRes = {
      quick_id: 'q-att',
      items: [
        {
          type: 'user' as const,
          text: '[from pm.py quick #env_att1]\n请查看这张报错图\n\n[Attachments]\n- /tmp/synthetic-ledger/quick/q-att/attachments/err.png',
          at: '2026-12-07 10:00:02',
        },
      ],
      prompts_pending: pendingRes.prompts_pending,
    };
    const landedTurns = buildQuickDisplayTurns(landedRes, opt, { lang: 'zh' });
    expect(landedTurns).toHaveLength(1);
    expect(pruneReconciledOptimisticPrompts(landedRes, opt, { lang: 'zh' })).toEqual([]);
    if (landedTurns[0].role === 'user') {
      expect(landedTurns[0].text).toBe('请查看这张报错图');
      expect(landedTurns[0].files).toEqual([
        '/tmp/synthetic-ledger/quick/q-att/attachments/err.png',
      ]);
    }
  });

  it('detects when a network-failed quick prompt actually landed in turnsResponse', () => {
    const sentAt = Date.parse('2026-12-07T10:10:00.000Z');
    const failedPrompt = {
      msgId: 'u-quick-fail-1',
      text: 'Check status',
      tsMs: sentAt,
      priorSameTextCount: 0,
    };

    // Truly unsent: empty turns -> false
    expect(isQuickPromptInTurns({ quick_id: 'q-1', items: [] }, failedPrompt, { lang: 'en' })).toBe(false);

    // Landed by msg_id -> true
    expect(
      isQuickPromptInTurns(
        {
          quick_id: 'q-1',
          items: [{ type: 'user', msg_id: 'u-quick-fail-1', text: 'Check status', at_ms: sentAt + 800 }],
        },
        failedPrompt,
        { lang: 'en' },
      ),
    ).toBe(true);

    // Landed without msg_id -> matched by normalized text + timestamp
    expect(
      isQuickPromptInTurns(
        {
          quick_id: 'q-1',
          items: [{ type: 'user', text: 'Check status', at_ms: sentAt + 1_200 }],
        },
        failedPrompt,
        { lang: 'en' },
      ),
    ).toBe(true);
  });
});
