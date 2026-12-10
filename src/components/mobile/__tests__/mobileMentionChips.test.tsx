// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, TaskRecord } from '../../../bridge/types';
import { clearDraft, draftKey, readDrafts, saveDraft } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  clearMobileProjectEventsCache,
  clearMobileWorkbenchCache,
  MobileComposer,
  type MobileComposerSubmitPayload,
  resetMobileHostAdapterStore,
} from '../index';
import { clearMobileRepoFilesCache } from '../MobileComposer';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function flushMicrotasks(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string, cursor?: number): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  descriptor?.set?.call(el, value);
  const pos = cursor ?? value.length;
  el.setSelectionRange(pos, pos);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-project-a',
    slug: 'project-a',
    project: 'project-a',
    display_name: 'project-a',
    repo: '/work/project-a',
    status: 'idle',
    kind: 'claude',
    model: 'opus',
    ...overrides,
  };
}

function makeTasks(): TaskRecord[] {
  return [
    {
      id: 'project-a-install',
      pm: 'pm-project-a',
      number: 472,
      title: '通过 host-a 安装移动客户端到 device-a',
      status: 'done',
    },
    {
      id: 'project-a-markdown',
      pm: 'pm-project-a',
      number: 479,
      title: '优化移动端与桌面端输入框 #线程/@文件 链接样式',
      status: 'in_progress',
    },
  ];
}

describe('MobileComposer #thread & @file compact mention link chips', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
    resetMobileHostAdapterStore();
    clearMobileProjectEventsCache();
    clearMobileWorkbenchCache();
    clearMobileRepoFilesCache();
    vi.restoreAllMocks();

    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: '__all__',
      projects: {},
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/ledger',
      lang: 'zh',
      pms: [makePm()],
      tasks: makeTasks(),
      events: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'repoFiles').mockResolvedValue([
      'src/components/mobile/MobileComposer.tsx',
      'src/domain/composer.ts',
    ]);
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

  it('turns #thread and @file picks into compact removable chips without exposing raw Markdown in textarea, and sends canonical wire links', async () => {
    const pm = makePm();
    const tasks = makeTasks();
    const payloads: MobileComposerSubmitPayload[] = [];
    const onSubmit = vi.fn(async (payload: MobileComposerSubmitPayload) => {
      payloads.push(payload);
      return true;
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileComposer pm={pm} tasks={tasks} onSubmit={onSubmit} lang="zh" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;

    // Focus textarea so accessory row (`@ 文件` / `# 线程`) appears
    await act(async () => {
      textarea.focus();
      textarea.dispatchEvent(new FocusEvent('focus', { bubbles: true }));
    });

    // Tap `# 线程` trigger button
    const hashBtn = container.querySelector('[data-testid="mobile-trigger-hash"]') as HTMLButtonElement;
    expect(hashBtn).toBeTruthy();
    await act(async () => {
      hashBtn.click();
    });

    const threadCandidate = container.querySelector(
      '[data-testid="mention-chip-thread:project-a-install"]',
    ) as HTMLButtonElement;
    expect(threadCandidate).toBeTruthy();

    // Tap thread #472 candidate -> moves into compact chip strip, textarea stays empty (no raw markdown!)
    await act(async () => {
      threadCandidate.click();
    });

    expect(textarea.value).toBe('');
    expect(textarea.value).not.toContain('](thread:');

    const strip = container.querySelector('[data-testid="mobile-composer-mentions-strip"]');
    expect(strip).toBeTruthy();
    let chips = strip?.querySelectorAll('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips?.[0].textContent).toContain('#472');
    expect(chips?.[0].textContent).toContain('通过 host-a 安装移动客户端');

    // Tap `@ 文件` trigger button -> fetch repo files and pick MobileComposer.tsx
    const atBtn = container.querySelector('[data-testid="mobile-trigger-at"]') as HTMLButtonElement;
    await act(async () => {
      atBtn.click();
    });
    await flushMicrotasks();

    const fileCandidate = container.querySelector(
      '[data-testid="mention-chip-file:src/components/mobile/MobileComposer.tsx"]',
    ) as HTMLButtonElement;
    expect(fileCandidate).toBeTruthy();
    await act(async () => {
      fileCandidate.click();
    });

    chips = container.querySelectorAll('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(2);
    expect(chips[1].textContent).toContain('@MobileComposer.tsx');
    expect(textarea.value).toBe('');

    // Remove the file chip via × (keeping #472 intact)
    const removeFileBtn = chips[1].querySelector(
      '[data-testid="pending-mention-remove"]',
    ) as HTMLButtonElement;
    const pointerDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    await act(async () => {
      removeFileBtn.dispatchEvent(pointerDown);
      removeFileBtn.click();
    });
    expect(pointerDown.defaultPrevented).toBe(true);

    chips = container.querySelectorAll('[data-testid="pending-mention-chip"]');
    expect(chips).toHaveLength(1);
    expect(chips[0].getAttribute('data-mention-key')).toBe(
      'thread:project-a-install',
    );

    // Type clean Chinese message & send -> assembles canonical Markdown link wire format
    await act(async () => {
      setNativeTextareaValue(textarea, '已经装了');
    });

    const sendBtn = container.querySelector('[data-testid="mobile-send-btn"]') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    expect(payloads).toHaveLength(1);
    expect(payloads[0].text).toBe(
      '[#472 通过 host-a 安装移动客户端到 device-a](thread:project-a-install) 已经装了',
    );
    expect(payloads[0].mentions).toHaveLength(1);
    expect(container.querySelector('[data-testid="mobile-composer-mentions-strip"]')).toBeNull();
    expect(textarea.value).toBe('');
    expect(readDrafts()[draftKey('pm', pm.name, tauriBridge.getActiveHostId())]).toBeUndefined();
  });

  it('hydrates legacy raw-markdown drafts, lifts pasted links into chips, supports mention-only send, and rolls back on failure', async () => {
    const pm = makePm();
    const tasks = makeTasks();
    const dKey = draftKey('pm', pm.name, tauriBridge.getActiveHostId());

    // Legacy draft with raw Markdown link in text
    saveDraft(dKey, {
      text: '[#472 通过 host-a 安装移动客户端到 device-a](thread:project-a-install)',
    });

    const payloads: MobileComposerSubmitPayload[] = [];
    const onSubmit = vi.fn(async (payload: MobileComposerSubmitPayload) => {
      payloads.push(payload);
      return false; // simulate send failure to verify rollback
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileComposer pm={pm} tasks={tasks} onSubmit={onSubmit} lang="zh" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const textarea = container.querySelector(
      '[data-testid="mobile-composer-textarea"]',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('');
    expect(container.querySelectorAll('[data-testid="pending-mention-chip"]')).toHaveLength(1);

    // Send button is enabled even when textarea is empty (mention-only send)
    const sendBtn = container.querySelector('[data-testid="mobile-send-btn"]') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    // Paste a raw file link into mobile textarea -> lifted into second chip
    await act(async () => {
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: {
          getData: (type: string) =>
            type === 'text/plain' ? '[@composer.ts](file:src/domain/composer.ts)' : '',
        },
      });
      textarea.dispatchEvent(pasteEvent);
    });

    expect(container.querySelectorAll('[data-testid="pending-mention-chip"]')).toHaveLength(2);
    expect(textarea.value).toBe('');

    // Trigger failed send -> rolls back both chips cleanly
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    expect(payloads).toHaveLength(1);
    expect(payloads[0].text).toBe(
      '[#472 通过 host-a 安装移动客户端到 device-a](thread:project-a-install) [@composer.ts](file:src/domain/composer.ts)',
    );
    expect(container.querySelectorAll('[data-testid="pending-mention-chip"]')).toHaveLength(2);

    clearDraft(dKey);
  });
});
