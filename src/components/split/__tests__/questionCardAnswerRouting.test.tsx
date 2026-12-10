// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addOrUpdateRemoteHost,
  remoteHcAnswerQuestion,
  setActiveHostId,
} from '../../../bridge/remote';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, PmRecord, PmStatePayload, QuickSessionRecord, TaskRecord } from '../../../bridge/types';
import { AppProvider } from '../../../state/AppContext';
import { MobileQuickConversationView } from '../../mobile/MobileQuickConversationView';
import { MobileWorkbenchSheet } from '../../mobile/MobileWorkbenchSheet';
import { QuickWorkspaceView } from '../../quick/QuickWorkspaceView';
import { QuestionCard } from '../../shared';
import { SideChatTabView } from '../SideChatTabView';
import { ThreadDetailTab } from '../ThreadDetailTab';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function setNativeInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
      : Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  proto?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makePm(): PmRecord {
  return {
    name: 'pm-demo',
    project: 'demo',
    slug: 'demo',
    repo: '/tmp/demo',
    status: 'idle',
  };
}

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'demo-qcard-1',
    sourceId: 'demo-qcard-1',
    number: 101,
    pm: 'pm-demo',
    title: 'Design rollout options',
    status: 'in_progress',
    branch: 'feat/demo-qcard',
    pane: 'hc:w9',
    terminal: 'w9',
    worker: { kind: 'agy', model: 'neon' },
    updated: '2026-12-05 03:30:00',
    ...overrides,
  };
}

function makeBlockedQuestionTerminal(overrides: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address: 'w9',
    name: 'worker-demo',
    labels: { task: 'demo-qcard-1' },
    argv: ['agy'],
    cwd: '/tmp/demo',
    state: 'live',
    status: {
      state: 'blocked',
      app: 'antigravity',
      kind: 'question',
      msg: 'Which rollout scope should we build?',
    },
    created_ms: 1700000000000,
    ...overrides,
  };
}

function makeTab(taskId = 'demo-qcard-1') {
  return {
    key: `thread:${taskId}`,
    kind: 'thread' as const,
    id: taskId,
    title: '#101 Design rollout options',
    pinned: true,
    lastActiveAt: 1700000000000,
    payload: { taskId },
  };
}

function setupCommonBridgeMocks(
  sessionItems: unknown[],
  terminal: HcTerminal = makeBlockedQuestionTerminal(),
) {
  const pm = makePm();
  const task = makeTask();
  const statePayload: PmStatePayload = {
    home: '/tmp/dudu-home',
    pms: [pm],
    tasks: [task],
    events: [],
    quick_sessions: [],
  };
  vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
  vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
  vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
    platform: 'macos',
    homeDir: '/tmp',
    ledgerHome: '/tmp/dudu-home',
    hcAvailable: true,
    hcPath: '/usr/local/bin/hc',
    hcVersion: '0.1.20',
    pythonPath: '/usr/bin/python3',
    pmlibAvailable: true,
    pmlibVersion: '1.0.0',
  });
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(statePayload);
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
    terminals: [terminal],
    machines: [],
  });
  vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (subcommand) => {
    if (subcommand === 'session') {
      return {
        kind: 'agy',
        id: 'sess-1',
        started: '2026-12-05T03:00:00Z',
        ended: '',
        items: sessionItems,
        from: 0,
        offset: sessionItems.length,
        earlier: false,
      };
    }
    if (subcommand === 'log') {
      return { entries: [], earlier: 0 };
    }
    if (subcommand === 'diff') {
      return { files: [], stat: '' };
    }
    return {};
  });
  return { pm, task };
}

function ensureLocalStorage(): void {
  const existing = (globalThis as Record<string, unknown>).localStorage as Storage | undefined;
  if (existing && typeof existing.getItem === 'function' && typeof existing.clear === 'function') {
    existing.clear();
    return;
  }
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true });
  Object.defineProperty(window, 'localStorage', { value: mockStorage, configurable: true });
}

describe('Interactive QuestionCard answer routing (Desktop, Mobile & Remote Gateway)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    ensureLocalStorage();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    container?.remove();
    vi.restoreAllMocks();
    ensureLocalStorage();
  });

  it('Desktop ThreadDetailTab routes single-select worker ask_question click through hcAnswerQuestion (not plain hcSend)', async () => {
    setupCommonBridgeMocks([
      {
        type: 'tool',
        id: 'call-q1',
        name: 'ask_question',
        at: '2026-12-05T03:30:00Z',
        output: '',
        error: false,
        offset: 10,
        questions: [
          {
            header: 'Rollout Scope',
            question: 'Which rollout scope should we build?',
            options: [
              { label: '(Recommended) Full staged pipeline', description: 'All 3 stages' },
              { label: 'Stage 4 ledger only', description: 'Minimal change' },
            ],
          },
        ],
      },
    ]);

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 1,
      menuStillOpen: false,
    });
    const sendSpy = vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 0,
      stdout: '{}',
      stderr: '',
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const optA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    expect(optA).toBeTruthy();

    await act(async () => {
      optA.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        terminal: 'w9',
        answers: [
          expect.objectContaining({
            questionIndex: 0,
            optionIndices: [0],
            optionLabels: ['(Recommended) Full staged pipeline'],
            multiSelect: false,
          }),
        ],
      }),
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('Desktop ThreadDetailTab renders multi-question ask_question (3 steps) and submits all answers including custom Write-in', async () => {
    setupCommonBridgeMocks([
      {
        type: 'tool',
        id: 'call-q3',
        name: 'ask_question',
        at: '2026-12-05T03:31:00Z',
        output: '',
        error: false,
        offset: 12,
        questions: [
          {
            header: 'Scope',
            question: 'First decision?',
            options: [
              { label: '(Recommended) Full scope', description: '' },
              { label: 'Minimal scope', description: '' },
            ],
          },
          {
            header: 'Placement',
            question: 'Second decision?',
            options: [
              { label: 'Inline panel', description: '' },
              { label: 'Separate tab', description: '' },
            ],
          },
          {
            header: 'Demo',
            question: 'Third decision?',
            options: [
              { label: 'Single node', description: '' },
              { label: 'Clustered', description: '' },
            ],
          },
        ],
      },
    ]);

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 3,
      menuStillOpen: false,
    });
    const sendSpy = vi.spyOn(tauriBridge, 'hcSend');

    await act(async () => {
      root.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Q1 -> Option A
    const q0OptA = container.querySelector('[data-testid="question-sub-0-opt-A"]') as HTMLButtonElement;
    expect(q0OptA).toBeTruthy();
    await act(async () => {
      q0OptA.click();
    });

    // Q2 -> Custom Write-in
    const q1CustomBtn = container.querySelector(
      '[data-testid="question-sub-1-custom-btn"]',
    ) as HTMLButtonElement;
    expect(q1CustomBtn).toBeTruthy();
    await act(async () => {
      q1CustomBtn.click();
    });
    const q1CustomInput = container.querySelector(
      '[data-testid="question-sub-1-custom-input"]',
    ) as HTMLInputElement;
    expect(q1CustomInput).toBeTruthy();
    await act(async () => {
      setNativeInputValue(q1CustomInput, 'Keep under overview');
    });

    // Q3 -> Option B
    const q2OptB = container.querySelector('[data-testid="question-sub-2-opt-B"]') as HTMLButtonElement;
    expect(q2OptB).toBeTruthy();
    await act(async () => {
      q2OptB.click();
    });

    // Submit all 3 answers
    const submitBtn = container.querySelector('[data-testid="question-submit-btn"]') as HTMLButtonElement;
    expect(submitBtn).toBeTruthy();
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        terminal: 'w9',
        answers: [
          expect.objectContaining({
            questionIndex: 0,
            optionIndices: [0],
            optionLabels: ['(Recommended) Full scope'],
          }),
          expect.objectContaining({
            questionIndex: 1,
            optionIndices: [],
            optionLabels: [],
            customText: 'Keep under overview',
          }),
          expect.objectContaining({
            questionIndex: 2,
            optionIndices: [1],
            optionLabels: ['Clustered'],
          }),
        ],
      }),
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('Desktop ThreadDetailTab supports multi-select AskUserQuestion and rolls back cleanly on rejection', async () => {
    setupCommonBridgeMocks([
      {
        type: 'tool',
        id: 'call-multi',
        name: 'AskUserQuestion',
        at: '2026-12-05T03:32:00Z',
        output: '',
        error: false,
        offset: 14,
        questions: [
          {
            header: 'Modules',
            question: 'Select modules to enable',
            multiSelect: true,
            options: [
              { label: 'Module A', description: '' },
              { label: 'Module B', description: '' },
              { label: 'Module C', description: '' },
            ],
          },
        ],
      },
    ]);

    const answerSpy = vi
      .spyOn(tauriBridge, 'hcAnswerQuestion')
      .mockRejectedValueOnce(new Error('Terminal w9 is blocked by a non-question dialog (permission)'))
      .mockResolvedValueOnce({
        ok: true,
        mode: 'question_menu',
        answeredSteps: 1,
        menuStillOpen: false,
      });

    await act(async () => {
      root.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const optA = container.querySelector('[data-testid="question-sub-0-opt-A"]') as HTMLButtonElement;
    const optC = container.querySelector('[data-testid="question-sub-0-opt-C"]') as HTMLButtonElement;
    await act(async () => {
      optA.click();
      optC.click();
    });

    const submitBtn = container.querySelector('[data-testid="question-submit-btn"]') as HTMLButtonElement;
    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    // First attempt failed -> card stays open, error shown, and retry remains enabled
    const errEl = container.querySelector('[data-testid="question-card-error"]');
    expect(errEl?.textContent).toContain('non-question dialog (permission)');
    const submitBtnRetry = container.querySelector(
      '[data-testid="question-submit-btn"]',
    ) as HTMLButtonElement;
    expect(submitBtnRetry).toBeTruthy();
    expect(submitBtnRetry.disabled).toBe(false);

    await act(async () => {
      submitBtnRetry.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(2);
    expect(answerSpy.mock.calls[1][0].answers[0]).toEqual(
      expect.objectContaining({
        optionIndices: [0, 2],
        optionLabels: ['Module A', 'Module C'],
        multiSelect: true,
      }),
    );
  });

  it('Desktop ThreadDetailTab keeps ordinary freeform composer typing on plain hcSend (never hcAnswerQuestion)', async () => {
    setupCommonBridgeMocks([
      { type: 'text', at: '2026-12-05T03:30:00Z', text: 'Working on it.', offset: 5 },
    ]);

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion');
    const sendSpy = vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 0,
      stdout: '{}',
      stderr: '',
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      setNativeInputValue(textarea, 'Please check the edge case');
    });
    const sendBtn = container.querySelector(
      '[data-testid="thread-composer-send-btn"]',
    ) as HTMLButtonElement;
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('w9', 'Please check the edge case');
    expect(answerSpy).not.toHaveBeenCalled();
  });

  it('Mobile MobileWorkbenchSheet renders worker ask_question QuestionCard and answers via hcAnswerQuestion', async () => {
    const { task } = setupCommonBridgeMocks([
      {
        type: 'tool',
        id: 'call-mob-q',
        name: 'ask_question',
        at: '2026-12-05T03:33:00Z',
        output: '',
        error: false,
        offset: 16,
        questions: [
          {
            header: 'Mobile Decision',
            question: 'Which option for mobile?',
            options: [
              { label: '(Recommended) Option One', description: '' },
              { label: 'Option Two', description: '' },
            ],
          },
        ],
      },
    ]);

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 1,
      menuStillOpen: false,
    });
    const sendSpy = vi.spyOn(tauriBridge, 'hcSend');

    await act(async () => {
      root.render(
        <AppProvider>
          <MobileWorkbenchSheet
            open
            onClose={() => {}}
            initialTab="threads"
            initialTarget={{ kind: 'thread', taskId: task.id, nonce: 1 }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Ensure session tab is active (mobile thread detail defaults to session for live agy/claude workers)
    const sessionTabBtn = container.querySelector(
      '[data-testid="mobile-thread-tab-session"]',
    ) as HTMLButtonElement | null;
    if (sessionTabBtn) {
      await act(async () => {
        sessionTabBtn.click();
      });
      await flushMicrotasks();
    }

    const mobileOptA = container.querySelector(
      '[data-testid="mobile-question-opt-A"]',
    ) as HTMLButtonElement;
    expect(mobileOptA).toBeTruthy();

    await act(async () => {
      mobileOptA.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        terminal: 'w9',
        answers: [
          expect.objectContaining({
            questionIndex: 0,
            optionIndices: [0],
            optionLabels: ['(Recommended) Option One'],
          }),
        ],
      }),
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('Desktop ThreadDetailTab routes Composer custom answer for a worker QuestionCard through hcAnswerQuestion (customText)', async () => {
    setupCommonBridgeMocks([
      {
        type: 'tool',
        id: 'call-q-custom',
        name: 'ask_question',
        at: '2026-12-05T03:34:00Z',
        output: '',
        error: false,
        offset: 18,
        questions: [
          {
            header: 'Custom Path',
            question: 'Which path?',
            options: [
              { label: 'Option A', description: '' },
              { label: 'Option B', description: '' },
            ],
          },
        ],
      },
    ]);

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 1,
      menuStillOpen: false,
    });
    const sendSpy = vi.spyOn(tauriBridge, 'hcSend');

    await act(async () => {
      root.render(
        <AppProvider>
          <ThreadDetailTab tab={makeTab()} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Click "Answer in your own words…" button on the worker QuestionCard -> attaches answeringQuestion to Composer
    const ownBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /用自己的话回答|answer in your own words/i.test(b.textContent || ''),
    ) as HTMLButtonElement;
    expect(ownBtn).toBeTruthy();
    await act(async () => {
      ownBtn.click();
    });

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    await act(async () => {
      setNativeInputValue(textarea, 'Use option C with fallback');
    });
    const sendBtn = container.querySelector(
      '[data-testid="thread-composer-send-btn"]',
    ) as HTMLButtonElement;
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        terminal: 'w9',
        answers: [
          expect.objectContaining({
            questionIndex: 0,
            optionIndices: [],
            optionLabels: [],
            customText: 'Use option C with fallback',
          }),
        ],
      }),
    );
    expect(sendSpy).not.toHaveBeenCalled();

    // Custom answer must settle the card WITHOUT checking Option A
    const optA = container.querySelector('[data-testid="question-opt-A"]');
    expect(optA?.querySelector('svg')).toBeNull();
  });

  it('Mobile MobileWorkbenchSheet supports inline custom Write-in answer and keeps freeform composer on plain hcSend', async () => {
    const { task } = setupCommonBridgeMocks([
      {
        type: 'tool',
        id: 'call-mob-custom',
        name: 'ask_question',
        at: '2026-12-05T03:35:00Z',
        output: '',
        error: false,
        offset: 20,
        questions: [
          {
            header: 'Mobile Write-in',
            question: 'Specify custom value?',
            options: [
              { label: 'Default', description: '' },
              { label: 'Strict', description: '' },
            ],
          },
        ],
      },
    ]);

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 1,
      menuStillOpen: false,
    });
    const sendSpy = vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 0,
      stdout: '{}',
      stderr: '',
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <MobileWorkbenchSheet
            open
            onClose={() => {}}
            initialTab="threads"
            initialTarget={{ kind: 'thread', taskId: task.id, nonce: 2 }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const customBtn = container.querySelector(
      '[data-testid="mobile-question-custom-btn"]',
    ) as HTMLButtonElement;
    expect(customBtn).toBeTruthy();
    await act(async () => {
      customBtn.click();
    });

    const customInput = container.querySelector(
      '[data-testid="mobile-question-custom-input"]',
    ) as HTMLInputElement;
    expect(customInput).toBeTruthy();
    await act(async () => {
      setNativeInputValue(customInput, 'Custom mobile answer');
    });
    const customSend = container.querySelector(
      '[data-testid="mobile-question-custom-send"]',
    ) as HTMLButtonElement;
    expect(customSend).toBeTruthy();
    await act(async () => {
      customSend.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0].answers[0]).toEqual(
      expect.objectContaining({
        customText: 'Custom mobile answer',
        optionIndices: [],
      }),
    );
    expect(sendSpy).not.toHaveBeenCalled();

    // Custom answer must NOT check Option A on Mobile QuestionCard
    const mobileOptA = container.querySelector('[data-testid="mobile-question-opt-A"]');
    expect(mobileOptA?.querySelector('svg.lucide-check')).toBeNull();

    // Ordinary freeform message in MobileWorkbenchSheet worker composer still uses plain hcSend
    const workerComposer = container.querySelector('[data-testid="mobile-worker-composer"]');
    expect(workerComposer).toBeTruthy();
    const workerTextarea = workerComposer?.querySelector('textarea') as HTMLTextAreaElement;
    expect(workerTextarea).toBeTruthy();
    await act(async () => {
      setNativeInputValue(workerTextarea, 'Ordinary worker note');
    });
    const workerSendBtn = Array.from(workerComposer?.querySelectorAll('button') ?? []).find(
      (b) => !b.disabled,
    ) as HTMLButtonElement;
    expect(workerSendBtn).toBeTruthy();
    await act(async () => {
      workerSendBtn.click();
    });
    await flushMicrotasks();

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('w9', 'Ordinary worker note');
  });

  it('Remote Gateway bridge POSTs /api/v1/hc/answer-question with normalized terminal address', async () => {
    addOrUpdateRemoteHost({
      id: 'host-remote-q',
      name: 'Mac Mini',
      baseUrl: 'https://demo.example.test',
      token: 'tok-secret-123',
      pairedAt: '2026-12-05T03:00:00Z',
    });
    setActiveHostId('host-remote-q');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          mode: 'question_menu',
          answeredSteps: 1,
          menuStillOpen: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await remoteHcAnswerQuestion({
      terminal: 'hc:vps/t22',
      machine: 'vps',
      answers: [
        {
          questionIndex: 0,
          optionIndices: [1],
          optionLabels: ['Option B'],
          multiSelect: false,
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe('https://demo.example.test/api/v1/hc/answer-question');
    const parsedBody = JSON.parse(String(init?.body || '{}'));
    expect(parsedBody.terminal).toBe('vps/t22');
    expect(parsedBody.answers[0].optionIndices).toEqual([1]);
  });

  it('Desktop QuickWorkspaceView respects menuStillOpen and advances to the second question of a Quick wizard', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q7',
      labels: {},
      status: { state: 'blocked', app: 'antigravity', kind: 'question', msg: 'Step 1?' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-wizard-1',
      sourceId: 'q-wizard-1',
      title: 'Quick Wizard',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'high',
      terminal: 'q7',
      pane: 'hc:q7',
      cwd: '/tmp/quick',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-05T03:00:00Z',
      updated_at: '2026-12-05T03:30:00Z',
      last_active_ms: 1700000000000,
      question: {
        tool: 'ask_question',
        questions: [
          {
            header: 'Step 1',
            question: 'First quick question?',
            options: [
              { label: 'Quick Opt 1A', description: '' },
              { label: 'Quick Opt 1B', description: '' },
            ],
          },
          {
            header: 'Step 2',
            question: 'Second quick question?',
            options: [
              { label: 'Quick Opt 2A', description: '' },
              { label: 'Quick Opt 2B', description: '' },
            ],
          },
        ],
      },
    };

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async (subcommand) => {
      if (subcommand === 'turns') {
        return { kind: 'agy', id: 'q-wizard-1', items: [], from: 0, offset: 0, earlier: false };
      }
      if (subcommand === 'list') {
        return { sessions: [quickSession] };
      }
      return {};
    });

    const answerSpy = vi
      .spyOn(tauriBridge, 'hcAnswerQuestion')
      .mockResolvedValueOnce({
        ok: true,
        mode: 'question_menu',
        answeredSteps: 1,
        menuStillOpen: true,
        nextStep: 2,
        totalSteps: 2,
      })
      .mockResolvedValueOnce({
        ok: true,
        mode: 'question_menu',
        answeredSteps: 1,
        menuStillOpen: false,
      });

    localStorage.setItem('dudu.quick.activeId', 'q-wizard-1');
    localStorage.setItem('dudu.quick.openTabs', JSON.stringify(['q-wizard-1']));

    await act(async () => {
      root.render(
        <AppProvider>
          <QuickWorkspaceView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Click the quick session tab so the session conversation view is active
    const tabBtn = container.querySelector(
      '[data-testid="desktop-quick-tab-q-wizard-1"]',
    ) as HTMLButtonElement | null;
    expect(tabBtn).toBeTruthy();
    await act(async () => {
      tabBtn!.click();
    });
    await flushMicrotasks();

    const qCard = container.querySelector('[data-testid="desktop-quick-question-card"]');
    expect(qCard?.textContent).toContain('First quick question?');
    expect(qCard?.textContent).toContain('Second quick question?');

    const q0OptA = container.querySelector('[data-testid="question-sub-0-opt-A"]') as HTMLButtonElement;
    const q1OptB = container.querySelector('[data-testid="question-sub-1-opt-B"]') as HTMLButtonElement;
    const submitBtn = container.querySelector('[data-testid="question-submit-btn"]') as HTMLButtonElement;
    expect(q0OptA).toBeTruthy();
    expect(q1OptB).toBeTruthy();
    expect(submitBtn).toBeTruthy();

    await act(async () => {
      q0OptA.click();
      q1OptB.click();
    });
    await flushMicrotasks();

    // First submit returns menuStillOpen: true -> card MUST remain open & interactive
    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0].answers).toEqual([
      expect.objectContaining({ questionIndex: 0, optionIndices: [0], optionLabels: ['Quick Opt 1A'] }),
      expect.objectContaining({ questionIndex: 1, optionIndices: [1], optionLabels: ['Quick Opt 2B'] }),
    ]);
    const stillOpenBtn = container.querySelector('[data-testid="question-submit-btn"]') as HTMLButtonElement | null;
    expect(stillOpenBtn).not.toBeNull();
    expect(stillOpenBtn?.disabled).toBe(false);

    // Second submit returns menuStillOpen: false -> card settles (submit button disappears, options disabled, summary shown)
    await act(async () => {
      stillOpenBtn!.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="question-submit-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="question-answered-summary"]')?.textContent).toContain('Quick Opt 1A');
    expect(
      (container.querySelector('[data-testid="question-sub-0-opt-A"]') as HTMLButtonElement | null)?.disabled,
    ).toBe(true);
  });

  it('Mobile MobileQuickConversationView renders multi-question QuestionCard, respects menuStillOpen, and settles on completion', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q8',
      labels: {},
      status: { state: 'blocked', app: 'antigravity', kind: 'question', msg: 'Step 1?' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-mob-wizard',
      sourceId: 'q-mob-wizard',
      title: 'Mobile Quick Wizard',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'high',
      terminal: 'q8',
      pane: 'hc:q8',
      cwd: '/tmp/quick',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-05T03:00:00Z',
      updated_at: '2026-12-05T03:30:00Z',
      last_active_ms: 1700000000000,
      question: {
        tool: 'ask_question',
        questions: [
          {
            header: 'Step 1',
            question: 'Mobile Q1?',
            options: [{ label: 'Mob 1A', description: '' }],
          },
          {
            header: 'Step 2',
            question: 'Mobile Q2?',
            options: [{ label: 'Mob 2A', description: '' }],
          },
        ],
      },
    };

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      kind: 'agy',
      id: 'q-mob-wizard',
      items: [],
      from: 0,
      offset: 0,
      earlier: false,
    });

    const answerSpy = vi
      .spyOn(tauriBridge, 'hcAnswerQuestion')
      .mockResolvedValueOnce({
        ok: true,
        mode: 'question_menu',
        answeredSteps: 1,
        menuStillOpen: true,
        nextStep: 2,
        totalSteps: 2,
      })
      .mockResolvedValueOnce({
        ok: true,
        mode: 'question_menu',
        answeredSteps: 2,
        menuStillOpen: false,
      });

    await act(async () => {
      root.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-mob-wizard"
            initialSession={quickSession}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const q0OptA = container.querySelector('[data-testid="mobile-question-sub-0-opt-A"]') as HTMLButtonElement;
    const q1OptA = container.querySelector('[data-testid="mobile-question-sub-1-opt-A"]') as HTMLButtonElement;
    const submitBtn = container.querySelector('[data-testid="mobile-question-submit-btn"]') as HTMLButtonElement;
    expect(q0OptA).toBeTruthy();
    expect(q1OptA).toBeTruthy();
    expect(submitBtn).toBeTruthy();

    await act(async () => {
      q0OptA.click();
      q1OptA.click();
    });
    await flushMicrotasks();

    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    // First submit returns menuStillOpen: true -> remains open
    const stillOpenBtn = container.querySelector('[data-testid="mobile-question-submit-btn"]') as HTMLButtonElement | null;
    expect(stillOpenBtn).not.toBeNull();

    await act(async () => {
      stillOpenBtn!.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="mobile-question-submit-btn"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="mobile-question-answered-summary"]')?.textContent,
    ).toContain('Mob 1A');
  });

  it('Desktop QuickWorkspaceView renders inline agy ask_question even with trailing prompts_pending and routes via hcAnswerQuestion without duplicating cards', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q9',
      labels: { quick: 'q-inline-1', 'dudu.role': 'quick' },
      // Even when hc terminal status.kind is empty, Quick QuestionCard MUST still use hcAnswerQuestion!
      status: { state: 'blocked', app: 'antigravity', msg: 'Waiting for selection' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-inline-1',
      sourceId: 'q-inline-1',
      title: 'Synthetic Package Picker',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'medium',
      terminal: 'q9',
      pane: 'hc:q9',
      cwd: '/tmp/quick-inline',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-06T10:00:00Z',
      updated_at: '2026-12-06T10:01:00Z',
      last_active_ms: 1700000000000,
      question: null,
    };

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      kind: 'agy',
      id: 'q-inline-1',
      items: [
        { type: 'user', text: 'Install synthetic runtime package' },
        {
          type: 'tool',
          id: 'call-syn-ask',
          name: 'ask_question',
          output: '',
          questions: [
            {
              header: 'Question 1/1',
              question: 'Choose a synthetic package variant to install:',
              options: [
                { label: '(Recommended) acme/synth-alpha', description: '12 GB full build' },
                { label: 'acme/synth-beta', description: '14 GB debug build' },
                { label: 'acme/synth-gamma', description: '9 GB compact build' },
              ],
            },
          ],
        },
      ],
      prompts_pending: [{ msg_id: 'm-1', text: '1', ts_ms: 1700000001000 }],
      pending_question: {
        tool: 'ask_question',
        source: 'transcript',
        input: {
          questions: [
            {
              header: 'Question 1/1',
              question: 'Choose a synthetic package variant to install:',
              options: [
                { label: '(Recommended) acme/synth-alpha', description: '12 GB full build' },
                { label: 'acme/synth-beta', description: '14 GB debug build' },
                { label: 'acme/synth-gamma', description: '9 GB compact build' },
              ],
            },
          ],
        },
      },
      from: 0,
      offset: 2,
      earlier: false,
    });

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 1,
      menuStillOpen: false,
    });
    const execSpy = vi.spyOn(tauriBridge, 'pmExec');

    localStorage.setItem('dudu.quick.activeId', 'q-inline-1');
    localStorage.setItem('dudu.quick.openTabs', JSON.stringify(['q-inline-1']));

    await act(async () => {
      root.render(
        <AppProvider>
          <QuickWorkspaceView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const tabBtn = container.querySelector('[data-testid="desktop-quick-tab-q-inline-1"]') as HTMLButtonElement | null;
    if (tabBtn) {
      await act(async () => {
        tabBtn.click();
      });
      await flushMicrotasks();
    }

    // Must render exactly ONE QuestionCard (deduplicated between inline turn & pending_question)
    const cards = container.querySelectorAll('[data-testid="desktop-quick-question-card"]');
    expect(cards.length).toBe(1);
    expect(cards[0].textContent).toContain('Choose a synthetic package variant to install:');
    expect(cards[0].textContent).toContain('acme/synth-alpha');
    expect(cards[0].textContent).toContain('12 GB full build');
    expect(cards[0].textContent).toContain('acme/synth-beta');
    expect(cards[0].textContent).toContain('acme/synth-gamma');
    // Must NOT show deceptive green working spinner while blocked on open question card
    expect(container.querySelector('[data-testid="desktop-quick-working-indicator"]')).toBeNull();

    const optB = container.querySelector('[data-testid="question-opt-B"]') as HTMLButtonElement;
    expect(optB).toBeTruthy();
    await act(async () => {
      optB.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        terminal: 'q9',
        answers: [
          expect.objectContaining({
            questionIndex: 0,
            optionIndices: [1],
            optionLabels: ['acme/synth-beta'],
          }),
        ],
      }),
    );
    expect(execSpy).not.toHaveBeenCalled();
    // Settled after answering -> buttons disabled
    expect((container.querySelector('[data-testid="question-opt-B"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('Desktop QuickWorkspaceView renders live-screen pending_question fallback and submits custom Write-in via hcAnswerQuestion', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q10',
      labels: { quick: 'q-screen-1', 'dudu.role': 'quick' },
      status: { state: 'blocked', app: 'antigravity', kind: 'question' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-screen-1',
      sourceId: 'q-screen-1',
      title: 'Screen Fallback Question',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'medium',
      terminal: 'q10',
      pane: 'hc:q10',
      cwd: '/tmp/quick-screen',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-06T10:00:00Z',
      updated_at: '2026-12-06T10:01:00Z',
      last_active_ms: 1700000000000,
      question: null,
    };

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      lang: 'en',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      kind: 'agy',
      id: 'q-screen-1',
      items: [{ type: 'user', text: 'Pick runtime' }],
      pending_question: {
        tool: 'ask_question',
        source: 'screen',
        input: {
          questions: [
            {
              header: 'Question 1/1',
              question: 'Pick a synthetic deployment mode:',
              multiSelect: false,
              options: [
                { label: 'Local container', recommended: true },
                { label: 'Remote host' },
              ],
            },
          ],
        },
      },
      from: 0,
      offset: 1,
      earlier: false,
    });

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 1,
      menuStillOpen: false,
    });

    localStorage.setItem('dudu.quick.activeId', 'q-screen-1');
    localStorage.setItem('dudu.quick.openTabs', JSON.stringify(['q-screen-1']));

    await act(async () => {
      root.render(
        <AppProvider>
          <QuickWorkspaceView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const tabBtn = container.querySelector('[data-testid="desktop-quick-tab-q-screen-1"]') as HTMLButtonElement | null;
    if (tabBtn) {
      await act(async () => {
        tabBtn.click();
      });
      await flushMicrotasks();
    }

    const customBtn = container.querySelector('[data-testid="question-custom-btn"]') as HTMLButtonElement;
    expect(customBtn).toBeTruthy();
    await act(async () => {
      customBtn.click();
    });
    const customInput = container.querySelector('[data-testid="question-custom-input"]') as HTMLInputElement;
    expect(customInput).toBeTruthy();
    await act(async () => {
      setNativeInputValue(customInput, 'Use air-gapped runner');
    });
    const sendBtn = container.querySelector('[data-testid="question-custom-send"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0].answers[0]).toEqual(
      expect.objectContaining({
        customText: 'Use air-gapped runner',
        optionIndices: [],
      }),
    );
    expect(container.querySelector('[data-testid="question-answered-summary"]')?.textContent).toContain(
      'Use air-gapped runner',
    );
  });

  it('Desktop SideChatTabView renders interactive QuestionCard directly and submits selection via hcAnswerQuestion', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q11',
      labels: { quick: 'q-side-1', 'dudu.role': 'quick' },
      status: { state: 'blocked', app: 'antigravity', kind: 'question' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-side-1',
      sourceId: 'q-side-1',
      title: 'Side Chat Question',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'medium',
      terminal: 'q11',
      pane: 'hc:q11',
      cwd: '/tmp/quick-side',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-06T10:00:00Z',
      updated_at: '2026-12-06T10:01:00Z',
      last_active_ms: 1700000000000,
      question: null,
    };

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      lang: 'zh',
      pms: [makePm()],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockResolvedValue({
      kind: 'agy',
      id: 'q-side-1',
      items: [
        {
          type: 'tool',
          id: 'call-side-q',
          name: 'ask_question',
          output: '',
          questions: [
            {
              header: 'Question 1/1',
              question: 'Pick side-chat output format:',
              options: [
                { label: '(Recommended) Markdown table', description: '' },
                { label: 'JSON summary', description: '' },
              ],
            },
          ],
        },
      ],
      from: 0,
      offset: 1,
      earlier: false,
    });

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockResolvedValue({
      ok: true,
      mode: 'question_menu',
      answeredSteps: 1,
      menuStillOpen: false,
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <SideChatTabView
            tab={{
              key: 'side-chat:1',
              kind: 'side-chat',
              id: 'side-chat',
              title: 'Side Chat',
              pinned: false,
              lastActiveAt: 0,
              payload: { quickId: 'q-side-1' },
            }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const card = container.querySelector('[data-testid="side-chat-question-card"]');
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain('Pick side-chat output format:');
    const optA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    expect(optA).toBeTruthy();

    await act(async () => {
      optA.click();
    });
    await flushMicrotasks();

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0].answers[0]).toEqual(
      expect.objectContaining({
        optionIndices: [0],
        optionLabels: ['Markdown table'],
      }),
    );
    expect((container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('Desktop QuickWorkspaceView answers sequential Question 1/3 -> 2/3 -> 3/3 (including custom write-in) without lockup', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q-seq',
      labels: { quick: 'q-seq-1', 'dudu.role': 'quick' },
      status: { state: 'blocked', app: 'antigravity', kind: 'question', msg: 'Question 1/3' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-seq-1',
      sourceId: 'q-seq-1',
      title: 'Flywheel Design Review',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'high',
      terminal: 'q-seq',
      pane: 'hc:q-seq',
      cwd: '/tmp/quick-seq',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-07T08:00:00Z',
      updated_at: '2026-12-07T08:05:00Z',
      last_active_ms: 1700000000000,
      question: null,
    };

    const stepPayloads = [
      {
        tool: 'ask_question',
        source: 'screen',
        input: {
          questions: [
            {
              header: 'Question 1/3',
              question: '第一题：目标范围选哪项？',
              questionIndex: 0,
              step: 1,
              totalSteps: 3,
              options: [
                { label: '范围 Alpha', recommended: true },
                { label: '范围 Beta' },
              ],
            },
          ],
        },
      },
      {
        tool: 'ask_question',
        source: 'screen',
        input: {
          questions: [
            {
              header: 'Question 2/3',
              question: '飞轮的信号与标签采集，你倾向哪种侵入度？',
              questionIndex: 1,
              step: 2,
              totalSteps: 3,
              options: [
                { label: '隐式动作归因 + Reviewer 微结构化', recommended: true },
                { label: '纯隐式零侵入' },
                { label: '显式轻量打标' },
              ],
            },
          ],
        },
      },
      {
        tool: 'ask_question',
        source: 'screen',
        input: {
          questions: [
            {
              header: 'Question 3/3',
              question: '第三题：需要额外补充什么约束？',
              questionIndex: 2,
              step: 3,
              totalSteps: 3,
              options: [
                { label: '默认即可', recommended: true },
                { label: '严格审计' },
              ],
            },
          ],
        },
      },
    ];

    let liveStep = 0;

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async () => ({
      kind: 'agy',
      id: 'q-seq-1',
      items: [{ type: 'user', text: '帮我分析飞轮设计' }],
      ...(liveStep < stepPayloads.length ? { pending_question: stepPayloads[liveStep] } : {}),
      from: 0,
      offset: 1,
      earlier: false,
    }));

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockImplementation(async (req) => {
      const qIdx = req.answers[0]?.questionIndex;
      // Enforce the exact Rust invariant: step index MUST match liveStep!
      if (qIdx !== liveStep) {
        throw new Error(`Question step mismatch: expected ${liveStep}, got ${String(qIdx)}`);
      }
      liveStep += 1;
      const stillOpen = liveStep < stepPayloads.length;
      return {
        ok: true,
        mode: 'question_menu',
        answeredSteps: 1,
        menuStillOpen: stillOpen,
        ...(stillOpen ? { nextStep: liveStep + 1, totalSteps: stepPayloads.length } : {}),
      };
    });

    localStorage.setItem('dudu.quick.activeId', 'q-seq-1');
    localStorage.setItem('dudu.quick.openTabs', JSON.stringify(['q-seq-1']));

    await act(async () => {
      root.render(
        <AppProvider>
          <QuickWorkspaceView />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const tabBtn = container.querySelector('[data-testid="desktop-quick-tab-q-seq-1"]') as HTMLButtonElement | null;
    if (tabBtn) {
      await act(async () => {
        tabBtn.click();
      });
      await flushMicrotasks();
    }

    // ---- Question 1/3 -> click A ----
    const card1 = container.querySelector('[data-testid="desktop-quick-question-card"]');
    expect(card1?.textContent).toContain('Question 1/3');
    const q1OptA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    expect(q1OptA.disabled).toBe(false);

    await act(async () => {
      q1OptA.click();
    });
    await flushMicrotasks(12);

    expect(answerSpy).toHaveBeenCalledTimes(1);
    expect(answerSpy.mock.calls[0][0].answers[0]).toEqual(
      expect.objectContaining({
        questionIndex: 0,
        optionIndices: [0],
        optionLabels: ['范围 Alpha'],
      }),
    );

    // ---- Question 2/3 -> verify ALL options clickable, no disabled/chosen lock -> click B ----
    const card2 = container.querySelector('[data-testid="desktop-quick-question-card"]');
    expect(card2?.textContent).toContain('Question 2/3');
    expect(card2?.textContent).toContain('飞轮的信号与标签采集，你倾向哪种侵入度？');
    const q2OptA = container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement;
    const q2OptB = container.querySelector('[data-testid="question-opt-B"]') as HTMLButtonElement;
    const q2OptC = container.querySelector('[data-testid="question-opt-C"]') as HTMLButtonElement;
    expect(q2OptA.disabled).toBe(false);
    expect(q2OptB.disabled).toBe(false);
    expect(q2OptC.disabled).toBe(false);
    expect(container.querySelector('[data-testid="question-card-error"]')).toBeNull();

    await act(async () => {
      q2OptB.click();
    });
    await flushMicrotasks(12);

    expect(answerSpy).toHaveBeenCalledTimes(2);
    expect(answerSpy.mock.calls[1][0].answers[0]).toEqual(
      expect.objectContaining({
        questionIndex: 1,
        optionIndices: [1],
        optionLabels: ['纯隐式零侵入'],
      }),
    );

    // ---- Question 3/3 -> open inline custom answer input & submit -> settles ----
    const card3 = container.querySelector('[data-testid="desktop-quick-question-card"]');
    expect(card3?.textContent).toContain('Question 3/3');
    const customBtn = container.querySelector('[data-testid="question-custom-btn"]') as HTMLButtonElement;
    expect(customBtn).toBeTruthy();
    expect(customBtn.disabled).toBe(false);

    await act(async () => {
      customBtn.click();
    });
    await flushMicrotasks();

    const customInput = container.querySelector('[data-testid="question-custom-input"]') as HTMLInputElement;
    const customSend = container.querySelector('[data-testid="question-custom-send"]') as HTMLButtonElement;
    expect(customInput).toBeTruthy();
    await act(async () => {
      setNativeInputValue(customInput, '只保留只读审计日志');
    });
    await flushMicrotasks();
    expect(customSend.disabled).toBe(false);

    await act(async () => {
      customSend.click();
    });
    await flushMicrotasks(12);

    expect(answerSpy).toHaveBeenCalledTimes(3);
    expect(answerSpy.mock.calls[2][0].answers[0]).toEqual(
      expect.objectContaining({
        questionIndex: 2,
        optionIndices: [],
        optionLabels: [],
        customText: '只保留只读审计日志',
      }),
    );
    expect(container.querySelector('[data-testid="desktop-quick-question-card"]')).toBeNull();
  });

  it('Desktop SideChatTabView answers sequential Question 1/3 -> 2/3 -> 3/3 cleanly', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q-side-seq',
      labels: { quick: 'q-side-seq', 'dudu.role': 'quick' },
      status: { state: 'blocked', app: 'antigravity', kind: 'question', msg: 'Question 1/3' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-side-seq',
      sourceId: 'q-side-seq',
      title: 'Side Chat Wizard',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'medium',
      terminal: 'q-side-seq',
      pane: 'hc:q-side-seq',
      cwd: '/tmp/quick-side-seq',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-07T08:10:00Z',
      updated_at: '2026-12-07T08:11:00Z',
      last_active_ms: 1700000000000,
      question: null,
    };

    const steps = [
      { header: 'Question 1/3', question: 'Side Q1?', options: [{ label: 'S1-A', recommended: true }, { label: 'S1-B' }] },
      { header: 'Question 2/3', question: 'Side Q2?', options: [{ label: 'S2-A', recommended: true }, { label: 'S2-B' }] },
      { header: 'Question 3/3', question: 'Side Q3?', options: [{ label: 'S3-A' }, { label: 'S3-B' }, { label: 'S3-C' }] },
    ];
    let liveStep = 0;

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async () => ({
      kind: 'agy',
      id: 'q-side-seq',
      items: [],
      ...(liveStep < steps.length
        ? {
            pending_question: {
              tool: 'ask_question',
              source: 'screen',
              input: { questions: [steps[liveStep]] },
            },
          }
        : {}),
      from: 0,
      offset: 0,
      earlier: false,
    }));

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockImplementation(async (req) => {
      if (req.answers[0]?.questionIndex !== liveStep) {
        throw new Error(`SideChat step mismatch: expected ${liveStep}, got ${String(req.answers[0]?.questionIndex)}`);
      }
      liveStep += 1;
      const stillOpen = liveStep < steps.length;
      return {
        ok: true,
        mode: 'question_menu',
        answeredSteps: 1,
        menuStillOpen: stillOpen,
        ...(stillOpen ? { nextStep: liveStep + 1, totalSteps: steps.length } : {}),
      };
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <SideChatTabView
            tab={{
              key: 'side-chat:seq',
              kind: 'side-chat',
              id: 'side-chat',
              title: 'Side Chat',
              pinned: false,
              lastActiveAt: 0,
              payload: { quickId: 'q-side-seq' },
            }}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Q1/3 -> click A
    expect(container.querySelector('[data-testid="side-chat-question-card"]')?.textContent).toContain('Question 1/3');
    await act(async () => {
      (container.querySelector('[data-testid="question-opt-A"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks(12);

    // Q2/3 -> all buttons enabled -> click B
    expect(container.querySelector('[data-testid="side-chat-question-card"]')?.textContent).toContain('Question 2/3');
    const q2B = container.querySelector('[data-testid="question-opt-B"]') as HTMLButtonElement;
    expect(q2B.disabled).toBe(false);
    await act(async () => {
      q2B.click();
    });
    await flushMicrotasks(12);

    // Q3/3 -> click C -> settles
    expect(container.querySelector('[data-testid="side-chat-question-card"]')?.textContent).toContain('Question 3/3');
    const q3C = container.querySelector('[data-testid="question-opt-C"]') as HTMLButtonElement;
    expect(q3C.disabled).toBe(false);
    await act(async () => {
      q3C.click();
    });
    await flushMicrotasks(12);

    expect(answerSpy).toHaveBeenCalledTimes(3);
    expect(answerSpy.mock.calls.map((c) => c[0].answers[0].questionIndex)).toEqual([0, 1, 2]);
    expect(answerSpy.mock.calls.map((c) => c[0].answers[0].optionLabels)).toEqual([
      ['S1-A'],
      ['S2-B'],
      ['S3-C'],
    ]);
  });

  it('Mobile MobileQuickConversationView answers sequential Question 1/3 -> 2/3 -> 3/3 (with custom answer) without lockup', async () => {
    const quickTerm = makeBlockedQuestionTerminal({
      address: 'q-mob-seq',
      labels: { quick: 'q-mob-seq', 'dudu.role': 'quick' },
      status: { state: 'blocked', app: 'antigravity', kind: 'question', msg: 'Question 1/3' },
    });
    const quickSession: QuickSessionRecord = {
      id: 'q-mob-seq',
      sourceId: 'q-mob-seq',
      title: 'Mobile Sequential Wizard',
      title_source: 'user',
      profile: 'neon',
      kind: 'agy',
      model: 'neon',
      effort: 'high',
      terminal: 'q-mob-seq',
      pane: 'hc:q-mob-seq',
      cwd: '/tmp/quick-mob-seq',
      status: 'blocked',
      turn_count: 1,
      scratch_files_count: 0,
      created_at: '2026-12-07T08:15:00Z',
      updated_at: '2026-12-07T08:16:00Z',
      last_active_ms: 1700000000000,
      question: null,
    };

    const steps = [
      { header: 'Question 1/3', question: 'Mob Seq Q1?', options: [{ label: 'M1-A', recommended: true }, { label: 'M1-B' }] },
      { header: 'Question 2/3', question: 'Mob Seq Q2?', options: [{ label: 'M2-A', recommended: true }, { label: 'M2-B' }] },
      { header: 'Question 3/3', question: 'Mob Seq Q3?', options: [{ label: 'M3-A', recommended: true }, { label: 'M3-B' }] },
    ];
    let liveStep = 0;

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [quickSession],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [quickTerm],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmQuickQuery').mockImplementation(async () => ({
      kind: 'agy',
      id: 'q-mob-seq',
      items: [],
      ...(liveStep < steps.length
        ? {
            pending_question: {
              tool: 'ask_question',
              source: 'screen',
              input: { questions: [steps[liveStep]] },
            },
          }
        : {}),
      from: 0,
      offset: 0,
      earlier: false,
    }));

    const answerSpy = vi.spyOn(tauriBridge, 'hcAnswerQuestion').mockImplementation(async (req) => {
      if (req.answers[0]?.questionIndex !== liveStep) {
        throw new Error(`Mobile step mismatch: expected ${liveStep}, got ${String(req.answers[0]?.questionIndex)}`);
      }
      liveStep += 1;
      const stillOpen = liveStep < steps.length;
      return {
        ok: true,
        mode: 'question_menu',
        answeredSteps: 1,
        menuStillOpen: stillOpen,
        ...(stillOpen ? { nextStep: liveStep + 1, totalSteps: steps.length } : {}),
      };
    });

    await act(async () => {
      root.render(
        <AppProvider>
          <MobileQuickConversationView
            quickId="q-mob-seq"
            initialSession={quickSession}
            onBack={() => {}}
            onPromoted={() => {}}
            onDeleted={() => {}}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Q1/3 -> tap A
    expect(container.querySelector('[data-testid="quick-question-card"]')?.textContent).toContain('Question 1/3');
    await act(async () => {
      (container.querySelector('[data-testid="mobile-question-opt-A"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks(12);

    // Q2/3 -> verify enabled -> tap B
    expect(container.querySelector('[data-testid="quick-question-card"]')?.textContent).toContain('Question 2/3');
    const mobQ2B = container.querySelector('[data-testid="mobile-question-opt-B"]') as HTMLButtonElement;
    expect(mobQ2B.disabled).toBe(false);
    await act(async () => {
      mobQ2B.click();
    });
    await flushMicrotasks(12);

    // Q3/3 -> custom input -> send -> settles
    expect(container.querySelector('[data-testid="quick-question-card"]')?.textContent).toContain('Question 3/3');
    await act(async () => {
      (container.querySelector('[data-testid="mobile-question-custom-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    const mobInput = container.querySelector('[data-testid="mobile-question-custom-input"]') as HTMLInputElement;
    const mobSend = container.querySelector('[data-testid="mobile-question-custom-send"]') as HTMLButtonElement;
    await act(async () => {
      setNativeInputValue(mobInput, '移动端自定义回答');
    });
    await flushMicrotasks();
    await act(async () => {
      mobSend.click();
    });
    await flushMicrotasks(12);

    expect(answerSpy).toHaveBeenCalledTimes(3);
    expect(answerSpy.mock.calls.map((c) => c[0].answers[0].questionIndex)).toEqual([0, 1, 2]);
    expect(answerSpy.mock.calls[2][0].answers[0].customText).toBe('移动端自定义回答');
    expect(container.querySelector('[data-testid="quick-question-card"]')).toBeNull();
  });

  it('QuestionCard resets local custom/draft state when question transitions without remounting', async () => {
    const onSelectOption = vi.fn();
    const onSubmitAnswers = vi.fn();

    const q1 = {
      kind: 'question' as const,
      key: 'q-reused',
      at: '',
      task: 'quick',
      numTag: '',
      title: 'Question 1/3',
      text: 'Step 1?',
      options: ['A1', 'B1'],
      optionNotes: ['', ''],
      notes: ['', ''],
      recommended: true,
      recommendedIndex: 0,
      questionIndex: 0,
      open: true,
      chosen: -1,
      answered: false,
      links: [],
    };
    const q2 = {
      ...q1,
      title: 'Question 2/3',
      text: 'Step 2?',
      options: ['A2', 'B2'],
      questionIndex: 1,
    };

    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/tmp',
      ledgerHome: '/tmp/dudu-home',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.20',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '1.0.0',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/tmp/dudu-home',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
      quick_sessions: [],
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});

    await act(async () => {
      root.render(
        <AppProvider>
          <QuestionCard
            question={q1}
            lang="zh"
            onSelectOption={onSelectOption}
            onSubmitAnswers={onSubmitAnswers}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      (container.querySelector('[data-testid="question-custom-btn"]') as HTMLButtonElement).click();
    });
    const input1 = container.querySelector('[data-testid="question-custom-input"]') as HTMLInputElement;
    expect(input1).toBeTruthy();
    await act(async () => {
      setNativeInputValue(input1, 'stale draft');
    });
    expect(input1.value).toBe('stale draft');

    // Re-render same QuestionCard instance (same React key) with Question 2/3 -> custom box MUST reset closed
    await act(async () => {
      root.render(
        <AppProvider>
          <QuestionCard
            question={q2}
            lang="zh"
            onSelectOption={onSelectOption}
            onSubmitAnswers={onSubmitAnswers}
          />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="question-custom-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="question-custom-btn"]')).toBeTruthy();
    const q2OptB = container.querySelector('[data-testid="question-opt-B"]') as HTMLButtonElement;
    expect(q2OptB.disabled).toBe(false);
  });
});
