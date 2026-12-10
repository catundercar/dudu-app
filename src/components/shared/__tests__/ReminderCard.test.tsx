import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { ApprovalRecord, LedgerChangedEvent } from '../../../bridge/types';
import {
  extractApprovalArgsFromCardText,
  timeline,
  type ReminderTimelineBlock,
} from '../../../domain';
import { ReminderCard } from '../ReminderCard';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setNativeInputValue(el: HTMLInputElement, value: string): void {
  const proto = Object.getPrototypeOf(el);
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc?.set) {
    desc.set.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

const SYNTHETIC_APPROVAL_ID = 'ap-0000000001';
const SYNTHETIC_CARD_ID = 'oc-0000000001';
const SYNTHETIC_FP = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SYNTHETIC_FP_PREFIX = '0123456789abcdef';
const SYNTHETIC_AT = '2026-01-01 10:00:00';
const SYNTHETIC_AT_MS = 1767261600000;
const SYNTHETIC_CMD = 'printenv | cut -d= -f1 | grep DEMO';
const FUTURE_MS = Date.now() + 24 * 3600 * 1000;

function makeApprovalReminder(overrides: Partial<ReminderTimelineBlock> = {}): ReminderTimelineBlock {
  const blocks = timeline(
    [
      {
        at: SYNTHETIC_AT,
        at_ms: SYNTHETIC_AT_MS,
        type: 'reminder',
        by: 'harness',
        source: 'outbox',
        wake: false,
        event_key: `outbox:demo:${SYNTHETIC_CARD_ID}`,
        card: SYNTHETIC_CARD_ID,
        topic: 'approval',
        priority: 'urgent',
        title: 'Approval needed (high): shell',
        text:
          'Requested by task:demo-review in project demo: a gated shell command\n' +
          'Tool: shell\n' +
          'Arguments (exactly what runs if you approve):\n' +
          `${SYNTHETIC_CMD}\n` +
          `Fingerprint ${SYNTHETIC_FP_PREFIX}; expires 2026-01-02 10:00:00 unanswered (= denied).\n` +
          `Answer in your own terminal: \`pm.py approval approve ${SYNTHETIC_APPROVAL_ID}\``,
        items: [
          {
            item: `approval:${SYNTHETIC_APPROVAL_ID}`,
            approval: SYNTHETIC_APPROVAL_ID,
            expires_ms: FUTURE_MS,
            fingerprint: SYNTHETIC_FP,
            reason: 'a gated shell command',
            requester: 'task:demo-review',
            risk: 'high',
            title: 'Approval needed (high): shell',
            tool: 'shell',
            text:
              'Requested by task:demo-review in project demo: a gated shell command\n' +
              'Tool: shell\n' +
              'Arguments (exactly what runs if you approve):\n' +
              `${SYNTHETIC_CMD}\n` +
              `Fingerprint ${SYNTHETIC_FP_PREFIX}; expires 2026-01-02 10:00:00 unanswered (= denied).`,
          },
        ],
        actions: [
          { id: 'approve', args: ['approval', 'approve', '<item>'] },
          { id: 'deny', args: ['approval', 'deny', '<item>'] },
        ],
      },
    ],
    [],
    { lang: 'zh', today: '2026-01-01' },
  );
  const rem = blocks.find((b): b is ReminderTimelineBlock => b.kind === 'reminder')!;
  return { ...rem, ...overrides };
}

function makeApprovalRecord(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: SYNTHETIC_APPROVAL_ID,
    project: 'demo',
    requester: 'task:demo-review',
    tool: 'shell',
    args: SYNTHETIC_CMD,
    args_canonical: JSON.stringify(SYNTHETIC_CMD),
    args_display: SYNTHETIC_CMD,
    risk: 'high',
    reason: 'a gated shell command',
    fingerprint: SYNTHETIC_FP,
    state: 'pending',
    expires_ms: FUTURE_MS,
    ...overrides,
  };
}

describe('Outbox ReminderCard & Approval Card', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it('parses approval outbox events without falling back to raw item kind and extracts command text', () => {
    const rem = makeApprovalReminder();
    expect(rem.topic).toBe('approval');
    expect(rem.items).toHaveLength(1);
    expect(rem.items[0]).toMatchObject({
      item: `approval:${SYNTHETIC_APPROVAL_ID}`,
      kind: 'approval',
      approvalId: SYNTHETIC_APPROVAL_ID,
      requester: 'task:demo-review',
      taskId: 'demo-review',
      tool: 'shell',
      risk: 'high',
      reason: 'a gated shell command',
      fingerprint: SYNTHETIC_FP,
    });
    expect(extractApprovalArgsFromCardText(rem.text)).toBe(SYNTHETIC_CMD);
    expect(
      extractApprovalArgsFromCardText(
        `参数（批准后按此原样执行）：\ngit push --force origin feat\n指纹 ${SYNTHETIC_FP_PREFIX}；过期`,
      ),
    ).toBe('git push --force origin feat');
  });

  it.each(['desktop', 'mobile'] as const)(
    'renders high-risk approval card cleanly on %s without stale badge, duplicate title, or snooze buttons, and supports two-step approve',
    async (variant) => {
      const liveRec = makeApprovalRecord();
      const getSpy = vi.spyOn(tauriBridge, 'pmApprovalGet').mockResolvedValue({
        ok: true,
        found: true,
        can_decide: true,
        approval: liveRec,
      });
      const decideSpy = vi.spyOn(tauriBridge, 'pmApprovalDecide').mockResolvedValue({
        ok: true,
        changed: true,
        approval: makeApprovalRecord({ state: 'approved', decided_by: 'dudu-app:desktop', note: '已确认只读' }),
      });
      const execSpy = vi.spyOn(tauriBridge, 'pmExec');
      const onMutated = vi.fn();
      const onOpenThread = vi.fn();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <ReminderCard
            reminder={makeApprovalReminder()}
            projectSlug="demo"
            lang="zh"
            variant={variant}
            onOpenThread={onOpenThread}
            onMutated={onMutated}
          />,
        );
      });
      await flush();

      expect(getSpy).toHaveBeenCalledWith({
        project: 'demo',
        approvalId: SYNTHETIC_APPROVAL_ID,
        machine: null,
      });

      const text = container.textContent || '';
      expect(text).toContain('高危审批');
      expect(text).not.toContain('24h 搁置提醒');
      expect(text).not.toContain('Approval needed (high): shell');
      expect(text).not.toMatch(/\bitem\b/);
      expect(text).not.toContain('延后');
      expect(text).not.toContain('不再提醒');
      expect(text).toContain(SYNTHETIC_CMD);
      expect(text).toContain(SYNTHETIC_FP_PREFIX);
      expect(text).toContain('demo-review');

      // Clicking requester opens task thread
      await act(async () => {
        (container.querySelector('[data-testid="approval-requester-link"]') as HTMLButtonElement).click();
      });
      expect(onOpenThread).toHaveBeenCalledWith('demo-review');

      // Step 1: Click Approve -> opens confirmation panel, does NOT submit yet
      await act(async () => {
        (container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement).click();
      });
      await flush();
      expect(decideSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="approval-confirm-panel-approved"]')).not.toBeNull();
      // Security guard: Cancel button gets default focus
      const cancelBtn = container.querySelector('[data-testid="approval-confirm-cancel-btn"]') as HTMLButtonElement;
      expect(document.activeElement).toBe(cancelBtn);

      const noteEl = container.querySelector('[data-testid="approval-note-input"]') as HTMLInputElement;
      await act(async () => {
        setNativeInputValue(noteEl, '已确认只读');
      });

      // Step 2: Confirm Approve -> calls dedicated pmApprovalDecide (never pmExec!)
      await act(async () => {
        (container.querySelector('[data-testid="approval-confirm-submit-approved"]') as HTMLButtonElement).click();
      });
      await flush();

      expect(execSpy).not.toHaveBeenCalled();
      expect(decideSpy).toHaveBeenCalledWith({
        project: 'demo',
        approvalId: SYNTHETIC_APPROVAL_ID,
        decision: 'approved',
        expectFingerprint: SYNTHETIC_FP,
        note: '已确认只读',
        machine: null,
      });
      expect(onMutated).toHaveBeenCalledTimes(1);
      expect(container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`)).toBeNull();
      expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)?.textContent).toContain('已批准');
    },
  );

  it('requires typed fingerprint prefix for critical approval and supports Deny with note', async () => {
    const critRec = makeApprovalRecord({ risk: 'critical', tool: 'shell' });
    vi.spyOn(tauriBridge, 'pmApprovalGet').mockResolvedValue({
      ok: true,
      found: true,
      can_decide: true,
      approval: critRec,
    });
    const decideSpy = vi.spyOn(tauriBridge, 'pmApprovalDecide').mockResolvedValue({
      ok: true,
      changed: true,
      approval: makeApprovalRecord({ risk: 'critical', state: 'denied', decided_by: 'dudu-app:desktop', note: '风险过高' }),
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="approval-card-badge"]')?.textContent).toBe('极高危审批');

    // Open Approve confirm -> submit disabled until 4-char fingerprint prefix (0123) typed
    await act(async () => {
      (container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement).click();
    });
    await flush();
    const submitApprove = container.querySelector('[data-testid="approval-confirm-submit-approved"]') as HTMLButtonElement;
    expect(submitApprove.disabled).toBe(true);

    const codeInput = container.querySelector('[data-testid="approval-critical-code-input"]') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(codeInput, '0123');
    });
    await flush();
    expect(submitApprove.disabled).toBe(false);

    // Cancel and switch to Deny flow
    await act(async () => {
      (container.querySelector('[data-testid="approval-confirm-cancel-btn"]') as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector(`[data-testid="approval-deny-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement).click();
    });
    await flush();
    const noteEl = container.querySelector('[data-testid="approval-note-input"]') as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(noteEl, '风险过高');
    });
    await act(async () => {
      (container.querySelector('[data-testid="approval-confirm-submit-denied"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(decideSpy).toHaveBeenCalledWith({
      project: 'demo',
      approvalId: SYNTHETIC_APPROVAL_ID,
      decision: 'denied',
      expectFingerprint: SYNTHETIC_FP,
      note: '风险过高',
      machine: null,
    });
    expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)?.textContent).toContain('已拒绝');
  });

  it('supports manual Refresh button and auto-syncs on focus, visibilitychange, and ledgerChanged events', async () => {
    let ledgerHandler: ((payload: LedgerChangedEvent) => void) | null = null;
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
      ledgerHandler = cb;
      return () => {
        ledgerHandler = null;
      };
    });

    // 1. Manual refresh button updates pending -> denied (resolved on another device)
    const getSpy = vi
      .spyOn(tauriBridge, 'pmApprovalGet')
      .mockResolvedValueOnce({ ok: true, found: true, can_decide: true, approval: makeApprovalRecord() })
      .mockResolvedValueOnce({
        ok: true,
        found: true,
        can_decide: true,
        approval: makeApprovalRecord({ state: 'denied', decided_by: 'dudu-app:device:dev-9', note: '已在手机端拒绝' }),
      });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();

    // Open confirm panel first to verify refresh also closes stale confirm panel once resolved
    await act(async () => {
      (container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement).click();
    });
    await flush();
    expect(container.querySelector('[data-testid="approval-confirm-panel-approved"]')).not.toBeNull();

    const refreshBtn = container.querySelector(`[data-testid="approval-refresh-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement;
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn.click();
    });
    await flush();

    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="approval-confirm-panel-approved"]')).toBeNull();
    expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)?.textContent).toContain('已拒绝');
    // Terminal state hides manual refresh button
    expect(container.querySelector(`[data-testid="approval-refresh-btn-${SYNTHETIC_APPROVAL_ID}"]`)).toBeNull();

    // 2. Window focus triggers auto-refresh when card is pending
    await act(async () => {
      root!.unmount();
    });
    getSpy.mockReset();
    getSpy
      .mockResolvedValueOnce({ ok: true, found: true, can_decide: true, approval: makeApprovalRecord() })
      .mockResolvedValueOnce({
        ok: true,
        found: true,
        can_decide: true,
        approval: makeApprovalRecord({ state: 'approved', decided_by: 'dudu-app:desktop' }),
      });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="approval-status-pill"]')?.textContent).toBe('待审批');

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)?.textContent).toContain('已批准');

    // 3. onLedgerChanged event triggers auto-refresh when pending
    await act(async () => {
      root!.unmount();
    });
    getSpy.mockReset();
    getSpy
      .mockResolvedValueOnce({ ok: true, found: true, can_decide: true, approval: makeApprovalRecord() })
      .mockResolvedValueOnce({
        ok: true,
        found: true,
        can_decide: true,
        approval: makeApprovalRecord({ state: 'cancelled', decided_by: 'pm' }),
      });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="mobile"
        />,
      );
    });
    await flush();
    expect(ledgerHandler).not.toBeNull();

    await act(async () => {
      ledgerHandler?.({ kind: 'projects', paths: [] });
    });
    await flush();
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)?.textContent).toContain('已取消');
  });

  it('hides buttons for loopback fallback, unsupported_runtime, and re-fetches on timeout_unknown', async () => {
    // 1. Loopback browser (can_decide=false) shows terminal command fallback instead of buttons
    vi.spyOn(tauriBridge, 'pmApprovalGet').mockResolvedValueOnce({
      ok: true,
      found: true,
      can_decide: false,
      approval: makeApprovalRecord(),
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();

    expect(container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`)).toBeNull();
    expect(container.querySelector('[data-testid="approval-terminal-fallback"]')?.textContent).toContain(
      `pm.py approval approve ${SYNTHETIC_APPROVAL_ID} --project demo`,
    );

    // 2. unsupported_runtime shows upgrade hint + terminal command fallback
    await act(async () => {
      root!.unmount();
    });
    vi.spyOn(tauriBridge, 'pmApprovalGet').mockResolvedValueOnce({
      ok: false,
      found: false,
      can_decide: true,
      error_key: 'unsupported_runtime',
      message: 'pmlib approval runtime unavailable',
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="approval-terminal-fallback"]')?.textContent).toContain(
      '请升级或在终端操作',
    );

    // 3. Timeout re-fetches via pmApprovalGet without auto-retrying decide
    await act(async () => {
      root!.unmount();
    });
    const getSpy = vi
      .spyOn(tauriBridge, 'pmApprovalGet')
      .mockResolvedValueOnce({ ok: true, found: true, can_decide: true, approval: makeApprovalRecord() })
      .mockResolvedValueOnce({
        ok: true,
        found: true,
        can_decide: true,
        approval: makeApprovalRecord({ state: 'approved', decided_by: 'dudu-app:desktop' }),
      });
    const decideSpy = vi.spyOn(tauriBridge, 'pmApprovalDecide').mockResolvedValueOnce({
      ok: false,
      changed: false,
      error_key: 'timeout_unknown',
      message: 'timed out',
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();

    await act(async () => {
      (container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement).click();
    });
    await flush();
    await act(async () => {
      (container.querySelector('[data-testid="approval-confirm-submit-approved"]') as HTMLButtonElement).click();
    });
    await flush();

    expect(decideSpy).toHaveBeenCalledTimes(1);
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)?.textContent).toContain('已批准');
  });

  it('disables Approve for secret.use in remote/gateway mode while keeping Deny available', async () => {
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'pmApprovalGet').mockResolvedValue({
      ok: true,
      found: true,
      can_decide: true,
      approval: makeApprovalRecord({
        tool: 'secret.use',
        args_display: '{\n  "handle": "secret://project:demo/API_KEY"\n}',
      }),
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="mobile"
        />,
      );
    });
    await flush();

    const approveBtn = container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement;
    const denyBtn = container.querySelector(`[data-testid="approval-deny-btn-${SYNTHETIC_APPROVAL_ID}"]`) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    expect(denyBtn.disabled).toBe(false);
    expect(container.querySelector('[data-testid="approval-secret-gateway-hint"]')).not.toBeNull();
  });

  it('distinguishes approval.notice, stale reminder, and generic notice topics accurately', async () => {
    const noticeBlocks = timeline(
      [
        {
          at: '2026-01-01 11:00:00',
          type: 'reminder',
          source: 'outbox',
          card: 'oc-0000000002',
          topic: 'approval.notice',
          priority: 'normal',
          title: `审批 ${SYNTHETIC_APPROVAL_ID} 超时未答复，已过期：shell`,
          text: 'task:demo-review 申请执行 shell，到期无人答复，已按拒绝处理并通知申请方。',
          items: [
            {
              item: `approval:${SYNTHETIC_APPROVAL_ID}`,
              approval: SYNTHETIC_APPROVAL_ID,
              title: `审批 ${SYNTHETIC_APPROVAL_ID} 超时未答复，已过期：shell`,
              text: 'task:demo-review 申请执行 shell，到期无人答复，已按拒绝处理并通知申请方。',
            },
          ],
          actions: [],
        },
        {
          at: '2026-01-01 12:00:00',
          type: 'reminder',
          source: 'outbox',
          card: 'oc-0000000003',
          topic: 'stale',
          priority: 'digest',
          title: '1 项搁置超过 24 小时',
          text: '- 排查超时',
          items: [
            {
              item: 'quick:q-demo-1',
              kind: 'quick_session',
              quick_id: 'q-demo-1',
              title: '排查超时',
              idle_h: 28,
            },
          ],
          actions: [],
        },
        {
          at: '2026-01-01 12:10:00',
          type: 'reminder',
          source: 'outbox',
          card: 'oc-0000000004',
          topic: 'notice',
          priority: 'urgent',
          title: '构建完成通知',
          text: '夜间回归测试已全部通过。',
          items: [{ item: 'notice:nightly', title: '构建完成通知', text: '夜间回归测试已全部通过。' }],
          actions: [],
        },
      ],
      [],
      { lang: 'zh', today: '2026-01-01' },
    ).filter((b): b is ReminderTimelineBlock => b.kind === 'reminder');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <div>
          {noticeBlocks.map((rem) => (
            <ReminderCard key={rem.key} reminder={rem} projectSlug="demo" lang="zh" variant="desktop" />
          ))}
        </div>,
      );
    });
    await flush();

    const approvalNoticeCard = container.querySelector('[data-testid="reminder-card-oc-0000000002"]') as HTMLElement;
    expect(approvalNoticeCard.textContent).toContain('审批通知');
    expect(approvalNoticeCard.textContent).not.toContain('24h 搁置提醒');
    expect(approvalNoticeCard.textContent).not.toContain('延后');
    expect(approvalNoticeCard.textContent).not.toContain('不再提醒');

    const staleCard = container.querySelector('[data-testid="reminder-card-oc-0000000003"]') as HTMLElement;
    expect(staleCard.textContent).toContain('24h 搁置提醒');
    expect(staleCard.textContent).toContain('延后');
    expect(staleCard.textContent).toContain('不再提醒');

    const genericCard = container.querySelector('[data-testid="reminder-card-oc-0000000004"]') as HTMLElement;
    expect(genericCard.textContent).toContain('项目通知');
    expect(genericCard.textContent).not.toContain('24h 搁置提醒');
    expect(genericCard.textContent).not.toMatch(/\bitem\b/);
  });

  it('discards stale in-flight refresh response so a late pending reply never overwrites a completed Deny decision', async () => {
    let resolveStaleRefresh!: (val: {
      ok: boolean;
      found: boolean;
      can_decide: boolean;
      approval: ApprovalRecord;
    }) => void;
    const staleRefreshPromise = new Promise<{
      ok: boolean;
      found: boolean;
      can_decide: boolean;
      approval: ApprovalRecord;
    }>((resolve) => {
      resolveStaleRefresh = resolve;
    });

    vi.spyOn(tauriBridge, 'pmApprovalGet')
      .mockResolvedValueOnce({
        ok: true,
        found: true,
        can_decide: true,
        approval: makeApprovalRecord({ state: 'pending' }),
      })
      .mockImplementationOnce(() => staleRefreshPromise);

    vi.spyOn(tauriBridge, 'pmApprovalDecide').mockResolvedValueOnce({
      ok: true,
      changed: true,
      approval: makeApprovalRecord({
        state: 'denied',
        decided_by: 'dudu-app:desktop',
        note: '明确拒绝',
      }),
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();

    // 1. Trigger manual Refresh (remains in-flight)
    const refreshBtn = container.querySelector(
      `[data-testid="approval-refresh-btn-${SYNTHETIC_APPROVAL_ID}"]`,
    ) as HTMLButtonElement;
    await act(async () => {
      refreshBtn.click();
    });
    await flush(2);

    // 2. Immediately Deny while Refresh is still in-flight
    await act(async () => {
      (
        container.querySelector(
          `[data-testid="approval-deny-btn-${SYNTHETIC_APPROVAL_ID}"]`,
        ) as HTMLButtonElement
      ).click();
    });
    await flush();
    await act(async () => {
      (
        container.querySelector('[data-testid="approval-confirm-submit-denied"]') as HTMLButtonElement
      ).click();
    });
    await flush();

    expect(container.querySelector('[data-testid="approval-status-pill"]')?.textContent).toBe('已拒绝');
    expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)).not.toBeNull();

    // 3. Now resolve the earlier in-flight Refresh with stale `pending` state -> MUST be discarded!
    await act(async () => {
      resolveStaleRefresh({
        ok: true,
        found: true,
        can_decide: true,
        approval: makeApprovalRecord({ state: 'pending' }),
      });
    });
    await flush();

    expect(container.querySelector('[data-testid="approval-status-pill"]')?.textContent).toBe('已拒绝');
    expect(container.querySelector(`[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="approval-resolved-${SYNTHETIC_APPROVAL_ID}"]`)?.textContent).toContain('已拒绝');
  });

  it('displays grant_expires_ms for approved approvals instead of marking an active grant expired from request expires_ms', async () => {
    const pastRequestExpiryMs = Date.now() - 3600 * 1000; // 1h ago
    const futureGrantExpiryMs = Date.now() + 2 * 3600 * 1000; // 2h remaining

    vi.spyOn(tauriBridge, 'pmApprovalGet').mockResolvedValueOnce({
      ok: true,
      found: true,
      can_decide: true,
      approval: makeApprovalRecord({
        state: 'approved',
        decided_by: 'dudu-app:desktop',
        expires_ms: pastRequestExpiryMs,
        grant_expires_ms: futureGrantExpiryMs,
      }),
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="desktop"
        />,
      );
    });
    await flush();

    expect(container.querySelector('[data-testid="approval-status-pill"]')?.textContent).toBe('已批准');
    const expiryField = container.querySelector('[data-testid="approval-expiry-field"]') as HTMLElement;
    expect(expiryField).not.toBeNull();
    expect(expiryField.textContent).toContain('授权有效期');
    expect(expiryField.textContent).not.toContain('已到期');
  });

  it('uses defined mobile success token --m-dot-work (never undefined --m-dot-ok) for mobile Approve button', async () => {
    vi.spyOn(tauriBridge, 'pmApprovalGet').mockResolvedValueOnce({
      ok: true,
      found: true,
      can_decide: true,
      approval: makeApprovalRecord({ state: 'pending' }),
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <ReminderCard
          reminder={makeApprovalReminder()}
          projectSlug="demo"
          lang="zh"
          variant="mobile"
        />,
      );
    });
    await flush();

    const approveBtn = container.querySelector(
      `[data-testid="approval-approve-btn-${SYNTHETIC_APPROVAL_ID}"]`,
    ) as HTMLButtonElement;
    expect(approveBtn).not.toBeNull();
    const styleAttr = approveBtn.getAttribute('style') || '';
    expect(styleAttr).not.toContain('--m-dot-ok');
    expect(styleAttr).toContain('--m-dot-work');
  });
});
