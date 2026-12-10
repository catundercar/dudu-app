// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, LedgerEvent, PmRecord, TaskRecord } from '../../../bridge/types';
import { isApiErrorMessageText, parseSessionTurns, timeline, type SessionTurn } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { MobileConversationView } from '../../mobile/MobileConversationView';
import { MobileTranscriptStream } from '../../mobile/MobileTranscriptStream';
import { ThreadDetailTab } from '../../split/ThreadDetailTab';
import { ApiErrorMessageCard } from '../ApiErrorMessageCard';
import { ConversationStream } from '../ConversationStream';
import { TranscriptConversationStream } from '../TranscriptConversationStream';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-sample',
    slug: 'sample',
    project: 'sample',
    display_name: 'Sample Project',
    repo: '/tmp/sample-repo',
    kind: 'claude',
    status: 'idle',
    terminal: 't1',
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1',
    sourceId: 'task-1',
    number: 101,
    pm: 'pm-sample',
    title: 'Sample worker task',
    status: 'in_progress',
    branch: 'feat/sample',
    pane: 'hc:w1',
    terminal: 'w1',
    worker: { kind: 'claude', model: 'sonnet' },
    updated: '2026-12-09 14:51:00',
    ...overrides,
  };
}

function makeWorkerTerminal(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: 'w1',
    name: 'worker-1',
    labels: { task: 'task-1' },
    argv: ['claude'],
    cwd: '/tmp/sample-repo',
    state: 'live',
    status: { state: 'idle', app: 'claude' },
    created_ms: 1_700_000_000_000,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('isApiErrorMessageText', () => {
  it('matches standalone API Error messages across common upstream error variants', () => {
    const positives = [
      'API Error: Connection lost mid-response. The response above may be incomplete.',
      'API Error: The response stopped arriving. The response above may be incomplete.',
      ':: API Error: The response stopped arriving. The response above may be incomplete.',
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      'API Error: 500 Internal Server Error',
      'API Error: 502 Bad Gateway',
      'API Error: 503 Service Unavailable',
      'API Error: 429 rate limit exceeded',
      'API Error (Request ID: req_01abc): 529 overloaded_error',
      '  \nAPI Error: Connection lost mid-response.\nThe response above may be incomplete.\n  ',
    ];

    for (const sample of positives) {
      expect(isApiErrorMessageText(sample), sample).toBe(true);
    }
  });

  it('rejects empty text, bare prefixes, and ordinary prose discussing API Error', () => {
    const negatives = [
      '',
      '   ',
      null,
      undefined,
      'API Error:',
      'API Error:   ',
      '刚才日志里出现了 API Error: Connection lost mid-response. The response above may be incomplete.，我来排查一下。',
      'API Error: 529 通常是上游过载导致的。\n\n我已经重试并完成了剩余修改。',
      'API Error: 常见排查步骤\n- 检查网络连通性\n- 稍后重试请求',
      'API Error: 排查步骤\n1. 检查上游状态\n2. 切换备用节点',
      'API Error: 示例负载\n```json\n{"error":"overloaded"}\n```',
      '> API Error: Connection lost mid-response.',
      '- API Error: 529 Overloaded',
      '### API Error: 529 Overloaded',
      '`API Error: 529 Overloaded`',
      `API Error: 500 ${'x'.repeat(620)}`,
      ['API Error: 500', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7'].join('\n'),
    ];

    for (const sample of negatives) {
      expect(isApiErrorMessageText(sample), String(sample)).toBe(false);
    }
  });

  it('keeps standalone API Error text parts separate in parseSessionTurns without breaking normal text coalescing', () => {
    const turns = parseSessionTurns([
      { type: 'text', offset: 10, text: 'First chunk of normal answer.' },
      { type: 'text', offset: 20, text: 'Second chunk of normal answer.' },
      {
        type: 'text',
        offset: 30,
        text: 'API Error: Connection lost mid-response. The response above may be incomplete.',
      },
      { type: 'text', offset: 40, text: 'Recovered summary after retry.' },
    ]);

    expect(turns).toHaveLength(1);
    const assistant = turns[0];
    expect(assistant.role).toBe('assistant');
    if (assistant.role !== 'assistant') return;
    expect(assistant.parts).toHaveLength(3);
    expect(assistant.parts[0].kind).toBe('text');
    expect(assistant.parts[1].kind).toBe('text');
    expect(assistant.parts[2].kind).toBe('text');
    if (assistant.parts[0].kind === 'text') {
      expect(assistant.parts[0].text).toBe(
        'First chunk of normal answer.\n\nSecond chunk of normal answer.',
      );
    }
    if (assistant.parts[1].kind === 'text') {
      expect(assistant.parts[1].text).toBe(
        'API Error: Connection lost mid-response. The response above may be incomplete.',
      );
    }
    if (assistant.parts[2].kind === 'text') {
      expect(assistant.parts[2].text).toBe('Recovered summary after retry.');
    }
  });
});

describe('API Error message styling across conversation & transcript streams', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders ApiErrorMessageCard with search highlight marks when highlightTerms match', async () => {
    await act(async () => {
      root!.render(
        <ApiErrorMessageCard
          text="API Error: Connection lost mid-response. The response above may be incomplete."
          variant="desktop"
          highlightTerms={['Connection lost']}
          activeHighlight
        />,
      );
    });

    const card = container.querySelector('[data-api-error-message="true"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-variant')).toBe('desktop');
    const mark = card?.querySelector('mark[data-search-mark="active"]');
    expect(mark?.textContent).toBe('Connection lost');
  });

  it('renders standalone API Error as semantic error card in desktop ConversationStream while preserving copy/quote and sparing normal prose', async () => {
    const pm = makePm();
    const apiErrText = 'API Error: Connection lost mid-response. The response above may be incomplete.';
    const normalProse =
      '刚才确实触发了一次 API Error: Connection lost mid-response。\n\n我已经重新跑完单测，全部通过。';

    const events: LedgerEvent[] = [
      { at: '2026-12-09 14:50:00', type: 'user', text: '继续跑测试', msg_id: 'u-1' },
      { at: '2026-12-09 14:51:00', type: 'pm', text: apiErrText },
      { at: '2026-12-09 14:52:00', type: 'pm', text: normalProse },
    ];
    const blocks = timeline(events, [], pm);
    const onAddQuote = vi.fn();

    await act(async () => {
      root!.render(
        <AppProvider>
          <ConversationStream
            pm={pm}
            blocks={blocks}
            tasks={[]}
            terminals={[]}
            isPmWorking={false}
            hasEarlier={false}
            loadingEarlier={false}
            earlierLoadedCount={0}
            onLoadEarlier={vi.fn()}
            onToggleReplyFold={vi.fn()}
            onAddQuote={onAddQuote}
            onAnswerQuestion={vi.fn()}
            onRetryPending={vi.fn()}
            lang="zh"
          />
        </AppProvider>,
      );
    });

    const errorCards = container.querySelectorAll('[data-api-error-message="true"]');
    expect(errorCards).toHaveLength(1);
    expect(errorCards[0].getAttribute('data-variant')).toBe('desktop');
    expect(errorCards[0].textContent).toContain(apiErrText);
    expect(errorCards[0].querySelector('svg')).not.toBeNull();

    const errorReplyWrapper = errorCards[0].closest('[data-event-key]');
    expect(errorReplyWrapper).not.toBeNull();
    const replyKey = errorReplyWrapper!.getAttribute('data-event-key')!;
    const copyBtn = errorReplyWrapper!.querySelector(`[data-testid="copy-message-btn-${replyKey}"]`);
    const quoteBtn = errorReplyWrapper!.querySelector(`[data-testid="quote-message-btn-${replyKey}"]`);
    expect(copyBtn).not.toBeNull();
    expect(quoteBtn).not.toBeNull();

    await act(async () => {
      (quoteBtn as HTMLButtonElement).click();
    });
    expect(onAddQuote).toHaveBeenCalledTimes(1);
    expect(onAddQuote.mock.calls[0][0].fullText).toBe(apiErrText);

    expect(container.textContent).toContain('我已经重新跑完单测');
  });

  it('renders standalone API Error card in desktop TranscriptConversationStream (desktop & compact) while sparing normal prose', async () => {
    const apiErrText = 'API Error: The response stopped arriving. The response above may be incomplete.';
    const normalProse = 'API Error: 529 通常是上游过载。\n\n这边已自动重试，下面是完整结论。';
    const turns: SessionTurn[] = [
      {
        role: 'assistant',
        key: 'turn-err',
        at: '14:51',
        parts: [{ kind: 'text', key: 'part-err', text: apiErrText }],
      },
      {
        role: 'assistant',
        key: 'turn-normal',
        at: '14:52',
        parts: [{ kind: 'text', key: 'part-normal', text: normalProse }],
      },
    ];
    const onAddQuote = vi.fn();

    await act(async () => {
      root!.render(
        <AppProvider>
          <TranscriptConversationStream
            scrollScopeKey="quick:test"
            turns={turns}
            pm={null}
            lang="zh"
            quoteEnabled
            onAddQuote={onAddQuote}
            expandedTools={{}}
            onToggleTool={vi.fn()}
          />
        </AppProvider>,
      );
    });

    const cards = container.querySelectorAll('[data-api-error-message="true"]');
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-variant')).toBe('desktop');
    expect(cards[0].textContent).toContain(apiErrText);

    const copyBtn = container.querySelector('[data-testid="copy-message-btn-turn-err"]');
    const quoteBtn = container.querySelector('[data-testid="quote-message-btn-turn-err"]');
    expect(copyBtn).not.toBeNull();
    expect(quoteBtn).not.toBeNull();
    await act(async () => {
      (quoteBtn as HTMLButtonElement).click();
    });
    expect(onAddQuote).toHaveBeenCalledTimes(1);
    expect(onAddQuote.mock.calls[0][0].fullText).toBe(apiErrText);

    await act(async () => {
      root!.render(
        <AppProvider>
          <TranscriptConversationStream
            scrollScopeKey="side:test"
            turns={turns}
            pm={null}
            lang="zh"
            density="compact"
            expandedTools={{}}
            onToggleTool={vi.fn()}
          />
        </AppProvider>,
      );
    });
    const compactCards = container.querySelectorAll('[data-api-error-message="true"]');
    expect(compactCards).toHaveLength(1);
    expect(compactCards[0].getAttribute('data-variant')).toBe('compact');
  });

  it('renders standalone API Error card in ThreadDetailTab alongside ThinkingCard with copy/quote preserved', async () => {
    const pm = makePm();
    const task = makeTask();
    const term = makeWorkerTerminal();
    const apiErrText = 'API Error: Connection lost mid-response. The response above may be incomplete.';
    const normalProse =
      '关于刚才遇到的 API Error: Connection lost mid-response，原因已确认。\n\n测试现已全部通过。';

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/sample-home',
      lang: 'zh',
      pms: [pm],
      tasks: [task],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [term],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'session') {
        return {
          items: [
            { type: 'thinking', at: '2026-12-09 14:51:00', text: 'Checking overlap tests.' },
            { type: 'text', at: '2026-12-09 14:51:01', text: apiErrText },
            { type: 'text', at: '2026-12-09 14:52:00', text: normalProse },
          ],
          from: 0,
          earlier: false,
        };
      }
      return { files: [] };
    });

    const tab = {
      key: `thread:${task.id}`,
      kind: 'thread' as const,
      id: task.id,
      title: `#${task.number} ${task.title}`,
      pinned: true,
      lastActiveAt: 1_700_000_000_000,
      payload: { taskId: task.id },
    };

    await act(async () => {
      root!.render(
        <AppProvider>
          <ThreadDetailTab tab={tab} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const cards = container.querySelectorAll('[data-api-error-message="true"]');
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-variant')).toBe('desktop');
    expect(cards[0].textContent).toContain(apiErrText);

    const partWrapper = cards[0].closest('[data-event-key]');
    expect(partWrapper).not.toBeNull();
    const partKey = partWrapper!.getAttribute('data-event-key')!;
    expect(partWrapper!.querySelector(`[data-testid="thread-copy-msg-${partKey}"]`)).not.toBeNull();
    expect(partWrapper!.querySelector(`[data-testid="thread-quote-msg-${partKey}"]`)).not.toBeNull();
    expect(container.textContent).toContain('测试现已全部通过');
  });

  it('renders standalone API Error card with mobile variant in MobileTranscriptStream while sparing normal prose', async () => {
    const apiErrText = ':: API Error: 529 overloaded_error';
    const normalProse = '说明：遇到 API Error: 529 overloaded_error 时等待重试即可。';
    const turns: SessionTurn[] = [
      {
        role: 'assistant',
        key: 'm-err',
        at: '14:51',
        parts: [{ kind: 'text', key: 'mp-err', text: apiErrText }],
      },
      {
        role: 'assistant',
        key: 'm-ok',
        at: '14:52',
        parts: [{ kind: 'text', key: 'mp-ok', text: normalProse }],
      },
    ];

    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileTranscriptStream
            scrollScopeKey="mobile:test"
            turns={turns}
            pm={null}
            lang="zh"
            expandedTools={{}}
            onToggleTool={vi.fn()}
          />
        </AppProvider>,
      );
    });

    const cards = container.querySelectorAll('[data-api-error-message="true"]');
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-variant')).toBe('mobile');
    expect(cards[0].textContent).toContain(apiErrText);
    expect(container.textContent).toContain('等待重试即可');
  });

  it('renders standalone API Error card in MobileConversationView while keeping mobile copy/quote buttons intact', async () => {
    const pm = makePm();
    const apiErrText = 'API Error: Connection lost mid-response. The response above may be incomplete.';
    const normalProse =
      '关于 API Error: Connection lost mid-response：\n\n这是上游流式连接中断导致的，现已恢复。';
    const events: LedgerEvent[] = [
      { at: '2026-12-09 14:50:00', type: 'user', text: '看一下刚才的问题', msg_id: 'mu-1' },
      { at: '2026-12-09 14:51:00', type: 'pm', text: apiErrText },
      { at: '2026-12-09 14:52:00', type: 'pm', text: normalProse },
    ];

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/sample-home',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (op) =>
      op === 'events' ? { events, from: 0, offset: 0, earlier: false } : [],
    );

    await act(async () => {
      root!.render(
        <AppProvider>
          <div data-testid="mobile-shell">
            <MobileConversationView onBackToProjects={vi.fn()} />
          </div>
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const cards = container.querySelectorAll('[data-api-error-message="true"]');
    expect(cards).toHaveLength(1);
    expect(cards[0].getAttribute('data-variant')).toBe('mobile');
    expect(cards[0].textContent).toContain(apiErrText);

    const replyBox = cards[0].closest('[data-event-key]');
    expect(replyBox).not.toBeNull();
    const key = replyBox!.getAttribute('data-event-key')!;
    expect(replyBox!.querySelector(`[data-testid="mobile-pm-copy-${key}"]`)).not.toBeNull();
    expect(replyBox!.querySelector(`[data-testid="mobile-pm-quote-${key}"]`)).not.toBeNull();
    expect(container.textContent).toContain('现已恢复');
  });
});
