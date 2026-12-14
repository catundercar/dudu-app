// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, PmStatePayload, TaskRecord } from '../../../bridge/types';
import {
  parseTaskDeps,
  parseTaskSteps,
  type QuestionCardPart,
} from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { MarkdownContent as ConversationMarkdown } from '../../conversation/MarkdownContent';
import { MarkdownContent as SplitMarkdown } from '../../split/MarkdownContent';
import {
  AgentBadge,
  DepsCard,
  MarkdownContent,
  normalizeAgentKind,
  QuestionCard,
  StepsCard,
  ThreadMetaRow,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

function createPm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-orbit',
    slug: 'orbit',
    project: 'orbit',
    repo: '/tmp/orbit',
    status: 'idle',
    ...overrides,
  };
}

function createTasks(): TaskRecord[] {
  return [
    {
      id: 'dep-core',
      number: 10,
      pm: 'pm-orbit',
      title: 'Setup core tokens',
      status: 'merged',
    },
    {
      id: 'ui-phase',
      number: 15,
      pm: 'pm-orbit',
      title: 'Implement UI primitives',
      status: 'in_progress',
      depends_on: ['dep-core', 'dep-pending'],
      worker: { kind: 'agy', model: 'neon', effort: 'high' },
      steps: [
        { text: 'Build ui primitives', done: true, commit: 'abcdef123456' },
        { text: 'Implement MarkdownContent merge', status: 'doing' },
        { text: 'Verify checks', status: 'todo' },
      ],
      subplan: '[x] Compare conversation and split; [>] Unify implementation',
    },
    {
      id: 'dep-pending',
      number: 11,
      pm: 'pm-orbit',
      title: 'Sync shared contracts',
      status: 'in_progress',
    },
  ];
}

function createQuestion(overrides: Partial<QuestionCardPart> = {}): QuestionCardPart {
  return {
    kind: 'question',
    key: 'q-auth-1',
    task: 'auth-flow',
    title: 'Auth token rotation',
    numTag: '#12',
    text: 'Which signing algorithm should we adopt?',
    options: ['Use Ed25519', 'Keep HMAC-SHA256'],
    optionNotes: ['Asymmetric edge verification', 'Simpler shared secret'],
    notes: ['Asymmetric edge verification', 'Simpler shared secret'],
    recommended: true,
    recommendedIndex: 0,
    open: true,
    answered: false,
    handledByPm: false,
    chosen: -1,
    links: [],
    at: '2026-11-29 10:00:00',
    ...overrides,
  };
}

describe('src/components/shared business components & merged MarkdownContent', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.restoreAllMocks();
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it('AgentBadge normalizes Claude / Codex / pi / agy kinds and renders escalation & advisor info', () => {
    expect(normalizeAgentKind('claude')).toBe('claude');
    expect(normalizeAgentKind('claude-opus-4-6')).toBe('claude');
    expect(normalizeAgentKind('codex')).toBe('codex');
    expect(normalizeAgentKind('pi')).toBe('pi');
    expect(normalizeAgentKind('agy')).toBe('agy');
    expect(normalizeAgentKind('agy --flag --model opus-synthetic')).toBe('agy');
    expect(normalizeAgentKind('/usr/local/bin/claude --flag --model gemini-synthetic')).toBe('claude');
    expect(normalizeAgentKind('C:\\Tools\\codex.exe --flag')).toBe('codex');
    expect(normalizeAgentKind('unknown-cli')).toBe('generic');
    expect(normalizeAgentKind('unknown-cli --model agy')).toBe('generic');

    act(() => {
      root = createRoot(container);
      root.render(
        <div>
          <AgentBadge
            task={{
              id: 't1',
              worker: { kind: 'claude', model: 'claude-opus-4-6', effort: 'high', advisor: 'claude-sonnet-4' },
              escalated: 1,
            }}
            data-testid="agent-claude"
          />
          <AgentBadge kind="codex" data-testid="agent-codex" />
          <AgentBadge kind="pi" data-testid="agent-pi" />
          <AgentBadge task={{ id: 't2', worker: { kind: 'agy', model: 'neon' } }} data-testid="agent-agy" />
        </div>,
      );
    });

    const claudeEl = container.querySelector('[data-testid="agent-claude"]') as HTMLElement;
    expect(claudeEl.dataset.agentKind).toBe('claude');
    expect(claudeEl.textContent).toContain('Opus 4.6');
    expect(claudeEl.textContent).toContain('+Sonnet');

    const codexEl = container.querySelector('[data-testid="agent-codex"]') as HTMLElement;
    expect(codexEl.dataset.agentKind).toBe('codex');
    expect(codexEl.textContent).toContain('Codex');

    const piEl = container.querySelector('[data-testid="agent-pi"]') as HTMLElement;
    expect(piEl.dataset.agentKind).toBe('pi');

    const agyEl = container.querySelector('[data-testid="agent-agy"]') as HTMLElement;
    expect(agyEl.dataset.agentKind).toBe('agy');
  });

  it('StepsCard renders desktop card, inline progress, collapsible card, and mobile substep toggles', () => {
    const tasks = createTasks();
    const steps = parseTaskSteps(tasks[1], 'en');
    const onToggleSubstep = vi.fn();

    act(() => {
      root = createRoot(container);
      root.render(
        <div>
          <StepsCard steps={steps} lang="en" variant="desktop" collapsible />
          <StepsCard steps={steps} lang="en" mode="inline" />
          <StepsCard
            steps={steps}
            lang="en"
            variant="mobile"
            collapsibleSubsteps
            onToggleSubstep={onToggleSubstep}
            justCompletedSteps={{ 's:0': true }}
            testIdPrefix="mobile"
          />
        </div>,
      );
    });

    expect(container.textContent).toContain('Build ui primitives');
    expect(container.textContent).toContain('abcdef1');
    expect(container.textContent).toContain('Implement MarkdownContent merge');
    expect(container.textContent).toContain('Unify implementation');

    const mobileDone0 = container.querySelector('[data-testid="mobile-step-done-0"]') as HTMLElement;
    expect(mobileDone0?.dataset.justCompleted).toBe('true');

    const mobileToggle1 = container.querySelector('[data-testid="mobile-step-toggle-1"]') as HTMLButtonElement;
    expect(mobileToggle1).toBeTruthy();
    mobileToggle1.click();
    expect(onToggleSubstep).toHaveBeenCalledWith(1);
  });

  it('DepsCard renders dependency chips, met/waiting states, and fires onJumpToTask on click', () => {
    const tasks = createTasks();
    const deps = parseTaskDeps(tasks[1], tasks, []);
    const onJump = vi.fn();

    act(() => {
      root = createRoot(container);
      root.render(
        <div>
          <DepsCard deps={deps} lang="en" onJumpToTask={onJump} />
          <DepsCard deps={deps} lang="en" mode="inline" />
        </div>,
      );
    });

    const card = container.querySelector('[data-testid="deps-card"]') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.textContent).toContain('#10');
    expect(card.textContent).toContain('Setup core tokens');
    expect(card.textContent).toContain('#11');

    const buttons = Array.from(card.querySelectorAll('button')) as HTMLButtonElement[];
    expect(buttons.length).toBe(2);
    buttons[0].click();
    expect(onJump).toHaveBeenCalledWith('dep-core');
  });

  it('ThreadMetaRow combines task number, StatusPill, branch, AgentBadge, and parent link', () => {
    const tasks = createTasks();
    const onOpenParent = vi.fn();

    act(() => {
      root = createRoot(container);
      root.render(
        <ThreadMetaRow
          taskNumber={15}
          status="in_progress"
          branch="feat/ui-system-phase3a"
          task={tasks[1]}
          contextLabel="64k"
          updatedLabel="2m"
          parent={{ task: 'dep-core', number: 10, title: 'Setup core tokens' }}
          onOpenParent={onOpenParent}
          lang="en"
        />,
      );
    });

    const row = container.querySelector('[data-testid="thread-meta-row"]') as HTMLElement;
    expect(row.textContent).toContain('#15');
    expect(row.textContent).toContain('Working');
    expect(row.textContent).toContain('feat/ui-system-phase3a');
    expect(row.textContent).toContain('64k');
    expect(row.textContent).toContain('2m');

    const parentBtn = row.querySelector('button') as HTMLButtonElement;
    parentBtn.click();
    expect(onOpenParent).toHaveBeenCalledWith('dep-core');
  });

  it('QuestionCard supports both Desktop and Mobile variants, option selection, optimistic settle, and custom answer', async () => {
    const pm = createPm();
    const tasks = createTasks();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [pm],
      tasks,
      events: [],
    });

    const onSelect = vi.fn();
    const onCustom = vi.fn();
    const onOpenThread = vi.fn();
    const q = createQuestion();

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <QuestionCard
            question={q}
            pm={pm}
            tasks={tasks}
            lang="en"
            variant="desktop"
            onSelectOption={onSelect}
            onStartCustomAnswer={onCustom}
            onOpenThread={onOpenThread}
          />
          <QuestionCard
            question={q}
            pm={pm}
            tasks={tasks}
            lang="en"
            variant="mobile"
            optimisticChosen={0}
            onSelectOption={onSelect}
            onStartCustomAnswer={onCustom}
            onOpenThread={onOpenThread}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const desktopOptA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    expect(desktopOptA).toBeTruthy();
    expect(desktopOptA.disabled).toBe(false);
    desktopOptA.click();
    expect(onSelect).toHaveBeenCalledWith(q, 'Use Ed25519', 0);

    // Mobile card with optimisticChosen=0 is immediately settled & disabled
    const mobileCard = container.querySelector('[data-testid="mobile-question-card-auth-flow"]') as HTMLElement;
    expect(mobileCard).toBeTruthy();
    expect(mobileCard.querySelector('[data-testid="question-status-auth-flow"]')?.textContent).toBe('Answered');
    const mobileOptA = mobileCard.querySelector('[data-testid="mobile-question-opt-A"]') as HTMLButtonElement;
    expect(mobileOptA.disabled).toBe(true);
  });

  it('QuestionCard separates context vs core prompt, shows action cues, and renders prominent freeform trigger when no options exist', async () => {
    const pm = createPm();
    const tasks = createTasks();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'zh',
      pms: [pm],
      tasks,
      events: [],
    });

    const onSelect = vi.fn();
    const onCustom = vi.fn();

    const withOptions = createQuestion({
      key: 'q-hierarchy',
      title: '确认发布范围',
      text: '核对发现本机配置与远端默认策略存在差异，同时影响桌面与移动端。请确认本轮发布范围：',
      options: ['仅发布本机桌面端', '同步发布桌面与移动端'],
      optionNotes: ['变更面最小，零网络暴露', '双端一致但需额外联调'],
      recommended: true,
      recommendedIndex: 1,
    });

    const freeformOnly = createQuestion({
      key: 'q-freeform',
      task: 'freeform-task',
      title: '填写自定义域名',
      text: '当前未配置预览回调地址，自动构建无法生成邀请链接。请输入需要绑定的测试域名：',
      options: [],
      optionNotes: [],
      recommended: false,
      recommendedIndex: -1,
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <QuestionCard
            question={withOptions}
            pm={pm}
            tasks={tasks}
            lang="zh"
            variant="desktop"
            testId="desktop-options-card"
            onSelectOption={onSelect}
            onStartCustomAnswer={onCustom}
          />
          <QuestionCard
            question={freeformOnly}
            pm={pm}
            tasks={tasks}
            lang="zh"
            variant="desktop"
            testId="desktop-freeform-card"
            onSelectOption={onSelect}
            onStartCustomAnswer={onCustom}
          />
          <QuestionCard
            question={freeformOnly}
            pm={pm}
            tasks={tasks}
            lang="en"
            variant="mobile"
            testId="mobile-freeform-card"
            onSelectOption={onSelect}
            onStartCustomAnswer={onCustom}
          />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const optCard = container.querySelector('[data-testid="desktop-options-card"]') as HTMLElement;
    expect(optCard.querySelector('[data-testid="question-context"]')?.textContent).toContain('核对发现本机配置');
    expect(optCard.querySelector('[data-testid="question-prompt"]')?.textContent).toContain('请确认本轮发布范围：');
    expect(optCard.querySelector('[data-testid="question-action-cue"]')?.textContent).toBe('请选择一项');
    // Recommended badge lands on Option B (recommendedIndex = 1)
    expect(optCard.querySelector('[data-testid="question-opt-B"]')?.textContent).toContain('推荐');
    expect(optCard.querySelector('[data-testid="question-opt-A"]')?.textContent).not.toContain('推荐');

    // Freeform desktop card shows prominent input-styled trigger + reply cue
    const deskFree = container.querySelector('[data-testid="desktop-freeform-card"]') as HTMLElement;
    expect(deskFree.querySelector('[data-testid="question-action-cue"]')?.textContent).toBe('需要你的回复');
    const deskTrigger = deskFree.querySelector('[data-testid="question-freeform-trigger"]') as HTMLButtonElement;
    expect(deskTrigger).toBeTruthy();
    expect(deskTrigger.textContent).toContain('用自己的话回答');
    expect(deskTrigger.textContent).toContain('去回复');
    deskTrigger.click();
    expect(onCustom).toHaveBeenCalledWith(freeformOnly);

    // Freeform mobile card shows English prompt + prominent freeform trigger
    const mobFree = container.querySelector('[data-testid="mobile-freeform-card"]') as HTMLElement;
    expect(mobFree.querySelector('[data-testid="mobile-question-action-cue"]')?.textContent).toBe('Your reply');
    const mobTrigger = mobFree.querySelector('[data-testid="mobile-question-freeform-trigger"]') as HTMLButtonElement;
    expect(mobTrigger).toBeTruthy();
    expect(mobTrigger.textContent).toContain('Answer in your own words');
    expect(mobTrigger.textContent).toContain('Reply');
  });

  it('merged MarkdownContent supports code copy, thread/doc/relative links, heading anchor scroll, local images, quoteContext, and legacy re-exports', async () => {
    const pm = createPm();
    const tasks = createTasks();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [pm],
      tasks,
      events: [],
    });
    const openSystemSpy = vi.spyOn(tauriBridge, 'openInSystem').mockResolvedValue();
    const readImgSpy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      dataBase64: 'iVBORw0KGgo=',
      mime: 'image/png',
      bytes: 8,
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const onJumpToEvent = vi.fn();
    const onAddQuote = vi.fn();

    const md = [
      '# Architecture Overview',
      '',
      'See [Overview](#architecture-overview), #15, [Quote Jump](quote:evt-42), [Relative Doc](./guide.md), and [External](https://example.com).',
      '',
      'Agent [Wren](hc:t447) and hc:t448',
      '',
      '![Diagram](./assets/arch.png)',
      '',
      '```ts',
      'export const ok = true;',
      '```',
    ].join('\n');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MarkdownContent
            markdown={md}
            pm={pm}
            tasks={tasks}
            lang="en"
            baseRoot="docs"
            baseDir="design"
            onJumpToEvent={onJumpToEvent}
            quoteContext={{
              eventKey: 'pm-1',
              rawMarkdown: md,
              author: 'PM',
              onAddQuote,
            }}
          />
          <ConversationMarkdown markdown={'Line1\nLine2'} pm={pm} tasks={tasks} lang="en" />
          <SplitMarkdown markdown={'DocLine1\nDocLine2'} pm={pm} tasks={tasks} lang="en" />
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Heading anchor id + smooth scroll
    const heading = container.querySelector('h1[id="architecture-overview"]') as HTMLElement;
    expect(heading).toBeTruthy();
    const scrollIntoView = vi.fn();
    heading.scrollIntoView = scrollIntoView;
    const anchorLink = container.querySelector('a[href="#architecture-overview"]') as HTMLAnchorElement;
    anchorLink.click();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // 2. Bare #15 thread button
    const bareBtn = container.querySelector('button.md-bare-thread') as HTMLButtonElement;
    expect(bareBtn?.textContent).toBe('#15');

    expect(container.querySelector('span[title="hc:t447"]')?.textContent).toBe('Wren');
    expect(container.querySelector('a[href^="hc:"]')).toBeNull();
    expect(container.textContent).toContain('hc:t448');

    // 3. Quote jump link
    const quoteLink = container.querySelector('a[href="quote:evt-42"]') as HTMLAnchorElement;
    quoteLink.click();
    expect(onJumpToEvent).toHaveBeenCalledWith('evt-42');

    // 4. External link calls openInSystem
    const extLink = container.querySelector('a[href="https://example.com"]') as HTMLAnchorElement;
    extLink.click();
    expect(openSystemSpy).toHaveBeenCalledWith('https://example.com');

    // 5. Relative doc image resolved against baseRoot="docs" + baseDir="design"
    expect(readImgSpy).toHaveBeenCalledWith(
      '/tmp/dudu-test/projects/orbit/docs/design/assets/arch.png',
      null,
    );

    // 6. CodeBlock copy button copies code and flips label to Copied ✓
    const copyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy'),
    ) as HTMLButtonElement;
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('export const ok = true;');
    expect(copyBtn.textContent).toContain('Copied');

    // 7. Paragraph quote button present for multi-block markdown with quoteContext
    const paraQuoteBtn = container.querySelector('[data-testid="para-quote-btn-0"]') as HTMLButtonElement;
    expect(paraQuoteBtn).toBeTruthy();
    paraQuoteBtn.click();
    expect(onAddQuote).toHaveBeenCalledTimes(1);

    // 8. ConversationMarkdown keeps breaks=true (<br>), SplitMarkdown keeps breaks=false (no <br>)
    const brs = container.querySelectorAll('br');
    expect(brs.length).toBe(1);
  });

  it('renders sanitized HTML (<details>, <table>, <img>) in document/split mode, blocks XSS, keeps raw HTML escaped in chat mode, and preserves h5/h6 headings', async () => {
    const pm = createPm();
    const tasks = createTasks();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-test',
      lang: 'en',
      pms: [pm],
      tasks,
      events: [],
    });
    const readImgSpy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      dataBase64: 'iVBORw0KGgo=',
      mime: 'image/png',
      bytes: 8,
    });

    const docMd = [
      '##### Level Five Heading',
      '',
      '###### Level Six Heading',
      '',
      '<details>',
      '<summary>Expandable Spec</summary>',
      '',
      '**Inner Markdown** content',
      '',
      '</details>',
      '',
      '<div onclick="alert(1)"><script>window.__xss = 1;</script><a href="javascript:alert(2)">Bad Link</a><img src="./assets/raw.png" alt="Raw Img" /></div>',
    ].join('\n');

    const chatMd = [
      '<details><summary>Chat Raw HTML</summary><script>alert(1)</script></details>',
    ].join('\n');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <div data-testid="doc-mode">
            <MarkdownContent
              markdown={docMd}
              pm={pm}
              tasks={tasks}
              lang="en"
              baseRoot="docs"
              baseDir="design"
            />
          </div>
          <div data-testid="split-compat">
            <SplitMarkdown
              markdown={'<details><summary>Split Compat</summary><p>Visible</p></details>'}
              pm={pm}
              tasks={tasks}
              lang="en"
            />
          </div>
          <div data-testid="chat-mode">
            <ConversationMarkdown markdown={chatMd} pm={pm} tasks={tasks} lang="en" />
          </div>
        </AppProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const docHost = container.querySelector('[data-testid="doc-mode"]') as HTMLElement;

    // 1. h5 and h6 headings preserved with slug ids (not flattened to h4)
    const h5 = docHost.querySelector('h5') as HTMLElement;
    const h6 = docHost.querySelector('h6') as HTMLElement;
    expect(h5).toBeTruthy();
    expect(h5.id).toBe('level-five-heading');
    expect(h5.textContent).toBe('Level Five Heading');
    expect(h6).toBeTruthy();
    expect(h6.id).toBe('level-six-heading');
    expect(h6.textContent).toBe('Level Six Heading');
    expect(docHost.querySelector('h4')).toBeNull();

    // 2. Document mode renders real <details>/<summary> with inner Markdown preserved
    const details = docHost.querySelector('details') as HTMLElement;
    expect(details).toBeTruthy();
    expect(details.querySelector('summary')?.textContent).toBe('Expandable Spec');
    expect(details.querySelector('strong')?.textContent).toBe('Inner Markdown');

    // 3. XSS payloads stripped/neutralized (<script> removed, onclick removed, javascript: href -> #)
    expect(docHost.querySelector('script')).toBeNull();
    expect(docHost.innerHTML).not.toContain('onclick');
    const badLink = Array.from(docHost.querySelectorAll('a')).find(
      (a) => a.textContent === 'Bad Link',
    ) as HTMLAnchorElement;
    expect(badLink).toBeTruthy();
    expect(badLink.getAttribute('href')).toBe('#');

    // 4. Local HTML <img> hydrated against baseRoot/baseDir
    expect(readImgSpy).toHaveBeenCalledWith(
      '/tmp/dudu-test/projects/orbit/docs/design/assets/raw.png',
      null,
    );

    // 5. SplitMarkdown compatibility wrapper defaults allowHtml=true even without baseRoot/baseDir
    const splitHost = container.querySelector('[data-testid="split-compat"]') as HTMLElement;
    expect(splitHost.querySelector('details')).toBeTruthy();
    expect(splitHost.querySelector('summary')?.textContent).toBe('Split Compat');

    // 6. Chat mode keeps raw HTML strictly escaped inside <pre><code>
    const chatHost = container.querySelector('[data-testid="chat-mode"]') as HTMLElement;
    expect(chatHost.querySelector('details')).toBeNull();
    expect(chatHost.querySelector('script')).toBeNull();
    expect(chatHost.querySelector('pre code')?.textContent).toContain('<details>');
  });

  it('propagates STATUS_META.blocked config changes through the shared layer to StatusPill and Desktop + Mobile consumers (QuestionCard & ThreadMetaRow)', async () => {
    vi.resetModules();
    vi.doMock('../../../shared/tokens/status.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../shared/tokens/status.js')>();
      const patchedBlocked = Object.freeze({
        ...actual.STATUS_META.blocked,
        colorRole: 'accent' as const,
        dot: 'ring' as const,
        pulse: true,
        labels: Object.freeze({ en: 'Decision Needed', zh: '待你拍板' }),
      });
      const patchedMeta = Object.freeze({
        ...actual.STATUS_META,
        blocked: patchedBlocked,
      });
      return {
        ...actual,
        STATUS_META: patchedMeta,
        getStatusMeta: (status?: string | null) => {
          const base = actual.getStatusMeta(status);
          return base.key === 'blocked' ? patchedBlocked : base;
        },
      };
    });

    try {
      const [{ StatusPill: FreshStatusPill }, { QuestionCard: FreshQuestionCard, ThreadMetaRow: FreshThreadMetaRow }, { AppProvider: FreshAppProvider }] =
        await Promise.all([
          import('../../ui/StatusPill'),
          import('../index'),
          import('../../../state/AppContext'),
        ]);

      const pm = createPm();
      const tasks = createTasks();
      const openQuestion = createQuestion({ open: true, answered: false, chosen: -1 });
      const onSelect = vi.fn();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <FreshAppProvider>
            <FreshStatusPill status="blocked" lang="zh" data-testid="direct-status-pill" />
            <div data-testid="desktop-q-wrap">
              <FreshQuestionCard
                question={openQuestion}
                pm={pm}
                tasks={tasks}
                lang="zh"
                variant="desktop"
                onSelectOption={onSelect}
              />
            </div>
            <div data-testid="mobile-q-wrap">
              <FreshQuestionCard
                question={openQuestion}
                pm={pm}
                tasks={tasks}
                lang="en"
                variant="mobile"
                onSelectOption={onSelect}
              />
            </div>
            <div data-testid="desktop-meta-wrap">
              <FreshThreadMetaRow
                taskNumber={15}
                status="blocked"
                lang="zh"
                variant="desktop"
              />
            </div>
            <div data-testid="mobile-meta-wrap">
              <FreshThreadMetaRow
                taskNumber={15}
                status="blocked"
                lang="en"
                variant="mobile"
              />
            </div>
          </FreshAppProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      const directPill = container.querySelector('[data-testid="direct-status-pill"]') as HTMLElement;
      expect(directPill.textContent).toBe('待你拍板');
      expect(directPill.dataset.colorRole).toBe('accent');
      expect(directPill.dataset.dot).toBe('ring');
      expect(directPill.dataset.pulse).toBe('true');

      // Desktop QuestionCard reflects STATUS_META.blocked directly
      const desktopQStatus = container.querySelector(
        '[data-testid="desktop-q-wrap"] [data-testid="question-status-auth-flow"]',
      ) as HTMLElement;
      expect(desktopQStatus.textContent).toBe('待你拍板');
      expect(desktopQStatus.dataset.colorRole).toBe('accent');
      expect(desktopQStatus.dataset.dot).toBe('ring');
      expect(desktopQStatus.dataset.pulse).toBe('true');

      // Mobile QuestionCard reflects STATUS_META.blocked in both StatusDot and StatusPill
      const mobileQDot = container.querySelector(
        '[data-testid="mobile-q-wrap"] [data-status="blocked"][aria-hidden="true"]',
      ) as HTMLElement;
      expect(mobileQDot.dataset.colorRole).toBe('accent');
      expect(mobileQDot.dataset.dot).toBe('ring');
      expect(mobileQDot.dataset.pulse).toBe('true');

      const mobileQStatus = container.querySelector(
        '[data-testid="mobile-q-wrap"] [data-testid="question-status-auth-flow"]',
      ) as HTMLElement;
      expect(mobileQStatus.textContent).toBe('Decision Needed');
      expect(mobileQStatus.dataset.colorRole).toBe('accent');

      // Desktop & Mobile ThreadMetaRow both reflect STATUS_META.blocked
      const desktopMetaPill = container.querySelector(
        '[data-testid="desktop-meta-wrap"] [data-status="blocked"]',
      ) as HTMLElement;
      expect(desktopMetaPill.textContent).toBe('待你拍板');
      expect(desktopMetaPill.dataset.colorRole).toBe('accent');
      expect(desktopMetaPill.dataset.dot).toBe('ring');

      const mobileMetaPill = container.querySelector(
        '[data-testid="mobile-meta-wrap"] [data-status="blocked"]',
      ) as HTMLElement;
      expect(mobileMetaPill.textContent).toBe('Decision Needed');
      expect(mobileMetaPill.dataset.colorRole).toBe('accent');
      expect(mobileMetaPill.dataset.pulse).toBe('true');
    } finally {
      vi.doUnmock('../../../shared/tokens/status.js');
      vi.resetModules();
    }
  });
});
