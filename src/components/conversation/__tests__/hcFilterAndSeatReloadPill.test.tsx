// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { LedgerEvent, PmRecord } from '../../../bridge/types';
import { timeline } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { MobileConversationView } from '../../mobile/MobileConversationView';
import { ConversationStream } from '../ConversationStream';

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

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('ConversationStream & MobileConversationView: <hc> filtering and seat-reload system pill', () => {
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

  it('desktop ConversationStream filters bare <hc> bubbles (and orphan day dividers) and renders seat-reload notices as centered pills without avatar or copy/quote buttons', async () => {
    const pm = makePm();
    const events: LedgerEvent[] = [
      {
        at: '2026-12-08 23:55:00',
        type: 'user',
        text: '<hc>t17m exited (exit 0). Read: hc read t17m</hc>',
      },
      {
        at: '2026-12-09 10:00:00',
        type: 'user',
        text: '为什么 <hc>t17m exited (exit 0)</hc> 会出现在对话里？',
        msg_id: 'u-1',
      },
      {
        at: '2026-12-09 10:01:00',
        type: 'pm',
        by: 'hc:t1',
        notice: true,
        text: 'PM seat reloaded smoothly (code_upgrade) and resumed the active session.',
      },
      {
        at: '2026-12-09 10:02:00',
        type: 'event',
        source: 'seat-reload',
        event: 'seat_reloaded',
        reason: 'code_upgrade',
        session_id: 'sess-1',
        by: 'hc:t1',
        wake: false,
        notice: true,
        text: 'PM seat reloaded smoothly (code_upgrade) and resumed the active session.',
      },
      {
        at: '2026-12-09 10:03:00',
        type: 'pm',
        text: '已修复该问题。',
      },
    ];

    // Chinese locale
    const zhBlocks = timeline(events, [], pm, { today: '2026-12-09', lang: 'zh' });
    await act(async () => {
      root!.render(
        <AppProvider>
          <ConversationStream
            pm={pm}
            blocks={zhBlocks}
            tasks={[]}
            terminals={[]}
            isPmWorking={false}
            hasEarlier={false}
            loadingEarlier={false}
            earlierLoadedCount={0}
            onLoadEarlier={vi.fn()}
            onToggleReplyFold={vi.fn()}
            onAddQuote={vi.fn()}
            onAnswerQuestion={vi.fn()}
            onRetryPending={vi.fn()}
            lang="zh"
          />
        </AppProvider>,
      );
    });

    // Bare <hc> message and its orphan 2026-12-08 day divider must be absent.
    expect(container.textContent).not.toContain('Read: hc read t17m');
    expect(container.textContent).not.toContain('昨天');
    // User prose discussing <hc> stays rendered.
    expect(container.textContent).toContain('为什么 <hc>t17m exited (exit 0)</hc> 会出现在对话里？');

    // Both historical PM notice and structured backend event render as centered pills.
    const pills = container.querySelectorAll('[data-testid="system-notice-pill"]');
    expect(pills).toHaveLength(2);
    for (const pill of pills) {
      expect(pill.getAttribute('data-variant')).toBe('desktop');
      expect(pill.getAttribute('data-notice-kind')).toBe('seat_reloaded');
      expect(pill.textContent).toBe('席位已平滑升级并恢复会话');
      expect(pill.querySelector('button')).toBeNull();
      expect(pill.querySelector('svg')).toBeNull();
      expect(pill.closest('[data-event-key]')).toBeNull();
    }
    expect(container.textContent).not.toContain('PM seat reloaded smoothly');

    // Only the real assistant reply has copy and quote buttons.
    expect(container.querySelectorAll('[data-testid^="copy-message-btn-"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid^="quote-message-btn-"]')).toHaveLength(1);
    expect(container.textContent).toContain('已修复该问题。');

    // English locale
    const enBlocks = timeline(events, [], pm, { today: '2026-12-09', lang: 'en' });
    await act(async () => {
      root!.render(
        <AppProvider>
          <ConversationStream
            pm={pm}
            blocks={enBlocks}
            tasks={[]}
            terminals={[]}
            isPmWorking={false}
            hasEarlier={false}
            loadingEarlier={false}
            earlierLoadedCount={0}
            onLoadEarlier={vi.fn()}
            onToggleReplyFold={vi.fn()}
            onAddQuote={vi.fn()}
            onAnswerQuestion={vi.fn()}
            onRetryPending={vi.fn()}
            lang="en"
          />
        </AppProvider>,
      );
    });

    const enPills = container.querySelectorAll('[data-testid="system-notice-pill"]');
    expect(enPills).toHaveLength(2);
    for (const pill of enPills) {
      expect(pill.textContent).toBe('Seat upgraded smoothly and resumed session');
    }
  });

  it.each([
    { lang: 'zh' as const, expectedPillText: '席位已平滑升级并恢复会话' },
    { lang: 'en' as const, expectedPillText: 'Seat upgraded smoothly and resumed session' },
  ])(
    'MobileConversationView ($lang) filters bare <hc> notifications and renders seat-reload notices as centered system pills without copy/quote buttons',
    async ({ lang, expectedPillText }) => {
      const pm = makePm();
      const events: LedgerEvent[] = [
        {
          at: '2026-12-08 23:55:00',
          type: 'user',
          text: '<hc>t17m exited (exit 0). Read: hc read t17m</hc>',
        },
        {
          at: '2026-12-09 10:00:00',
          type: 'user',
          text: '请检查 <hc> 过滤逻辑',
          msg_id: 'mu-1',
        },
        {
          at: '2026-12-09 10:01:00',
          type: 'pm',
          by: 'hc:t1',
          notice: true,
          text: 'PM seat reloaded smoothly (code_upgrade) and resumed the active session.',
        },
        {
          at: '2026-12-09 10:02:00',
          type: 'event',
          source: 'seat-reload',
          event: 'seat_reloaded',
          reason: 'code_upgrade',
          session_id: 'sess-1',
          by: 'hc:t1',
          wake: false,
          notice: true,
          text: 'PM seat reloaded smoothly (code_upgrade) and resumed the active session.',
        },
        {
          at: '2026-12-09 10:03:00',
          type: 'pm',
          text: '移动端已完成排查。',
        },
      ];

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
        home: '/tmp/sample-home',
        lang,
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

      expect(container.textContent).not.toContain('Read: hc read t17m');
      expect(container.textContent).toContain('请检查 <hc> 过滤逻辑');
      expect(container.textContent).not.toContain('PM seat reloaded smoothly');

      const pills = container.querySelectorAll('[data-testid="system-notice-pill"]');
      expect(pills).toHaveLength(2);
      for (const pill of pills) {
        expect(pill.getAttribute('data-variant')).toBe('mobile');
        expect(pill.getAttribute('data-notice-kind')).toBe('seat_reloaded');
        expect(pill.textContent).toBe(expectedPillText);
        expect(pill.querySelector('button')).toBeNull();
        expect(pill.closest('[data-event-key]')).toBeNull();
      }

      // Only the real PM reply gets mobile copy/quote action buttons.
      expect(container.querySelectorAll('[data-testid^="mobile-pm-copy-"]')).toHaveLength(1);
      expect(container.querySelectorAll('[data-testid^="mobile-pm-quote-"]')).toHaveLength(1);
      expect(container.textContent).toContain('移动端已完成排查。');
    },
  );
});
