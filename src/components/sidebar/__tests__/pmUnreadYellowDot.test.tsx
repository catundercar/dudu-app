// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type {
  HcTerminal,
  LedgerChangedEvent,
  LedgerEvent,
  PmRecord,
  PmStatePayload,
} from '../../../bridge/types';
import {
  EMPTY_PM_REPLY_CURSOR,
  extractLatestPmReplyCursorForProject,
  hasUnreadPmReply,
  isPmReplyEvent,
  makePmUnreadScopeKey,
  mergePmReplyCursors,
  PM_UNREAD_STORAGE_KEY,
  readStoredPmReplyCursors,
} from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import {
  getMobileProjectDotClassName,
  getMobileProjectDotState,
  getMobileProjectDotStyle,
  MobileHomeView,
  MobileShell,
  resetMobileHostAdapterStore,
} from '../../mobile';
import { Sidebar } from '../Sidebar';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makePm(overrides: Partial<PmRecord> & { name: string }): PmRecord {
  const slug = overrides.slug ?? overrides.name.replace(/^pm-/, '');
  return {
    project: slug,
    slug,
    repo: `/repos/${slug}`,
    terminal: `t-${slug}`,
    status: 'done',
    waiting: 0,
    working: 0,
    ...overrides,
  };
}

function makeTerm(address: string, pmSlug: string, state: string, termState: 'live' | 'finished' = 'live'): HcTerminal {
  return {
    address,
    labels: { pm: pmSlug },
    argv: ['claude'],
    cwd: `/repos/${pmSlug}`,
    state: termState,
    status: { state },
    created_ms: 1000,
  };
}

describe('PM unread yellow dot — domain cursors, Desktop Sidebar & Mobile Home', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let storageMap: Map<string, string>;

  beforeEach(() => {
    storageMap = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storageMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storageMap.set(key, String(value));
      },
      removeItem: (key: string) => {
        storageMap.delete(key);
      },
      clear: () => {
        storageMap.clear();
      },
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    // These scenarios model a user looking at the app: visible and focused.
    // Desktop auto-read needs real focus (jsdom reports none by default).
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    resetMobileHostAdapterStore();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    resetMobileHostAdapterStore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('domain: PM reply cursor extraction, comparison & host isolation', () => {
    it('classifies only genuine PM reply events and turn2 replied outcomes', () => {
      expect(isPmReplyEvent({ type: 'pm', text: 'Done' })).toBe(true);
      expect(isPmReplyEvent({ kind: 'pm_reply', text: 'Ready' })).toBe(true);
      expect(isPmReplyEvent({ kind: 'reply', key: 'j:alpha:12:reply', at: '2026-12-05 08:00:00' })).toBe(true);
      expect(isPmReplyEvent({ by: 'pm', text: 'Legacy' })).toBe(true);

      expect(isPmReplyEvent({ type: 'user', text: 'Hi' })).toBe(false);
      expect(isPmReplyEvent({ kind: 'prompt', key: 'j:alpha:11:prompt' })).toBe(false);
      expect(isPmReplyEvent({ kind: 'dispatch', text: 'dispatched' })).toBe(false);
      expect(isPmReplyEvent({ kind: 'report', text: 'status=review' })).toBe(false);
      expect(isPmReplyEvent({ type: 'thread', task: 'a-1' })).toBe(false);

      const abortedPm = makePm({
        name: 'pm-a',
        turn2: { last_turn: { seq: 5, outcome: 'interrupted', aborted: true, ended_ms: 9000 } },
      });
      expect(extractLatestPmReplyCursorForProject(abortedPm, [], 0)).toEqual(EMPTY_PM_REPLY_CURSOR);

      const silentPm = makePm({
        name: 'pm-a',
        turn2: { last_turn: { seq: 6, outcome: 'silent', ended_ms: 9500 } },
      });
      expect(extractLatestPmReplyCursorForProject(silentPm, [], 0)).toEqual(EMPTY_PM_REPLY_CURSOR);

      const repliedPm = makePm({
        name: 'pm-a',
        turn2: { last_turn: { id: 'turn-7', seq: 7, outcome: 'replied', ended_ms: 10_000 } },
      });
      const events: LedgerEvent[] = [
        { key: 'j:a:40:prompt', kind: 'prompt', pm: 'pm-a', at: '2026-12-05 08:00:00' },
        { key: 'j:a:41:reply', kind: 'reply', pm: 'pm-a', at: '2026-12-05 08:00:10' },
      ];
      const cursor = extractLatestPmReplyCursorForProject(repliedPm, events, 0);
      expect(cursor.turnSeq).toBe(7);
      expect(cursor.turnEndedMs).toBe(10_000);
      expect(cursor.journalSeq).toBe(41);

      // Unbaselined cold start never reports unread
      expect(hasUnreadPmReply(cursor, undefined)).toBe(false);
      // After baseline, identical cursor is read
      expect(hasUnreadPmReply(cursor, cursor)).toBe(false);
      // Newer turn triggers unread
      const nextCursor = mergePmReplyCursors(cursor, {
        ...EMPTY_PM_REPLY_CURSOR,
        turnSeq: 8,
        turnEndedMs: 20_000,
        turnId: 'turn-8',
      });
      expect(hasUnreadPmReply(nextCursor, cursor)).toBe(true);
    });

    it('isolates scope keys per hostId + projectKey', () => {
      expect(makePmUnreadScopeKey('host-a', 'pm-alpha')).toBe('host-a::pm-alpha');
      expect(makePmUnreadScopeKey('host-b', 'pm-alpha')).toBe('host-b::pm-alpha');
      expect(makePmUnreadScopeKey('', 'pm-alpha')).toBe('local::pm-alpha');
      expect(makePmUnreadScopeKey('local', 'remote-x/pm-alpha')).toBe('local::remote-x/pm-alpha');
    });

    it('defines refined breathing keyframes, soft halo, and prefers-reduced-motion fallback in theme.css', () => {
      const themeCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/theme.css'), 'utf8');

      // Gentle 2.2s–2.6s ease-in-out breathing keyframes for core & pseudo-element halo
      expect(themeCss).toMatch(/@keyframes\s+pm-unread-dot-breathe\s*\{[\s\S]*?opacity:\s*0\.72;[\s\S]*?opacity:\s*1;/);
      expect(themeCss).toMatch(/@keyframes\s+pm-unread-dot-halo\s*\{[\s\S]*?transform:\s*scale\([\d.]+\);[\s\S]*?transform:\s*scale\([\d.]+\);/);

      // Core rule & halo pseudo-element use semantic variables, calm timing, and non-layout-shifting glow
      const coreRule = /\.pm-unread-dot-breathe\s*\{[^}]*\}/.exec(themeCss)?.[0] ?? '';
      expect(coreRule).toContain('position: relative;');
      expect(coreRule).toContain('box-shadow:');
      expect(coreRule).toContain('var(--m-dot-unread, var(--ansi3))');
      expect(coreRule).toMatch(/animation:\s*pm-unread-dot-breathe\s+2\.[2-6]s\s+ease-in-out\s+infinite;/);

      const haloRule = /\.pm-unread-dot-breathe::after\s*\{[^}]*\}/.exec(themeCss)?.[0] ?? '';
      expect(haloRule).toContain("content: '';");
      expect(haloRule).toContain('pointer-events: none;');
      expect(haloRule).toContain('border-radius: var(--radius-pill);');
      expect(haloRule).toContain('radial-gradient(');
      expect(haloRule).toContain('var(--m-dot-unread, var(--ansi3))');
      expect(haloRule).toMatch(/animation:\s*pm-unread-dot-halo\s+2\.[2-6]s\s+ease-in-out\s+infinite;/);

      // Static fallback under prefers-reduced-motion: reduce
      const reducedMotionIdx = themeCss.indexOf('.pm-unread-dot-breathe {\n    animation: none');
      expect(reducedMotionIdx).toBeGreaterThan(-1);
      const reducedMotionBlock = themeCss.slice(Math.max(0, reducedMotionIdx - 140), reducedMotionIdx + 260);
      expect(reducedMotionBlock).toContain('@media (prefers-reduced-motion: reduce)');
      expect(reducedMotionBlock).toMatch(/\.pm-unread-dot-breathe\s*\{[^}]*animation:\s*none(?:\s*!important)?;/);
      expect(reducedMotionBlock).toMatch(/\.pm-unread-dot-breathe::after\s*\{[^}]*animation:\s*none(?:\s*!important)?;/);
    });
  });

  describe('Desktop Sidebar integration', () => {
    it('baselines cold-start history without false yellow, turns yellow on new PM reply, clears on click, and skips yellow on active visible project', async () => {
      let currentState: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          makePm({ name: 'pm-alpha', status: 'done' }),
          makePm({ name: 'pm-beta', status: 'idle' }),
        ],
        tasks: [],
        events: [
          { key: 'j:alpha:10:reply', kind: 'reply', pm: 'pm-alpha', at: '2026-12-05 08:00:00' },
          { key: 'j:beta:20:reply', kind: 'reply', pm: 'pm-beta', at: '2026-12-05 08:00:00' },
        ],
      };
      let currentTerms: HcTerminal[] = [
        makeTerm('t-alpha', 'alpha', 'done'),
        makeTerm('t-beta', 'beta', 'idle'),
      ];
      let ledgerListener: ((ev: LedgerChangedEvent) => void) | null = null;
      let hcListener: ((payload: { method: string; params?: Record<string, unknown> | null }) => void) | null = null;

      vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => currentState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
        terminals: currentTerms,
        machines: [],
      }));
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
        hcListener = cb as typeof hcListener;
        return () => {
          hcListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
        ledgerListener = cb;
        return () => {
          ledgerListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <Sidebar />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // 1. Cold start: existing history MUST NOT mark either project unread (yellow)
      const alphaDot = () => container.querySelector('[data-testid="sidebar-pm-dot-pm-alpha"]') as HTMLElement | null;
      const betaDot = () => container.querySelector('[data-testid="sidebar-pm-dot-pm-beta"]') as HTMLElement | null;
      const betaRow = () => container.querySelector('[data-testid="sidebar-pm-row-pm-beta"]') as HTMLElement | null;

      expect(alphaDot()?.getAttribute('data-status')).toBe('done');
      expect(alphaDot()?.classList.contains('pm-unread-dot-breathe')).toBe(false);
      expect(betaDot()?.getAttribute('data-status')).toBe('idle');
      expect(betaDot()?.classList.contains('pm-unread-dot-breathe')).toBe(false);
      expect(storageMap.has(PM_UNREAD_STORAGE_KEY)).toBe(true);

      // 2. Non-PM events (user prompt / worker report) on pm-beta MUST NOT mark unread
      currentState = {
        ...currentState,
        events: [
          ...currentState.events,
          { key: 'j:beta:21:prompt', kind: 'prompt', pm: 'pm-beta', at: '2026-12-05 08:01:00' },
          { key: 'b-1#0', kind: 'report', pm: 'pm-beta', task: 'b-1', at: '2026-12-05 08:01:05', text: 'status=review' },
        ],
      };
      await act(async () => {
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();
      expect(betaDot()?.getAttribute('data-status')).toBe('idle');

      // 3. New PM reply on currently viewed active project (pm-alpha, foreground visible) MUST auto-mark read & never turn yellow
      currentState = {
        ...currentState,
        events: [
          ...currentState.events,
          { key: 'j:alpha:11:reply', kind: 'reply', pm: 'pm-alpha', at: '2026-12-05 08:02:00' },
        ],
      };
      await act(async () => {
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();
      expect(alphaDot()?.getAttribute('data-status')).toBe('done');
      expect(readStoredPmReplyCursors()['local::pm-alpha']?.journalSeq).toBe(11);

      // 4. New PM reply on background project pm-beta MUST turn its dot yellow with clear tooltip/aria-label
      currentState = {
        ...currentState,
        events: [
          ...currentState.events,
          { key: 'j:beta:22:reply', kind: 'reply', pm: 'pm-beta', at: '2026-12-05 08:03:00' },
        ],
      };
      await act(async () => {
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();

      expect(betaDot()?.getAttribute('data-status')).toBe('unread');
      expect(betaDot()?.classList.contains('pm-unread-dot-breathe')).toBe(true);
      expect(betaDot()?.style.backgroundColor).toBe('var(--ansi3)');
      expect(betaDot()?.getAttribute('aria-label')).toBe('PM 有新回复未读');
      expect(betaDot()?.getAttribute('title')).toBe('PM 有新回复未读');
      expect(betaRow()?.getAttribute('title')).toContain('PM 有新回复未读');
      expect(alphaDot()?.getAttribute('data-status')).toBe('done');
      expect(alphaDot()?.classList.contains('pm-unread-dot-breathe')).toBe(false);

      // 5. Clicking pm-beta clears unread immediately and restores normal green ring (`idle`), while pm-alpha remains green
      await act(async () => {
        betaRow()?.click();
      });
      await flushMicrotasks();

      expect(betaDot()?.getAttribute('data-status')).toBe('idle');
      expect(betaDot()?.classList.contains('pm-unread-dot-breathe')).toBe(false);
      expect(betaRow()?.getAttribute('data-unread')).toBe('false');
      expect(alphaDot()?.getAttribute('data-status')).toBe('done');
      expect(alphaDot()?.classList.contains('pm-unread-dot-breathe')).toBe(false);
      expect(readStoredPmReplyCursors()['local::pm-beta']?.journalSeq).toBe(22);

      // 6. While window is hidden, a PM reply on the currently selected project (pm-beta) turns yellow;
      //    returning to visible clears it automatically.
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'hidden',
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      currentState = {
        ...currentState,
        events: [
          ...currentState.events,
          { key: 'j:beta:23:reply', kind: 'reply', pm: 'pm-beta', at: '2026-12-05 08:04:00' },
        ],
      };
      await act(async () => {
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();
      expect(betaDot()?.getAttribute('data-status')).toBe('unread');

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await flushMicrotasks();
      expect(betaDot()?.getAttribute('data-status')).toBe('idle');
    });

    it('preserves higher-priority states (working animation, blocked/attention, offline) over unread yellow dot', async () => {
      let currentState: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          makePm({ name: 'pm-active', status: 'done' }),
          makePm({ name: 'pm-work', status: 'working' }),
          makePm({ name: 'pm-blocked', status: 'done', waiting: 1 }),
          makePm({ name: 'pm-off', status: 'offline', terminal: '' }),
        ],
        tasks: [
          { id: 'blk-1', pm: 'pm-blocked', title: 'Need decision', status: 'blocked' },
        ],
        events: [],
      };
      let currentTerms: HcTerminal[] = [
        makeTerm('t-active', 'active', 'done'),
        makeTerm('t-work', 'work', 'working'),
        makeTerm('t-blocked', 'blocked', 'done'),
      ];
      let ledgerListener: ((ev: LedgerChangedEvent) => void) | null = null;
      let hcListener: ((payload: { method: string; params?: Record<string, unknown> | null }) => void) | null = null;

      vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => currentState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
        terminals: currentTerms,
        machines: [],
      }));
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
        hcListener = cb as typeof hcListener;
        return () => {
          hcListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
        ledgerListener = cb;
        return () => {
          ledgerListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <Sidebar />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // Expand offline group so pm-off is rendered in DOM
      const inactiveToggle = container.querySelector('[data-testid="sidebar-inactive-toggle"]') as HTMLButtonElement | null;
      await act(async () => {
        inactiveToggle?.click();
      });

      // Deliver new PM replies to pm-work, pm-blocked, and pm-off
      currentState = {
        ...currentState,
        events: [
          { type: 'pm', pm: 'pm-work', at: '2026-12-05 08:10:00', text: 'interim' },
          { type: 'pm', pm: 'pm-blocked', at: '2026-12-05 08:10:00', text: 'waiting' },
          { type: 'pm', pm: 'pm-off', at: '2026-12-05 08:10:00', text: 'last words' },
        ],
      };
      await act(async () => {
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-work"]')?.getAttribute('data-status')).toBe('working');
      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-work"]')?.classList.contains('pm-unread-dot-breathe')).toBe(false);
      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-blocked"]')?.getAttribute('data-status')).toBe('done');
      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-blocked"]')?.classList.contains('pm-unread-dot-breathe')).toBe(false);
      expect(container.querySelector('[data-testid="sidebar-pm-row-pm-blocked"]')?.getAttribute('data-unread')).toBe('false');
      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-off"]')?.getAttribute('data-status')).toBe('offline');
      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-off"]')?.classList.contains('pm-unread-dot-breathe')).toBe(false);

      // Once pm-work finishes working -> done via live hc snapshot, its unread yellow dot surfaces cleanly
      currentTerms = [
        makeTerm('t-active', 'active', 'done'),
        makeTerm('t-work', 'work', 'done'),
        makeTerm('t-blocked', 'blocked', 'done'),
      ];
      currentState = {
        ...currentState,
        pms: currentState.pms.map((p) => (p.name === 'pm-work' ? { ...p, status: 'done' } : p)),
      };
      await act(async () => {
        hcListener?.({
          method: 'snapshot',
          params: { terminals: currentTerms, machines: [] },
        });
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-work"]')?.getAttribute('data-status')).toBe('unread');
      expect(container.querySelector('[data-testid="sidebar-pm-dot-pm-work"]')?.classList.contains('pm-unread-dot-breathe')).toBe(true);

      // Also verify collapsed Sidebar compact rail displays the yellow breathing unread dot & accessible label
      const collapseBtn = container.querySelector('button[aria-label="收起侧栏"]') as HTMLButtonElement | null;
      expect(collapseBtn).toBeTruthy();
      await act(async () => {
        collapseBtn?.click();
      });
      await flushMicrotasks();
      const railDot = container.querySelector('[data-testid="sidebar-rail-pm-dot-pm-work"]') as HTMLElement | null;
      const railActiveDot = container.querySelector('[data-testid="sidebar-rail-pm-dot-pm-active"]') as HTMLElement | null;
      expect(railDot?.getAttribute('data-status')).toBe('unread');
      expect(railDot?.classList.contains('pm-unread-dot-breathe')).toBe(true);
      expect(railDot?.getAttribute('aria-label')).toBe('PM 有新回复未读');
      expect(railActiveDot?.getAttribute('data-status')).toBe('done');
      expect(railActiveDot?.classList.contains('pm-unread-dot-breathe')).toBe(false);
    });
  });

  describe('Mobile Home & Shell integration + host-switch isolation', () => {
    it('enforces Mobile project dot priority matrix (unread only on online done/idle)', () => {
      const baseRow = {
        key: 'pm-dudu',
        name: 'pm-dudu',
        label: 'dudu',
        project: 'dudu',
        repo: '/repos/dudu',
        machine: '',
        terminal: null,
        exact: true,
        status: 'done' as const,
        waiting: 0,
        working: 0,
        review: 0,
        archived: null,
        contextTokens: 50_000,
        compactTokens: 200_000,
        contextLevel: 'normal' as const,
        lastEventAtMs: 0,
        pm: null,
      };

      expect(getMobileProjectDotState(baseRow, { hasUnreadReply: true })).toBe('unread');
      expect(getMobileProjectDotClassName('unread')).toBe('pm-unread-dot-breathe');
      expect(getMobileProjectDotStyle(baseRow, { hasUnreadReply: true })).toMatchObject({
        backgroundColor: 'var(--m-dot-unread, var(--ansi3))',
      });
      expect(getMobileProjectDotState({ ...baseRow, status: 'idle' }, { hasUnreadReply: true })).toBe('unread');

      // Higher priority & non-unread states never receive unread breathing class
      expect(getMobileProjectDotState({ ...baseRow, status: 'working' }, { hasUnreadReply: true })).toBe('working');
      expect(getMobileProjectDotClassName('working')).toBe('m-dot-working');
      expect(getMobileProjectDotState({ ...baseRow, status: 'blocked' }, { hasUnreadReply: true })).toBe('blocked');
      expect(getMobileProjectDotClassName('blocked')).toBe('');
      expect(getMobileProjectDotState(baseRow, { waitingOverride: 1, hasUnreadReply: true })).toBe('blocked');
      expect(getMobileProjectDotState({ ...baseRow, contextLevel: 'over' }, { hasUnreadReply: true })).toBe('warn');
      expect(getMobileProjectDotClassName('warn')).toBe('');
      expect(getMobileProjectDotState({ ...baseRow, status: 'offline' }, { hasUnreadReply: true })).toBe('offline');
      expect(getMobileProjectDotClassName('offline')).toBe('');
      expect(getMobileProjectDotState({ ...baseRow, status: 'unknown' }, { hasUnreadReply: true })).toBe('unknown');
      expect(getMobileProjectDotClassName('unknown')).toBe('');
      expect(getMobileProjectDotClassName('done')).toBe('');
      expect(getMobileProjectDotClassName('idle')).toBe('');
    });

    it('marks new PM replies yellow on Mobile Home (even for auto-selected first project), clears on tap, and isolates unread state across hosts', async () => {
      let activeHostId = 'host-a';
      let hostEpoch = 1;
      const hostListeners = new Set<(hostId: string, epoch: number) => void>();
      let ledgerListener: ((ev: LedgerChangedEvent) => void) | null = null;

      const hostStates: Record<string, PmStatePayload> = {
        'host-a': {
          home: '/tmp/ledger-a',
          lang: 'zh',
          pms: [
            makePm({ name: 'pm-alpha', status: 'done' }),
            makePm({ name: 'pm-beta', status: 'idle' }),
          ],
          tasks: [],
          events: [
            { type: 'pm', pm: 'pm-alpha', at: '2026-12-05 08:00:00', text: 'old alpha' },
            { type: 'pm', pm: 'pm-beta', at: '2026-12-05 08:00:00', text: 'old beta' },
          ],
        },
        'host-b': {
          home: '/tmp/ledger-b',
          lang: 'zh',
          pms: [makePm({ name: 'pm-alpha', status: 'done' })],
          tasks: [],
          events: [
            { type: 'pm', pm: 'pm-alpha', at: '2026-12-05 07:50:00', text: 'host b history' },
          ],
        },
      };

      const hostTerms: Record<string, HcTerminal[]> = {
        'host-a': [
          makeTerm('t-alpha', 'alpha', 'done'),
          makeTerm('t-beta', 'beta', 'idle'),
        ],
        'host-b': [makeTerm('t-alpha', 'alpha', 'done')],
      };

      vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => activeHostId);
      vi.spyOn(tauriBridge, 'getActiveHostEpoch').mockImplementation(() => hostEpoch);
      vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation((cb) => {
        hostListeners.add(cb);
        return () => hostListeners.delete(cb);
      });
      vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => hostStates[activeHostId]);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({
        terminals: hostTerms[activeHostId],
        machines: [],
      }));
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
        ledgerListener = cb;
        return () => {
          ledgerListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      const onSelectProject = vi.fn();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <MobileHomeView
              hosts={[{ id: 'host-a', name: 'Studio A', url: 'http://10.0.0.1:7341', online: true }]}
              activeHost={{ id: 'host-a', name: 'Studio A', url: 'http://10.0.0.1:7341', online: true }}
              connectionStatus="connected"
              onOpenHostSwitcher={() => {}}
              onSelectProject={onSelectProject}
              onJumpToTriageQuestion={() => {}}
            />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      const dotOf = (key: string) =>
        container.querySelector(`[data-testid="mobile-project-dot-${key}"]`) as HTMLElement | null;
      const cardOf = (key: string) =>
        container.querySelector(`[data-testid="mobile-project-card-${key}"]`) as HTMLElement | null;

      // 1. Cold start on host-a: neither project is falsely marked yellow
      expect(dotOf('pm-alpha')?.getAttribute('data-status')).toBe('done');
      expect(dotOf('pm-beta')?.getAttribute('data-status')).toBe('idle');

      // 2. New PM reply arrives on pm-alpha while user is on Mobile Home (even though pm-alpha is activePm!)
      hostStates['host-a'] = {
        ...hostStates['host-a'],
        events: [
          ...hostStates['host-a'].events,
          { type: 'pm', pm: 'pm-alpha', at: '2026-12-05 08:05:00', text: 'New reply on alpha!' },
        ],
      };
      await act(async () => {
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();

      expect(dotOf('pm-alpha')?.getAttribute('data-status')).toBe('unread');
      expect(dotOf('pm-alpha')?.classList.contains('pm-unread-dot-breathe')).toBe(true);
      expect(dotOf('pm-alpha')?.classList.contains('m-dot-working')).toBe(false);
      expect(dotOf('pm-alpha')?.style.backgroundColor).toBe('var(--m-dot-unread, var(--ansi3))');
      expect(dotOf('pm-alpha')?.getAttribute('aria-label')).toBe('PM 有新回复未读');
      expect(dotOf('pm-beta')?.getAttribute('data-status')).toBe('idle');
      expect(dotOf('pm-beta')?.classList.contains('pm-unread-dot-breathe')).toBe(false);

      // 3. Switch to host-b (which also has a project named `pm-alpha`) -> MUST NOT inherit host-a's yellow dot!
      activeHostId = 'host-b';
      hostEpoch += 1;
      await act(async () => {
        for (const fn of hostListeners) fn(activeHostId, hostEpoch);
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();

      expect(dotOf('pm-alpha')?.getAttribute('data-status')).toBe('done');

      // 4. Switch back to host-a -> host-a's unread yellow dot on pm-alpha is preserved!
      activeHostId = 'host-a';
      hostEpoch += 1;
      await act(async () => {
        for (const fn of hostListeners) fn(activeHostId, hostEpoch);
        ledgerListener?.({ kind: 'other', paths: [] });
      });
      await flushMicrotasks();

      expect(dotOf('pm-alpha')?.getAttribute('data-status')).toBe('unread');

      // 5. Tapping pm-alpha on Mobile Home clears unread immediately and returns to green `done`
      await act(async () => {
        cardOf('pm-alpha')?.click();
      });
      await flushMicrotasks();

      expect(onSelectProject).toHaveBeenCalledWith('pm-alpha');
      expect(dotOf('pm-alpha')?.getAttribute('data-status')).toBe('done');
      expect(dotOf('pm-alpha')?.classList.contains('pm-unread-dot-breathe')).toBe(false);
    });

    it('auto-marks active conversation replies read inside MobileShell while flagging background projects on return to Home', async () => {
      let currentState: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          makePm({ name: 'pm-alpha', status: 'done' }),
          makePm({ name: 'pm-beta', status: 'done' }),
        ],
        tasks: [],
        events: [],
      };
      let ledgerListener: ((ev: LedgerChangedEvent) => void) | null = null;

      const ext = tauriBridge as unknown as Record<string, unknown>;
      const origList = ext.listRemoteHosts;
      const origActive = ext.getActiveHostId;
      const origConn = ext.getConnectionStatus;
      const origOnConn = ext.onConnectionStatusChange;

      ext.listRemoteHosts = vi.fn().mockResolvedValue([
        { id: 'host-1', name: 'Mini', url: 'http://127.0.0.1:7341', online: true },
      ]);
      ext.getActiveHostId = vi.fn().mockReturnValue('host-1');
      ext.getConnectionStatus = vi.fn().mockResolvedValue('connected');
      ext.onConnectionStatusChange = vi.fn().mockReturnValue(() => {});

      vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => currentState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
        terminals: [
          makeTerm('t-alpha', 'alpha', 'done'),
          makeTerm('t-beta', 'beta', 'done'),
        ],
        machines: [],
      });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [] });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockImplementation(async (cb) => {
        ledgerListener = cb;
        return () => {
          ledgerListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      try {
        await act(async () => {
          root = createRoot(container);
          root.render(
            <AppProvider>
              <MobileShell />
            </AppProvider>,
          );
        });
        await flushMicrotasks(8);

        // Tap pm-alpha to open conversation screen
        const alphaCard = container.querySelector('[data-testid="mobile-project-card-pm-alpha"]') as HTMLElement | null;
        expect(alphaCard).toBeTruthy();
        await act(async () => {
          alphaCard?.click();
        });
        await flushMicrotasks(6);
        expect(container.querySelector('[data-testid="mobile-shell"]')?.getAttribute('data-screen')).toBe('conversation');

        // While viewing pm-alpha conversation, both pm-alpha and pm-beta receive new PM replies
        currentState = {
          ...currentState,
          pms: currentState.pms.map((p) => ({
            ...p,
            turn2: { last_turn: { id: `${p.name}-t1`, seq: 1, outcome: 'replied', ended_ms: 1_795_867_300_000 } },
          })),
        };
        await act(async () => {
          ledgerListener?.({ kind: 'other', paths: [] });
        });
        await flushMicrotasks(6);

        // Navigate back to Mobile Home
        const backBtn = container.querySelector('[data-testid="mobile-back-btn"]') as HTMLElement | null;
        expect(backBtn).toBeTruthy();
        await act(async () => {
          backBtn?.click();
        });
        await flushMicrotasks(6);

        // pm-alpha was actively viewed -> stays green (`done`); pm-beta was in background -> yellow breathing (`unread`)!
        expect(container.querySelector('[data-testid="mobile-project-dot-pm-alpha"]')?.getAttribute('data-status')).toBe('done');
        expect(container.querySelector('[data-testid="mobile-project-dot-pm-alpha"]')?.classList.contains('pm-unread-dot-breathe')).toBe(false);
        expect(container.querySelector('[data-testid="mobile-project-dot-pm-beta"]')?.getAttribute('data-status')).toBe('unread');
        expect(container.querySelector('[data-testid="mobile-project-dot-pm-beta"]')?.classList.contains('pm-unread-dot-breathe')).toBe(true);

        // Tapping pm-beta clears its unread state when entering conversation and returning home
        const betaCard = container.querySelector('[data-testid="mobile-project-card-pm-beta"]') as HTMLElement | null;
        await act(async () => {
          betaCard?.click();
        });
        await flushMicrotasks(6);
        const backBtn2 = container.querySelector('[data-testid="mobile-back-btn"]') as HTMLElement | null;
        await act(async () => {
          backBtn2?.click();
        });
        await flushMicrotasks(6);
        expect(container.querySelector('[data-testid="mobile-project-dot-pm-beta"]')?.getAttribute('data-status')).toBe('done');
        expect(container.querySelector('[data-testid="mobile-project-dot-pm-beta"]')?.classList.contains('pm-unread-dot-breathe')).toBe(false);
      } finally {
        ext.listRemoteHosts = origList;
        ext.getActiveHostId = origActive;
        ext.getConnectionStatus = origConn;
        ext.onConnectionStatusChange = origOnConn;
      }
    });
  });
});
