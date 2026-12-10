import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  MessageCirclePlus,
  Plus,
  Search,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, TaskRecord } from '../../bridge/types';
import {
  ageFrom,
  buildTaskTree,
  collectProjectHelpers,
  filterLiveProjectSessions,
  formatDepRef,
  inlineAgentBadgeParts,
  machineClockOffsetMs,
  makeSideTabKey,
  mentionFromTask,
  type ProjectHelperItem,
  projectFolders,
  quickEngineDisplay,
  quickProjectSlugForPm,
  quickSessionForTerminal,
  quickSessionMachine,
  quickSessionsForProject,
  type ProjectThreadRow,
  t,
  type TaskTreeNode,
  terminalLiveStatus,
  type ThreadAgentEntry,
  threadAgentLayout,
  threadDotStatus,
  threadListDeps,
  threadFolderBadge,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { normalizeAgentKind } from '../shared/AgentBadge';
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import { CollapsibleGroupHeader, useThreadSectionPrefs } from '../ui';
import { useTaskContextMenu } from './useTaskContextMenu';
import { resolvePmSlug } from './splitUtils';
import { formatHelperStateLabel, helperOutputExcerpt } from './helperOutput';
import styles from './ThreadsIndexView.module.css';

const FINISHED_INITIAL_LIMIT = 6;
const FINISHED_PAGE_LIMIT = 30;

export interface ThreadsIndexViewProps {
  panelWidth?: number;
}

function AgentProgramGlyph({ kind, size = 11, muted = false }: { kind: string; size?: number; muted?: boolean }) {
  const normalized = normalizeAgentKind(kind);
  const color = muted
    ? 'var(--dim)'
    : normalized === 'claude'
      ? 'var(--blocked)'
      : normalized === 'codex'
        ? 'var(--ansi2)'
        : normalized === 'pi'
          ? 'var(--ansi5)'
          : normalized === 'agy'
            ? 'var(--accent)'
            : 'var(--muted)';

  switch (normalized) {
    case 'claude':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ color, flexShrink: 0 }}>
          <path
            d="M7 1.5V12.5M1.5 7H12.5M3.1 3.1L10.9 10.9M10.9 3.1L3.1 10.9"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'codex':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ color, flexShrink: 0 }}>
          <path
            d="M4.8 4L1.8 7L4.8 10M9.2 4L12.2 7L9.2 10"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'pi':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ color, flexShrink: 0 }}>
          <path
            d="M2.5 3.6H11.5M5 3.6V10.8M9 3.6V9.2C9 10.1 9.5 10.6 10.4 10.6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'agy':
      return (
        <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ color, flexShrink: 0 }}>
          <path
            d="M7 1.8L11.6 11.8H9.55L7 6.1L4.45 11.8H2.4L7 1.8Z"
            fill="currentColor"
          />
        </svg>
      );
    default:
      return <Terminal size={size} aria-hidden="true" style={{ color, flexShrink: 0 }} />;
  }
}

function ThreadStatusMark({ row }: { row: ProjectThreadRow }) {
  const status = threadDotStatus(row);
  const isReview = status === 'review';
  const isSpinning = status === 'working' || (isReview && (row.working || row.reviewWorking));

  if (status === 'finished') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.8"
          fill="none"
          stroke="var(--done)"
          strokeOpacity="0.82"
          strokeWidth="1.35"
        />
        <path
          d="M 5.4 8.2 L 7.2 10 L 10.7 6.2"
          fill="none"
          stroke="var(--done)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (isSpinning) {
    const color = isReview ? 'var(--status-review-fg)' : 'var(--working)';
    return (
      <span
        aria-hidden="true"
        style={{
          width: 16,
          height: 16,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          flexShrink: 0,
        }}
      >
        <svg width="15" height="15" viewBox="0 0 16 16" className="spinner">
          <circle
            cx="8"
            cy="8"
            r="5.8"
            fill="none"
            stroke={color}
            strokeOpacity="0.24"
            strokeWidth="1.5"
          />
          <path
            d="M 8 2.2 A 5.8 5.8 0 0 1 13.8 8"
            fill="none"
            stroke={color}
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
        <span
          style={{
            position: 'absolute',
            width: 4.5,
            height: 4.5,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: color,
          }}
        />
      </span>
    );
  }

  if (status === 'blocked') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.8"
          fill="var(--status-blocked-bg)"
          stroke="var(--blocked)"
          strokeOpacity="0.65"
          strokeWidth="1.35"
        />
        <circle cx="8" cy="8" r="2.8" fill="var(--blocked)" />
      </svg>
    );
  }

  if (isReview) {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.8"
          fill="none"
          stroke="var(--status-review-fg)"
          strokeOpacity="0.72"
          strokeWidth="1.4"
        />
        <circle cx="8" cy="8" r="2.4" fill="var(--status-review-fg)" />
      </svg>
    );
  }

  if (status === 'proposed') {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.5"
          fill="none"
          stroke="var(--dim)"
          strokeOpacity="0.72"
          strokeWidth="1.35"
        />
      </svg>
    );
  }

  const unavailable = status === 'offline' || status === 'unknown';
  const hollow = unavailable || status === 'paused' || status === 'idle';
  const ringColor = unavailable
    ? 'var(--dim)'
    : status === 'paused'
      ? 'var(--muted)'
      : 'var(--working)';

  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle
        cx="8"
        cy="8"
        r="5.6"
        fill="none"
        stroke={ringColor}
        strokeOpacity="0.55"
        strokeWidth="1.35"
      />
      <circle
        cx="8"
        cy="8"
        r="2.2"
        fill={hollow ? 'none' : ringColor}
        stroke={hollow ? ringColor : 'none'}
        strokeOpacity="0.65"
        strokeWidth="1.2"
      />
    </svg>
  );
}

function AgentStatusDot({ status, role }: { status: ThreadAgentEntry['status']; role: ThreadAgentEntry['role'] }) {
  const color =
    status === 'blocked'
      ? 'var(--blocked)'
      : status === 'working'
        ? role === 'review'
          ? 'var(--status-review-fg)'
          : 'var(--working)'
        : status === 'done' || status === 'merged'
          ? 'var(--done)'
          : 'var(--dim)';
  const solid = status === 'working' || status === 'blocked' || status === 'done' || status === 'merged';
  return (
    <span
      aria-hidden="true"
      style={{
        width: 5.5,
        height: 5.5,
        borderRadius: 'var(--radius-pill)',
        backgroundColor: solid ? color : 'transparent',
        border: solid ? 'none' : `1.25px solid ${color}`,
        flexShrink: 0,
      }}
    />
  );
}

function SessionStatusMark({ status }: { status: string }) {
  const color =
    status === 'working'
      ? 'var(--working)'
      : status === 'blocked'
        ? 'var(--blocked)'
        : 'var(--dim)';
  const solid = status === 'working' || status === 'blocked';
  return (
    <span
      aria-hidden="true"
      style={{
        width: 6.5,
        height: 6.5,
        borderRadius: 'var(--radius-pill)',
        backgroundColor: solid ? color : 'transparent',
        border: solid ? 'none' : `1.3px solid ${color}`,
        flexShrink: 0,
      }}
    />
  );
}

function shortTerminalAddress(address: string): string {
  const raw = String(address || '').trim();
  if (!raw) return '';
  const slash = raw.lastIndexOf('/');
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

export function ThreadsIndexView({ panelWidth = 0 }: ThreadsIndexViewProps = {}) {
  const {
    activePm,
    mergedState,
    terminals,
    lang,
    sidePanel,
    openThreadInPanel,
    openHelperInPanel,
    addMentionToProjectComposer,
    helpersFocusRequest,
    clearHelpersFocusRequest,
    openQuickWorkspace,
  } = useApp();
  const [query, setQuery] = useState('');
  const {
    isExpanded: isSectionExpanded,
    toggle: toggleSection,
    setExpanded: setSectionExpanded,
  } = useThreadSectionPrefs();
  const [epicOverrides, setEpicOverrides] = useState<Record<string, boolean>>({});
  const [expandedDone, setExpandedDone] = useState<Record<string, boolean>>({});
  const [visibleFinishedLimit, setVisibleFinishedLimit] = useState<number>(FINISHED_INITIAL_LIMIT);
  const [extraFinished, setExtraFinished] = useState<TaskRecord[]>([]);
  const [finishedMore, setFinishedMore] = useState(false);
  const [finishedTotal, setFinishedTotal] = useState<number | null>(null);
  const activeProjectSlug = quickProjectSlugForPm(activePm);
  const projectTempSessions = useMemo(() => {
    const linked = quickSessionsForProject(mergedState.quick_sessions, activePm);
    const q = query.trim().toLowerCase();
    if (!q) return linked;
    return linked.filter((s) => `${s.title} ${s.id} ${s.kind} ${s.model}`.toLowerCase().includes(q));
  }, [mergedState.quick_sessions, activePm, query]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [probedFinishedProject, setProbedFinishedProject] = useState<string>('');
  const [hoveredAgentKey, setHoveredAgentKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const helpersSectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const slug = useMemo(() => resolvePmSlug(activePm), [activePm]);
  const activePmName = activePm?.name || '';
  const activePmMachine = activePm?.machine || '';
  const activePmSourceName = activePm?.sourceName || '';
  const activePmNameRef = useRef<string>(activePmName);
  activePmNameRef.current = activePmName;
  const finishedSeqRef = useRef<number>(0);

  const projFolders = useMemo(() => projectFolders(activePm), [activePm]);

  // Reset pagination & UI fold states when switching project
  useEffect(() => {
    finishedSeqRef.current += 1;
    setExtraFinished([]);
    setFinishedMore(false);
    setFinishedTotal(null);
    setLoadingMore(false);
    setProbedFinishedProject('');
    setVisibleFinishedLimit(FINISHED_INITIAL_LIMIT);
    setEpicOverrides({});
    setExpandedDone({});
  }, [activePm?.name]);

  const loadFinishedPage = useCallback(
    async (offset: number) => {
      if (!activePmName || !slug) return;
      const targetPmName = activePmName;
      const reqSeq = ++finishedSeqRef.current;
      setLoadingMore(true);
      try {
        const res = await tauriBridge.pmProjectQuery<{
          tasks?: TaskRecord[];
          total?: number;
          more?: boolean;
        }>(
          'tasks',
          [
            slug,
            '--status',
            'finished',
            '--offset',
            String(offset),
            '--limit',
            String(FINISHED_PAGE_LIMIT),
          ],
          activePmMachine || null,
        );
        if (reqSeq !== finishedSeqRef.current || activePmNameRef.current !== targetPmName) {
          return;
        }
        if (res && Array.isArray(res.tasks)) {
          const normalized = res.tasks.map((tk) => ({
            ...tk,
            machine: activePmMachine,
            sourceId: tk.id,
            sourcePm: tk.pm || activePmSourceName || targetPmName,
            id: activePmMachine ? `${activePmMachine}/${tk.id}` : tk.id,
            pm: targetPmName,
          }));
          setExtraFinished((prev) => {
            const byId = new Map(prev.map((x) => [x.id, x]));
            for (const item of normalized) byId.set(item.id, item);
            return [...byId.values()];
          });
          setFinishedMore(Boolean(res.more));
          if (typeof res.total === 'number') setFinishedTotal(res.total);
        }
      } catch {
        /* ignore if offline or unsupported */
      } finally {
        if (reqSeq === finishedSeqRef.current && activePmNameRef.current === targetPmName) {
          setLoadingMore(false);
        }
      }
    },
    [activePmName, activePmMachine, activePmSourceName, slug],
  );

  // Probe page 0 silently once per project so `Show more` knows whether historical pages exist
  useEffect(() => {
    if (activePmName && slug && probedFinishedProject !== activePmName) {
      setProbedFinishedProject(activePmName);
      void loadFinishedPage(0);
    }
  }, [activePmName, slug, probedFinishedProject, loadFinishedPage]);

  const combinedTasks = useMemo(() => {
    if (!extraFinished.length) return mergedState.tasks;
    const seen = new Set(mergedState.tasks.map((tk) => tk.id));
    const merged = [...mergedState.tasks];
    for (const extra of extraFinished) {
      if (!seen.has(extra.id)) {
        seen.add(extra.id);
        merged.push(extra);
      }
    }
    return merged;
  }, [mergedState.tasks, extraFinished]);

  const taskNumberById = useMemo(() => {
    const map = new Map<string, number>();
    for (const tk of combinedTasks) {
      if (typeof tk.number === 'number' && tk.number > 0) {
        map.set(tk.id, tk.number);
        if (tk.sourceId) map.set(tk.sourceId, tk.number);
      }
    }
    return map;
  }, [combinedTasks]);

  const retiredList = useMemo(
    () => [...(mergedState.retired_parts ?? []), ...extraFinished],
    [mergedState.retired_parts, extraFinished],
  );

  const tree = useMemo(
    () =>
      buildTaskTree(combinedTasks, terminals, activePm, {
        lang,
        retiredParts: retiredList,
      }),
    [combinedTasks, terminals, activePm, lang, retiredList],
  );

  const liveSessions = useMemo<HcTerminal[]>(
    () => filterLiveProjectSessions(activePm, terminals, combinedTasks),
    [activePm, terminals, combinedTasks],
  );

  const projectClockOffsetMs = machineClockOffsetMs(mergedState, activePmMachine);
  const projectHelpers = useMemo(
    () =>
      collectProjectHelpers(activePm, combinedTasks, terminals, {
        lang,
        clockOffsetMs: projectClockOffsetMs,
      }),
    [activePm, combinedTasks, terminals, lang, projectClockOffsetMs],
  );

  const openTabsSet = useMemo(
    () => new Set(sidePanel.tabs.map((tb) => tb.key)),
    [sidePanel.tabs],
  );

  const qLow = query.trim().toLowerCase();

  const filteredHelpers = useMemo(() => {
    if (!qLow) return projectHelpers.all;
    return projectHelpers.all.filter((h) => {
      const excerpt = helperOutputExcerpt(h);
      const hay =
        `${h.name} ${h.displayName} ${h.shortAddress} ${h.taskTitle} ${h.taskNumTag} ${h.modelBadge} ${h.actionLabel} ${excerpt}`.toLowerCase();
      return qLow.split(/\s+/).every((tok) => hay.includes(tok));
    });
  }, [projectHelpers.all, qLow]);

  useEffect(() => {
    if (!helpersFocusRequest) return;
    if (
      helpersFocusRequest.project &&
      activePm?.name &&
      helpersFocusRequest.project !== activePm.name
    ) {
      return;
    }
    if (query.trim() && projectHelpers.all.length > 0) {
      setQuery('');
      return;
    }
    setSectionExpanded('helpers', true);
    if (!helpersSectionRef.current) return;
    helpersSectionRef.current.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    clearHelpersFocusRequest();
  }, [
    helpersFocusRequest,
    activePm?.name,
    query,
    projectHelpers.all.length,
    filteredHelpers.length,
    setSectionExpanded,
    clearHelpersFocusRequest,
  ]);

  const handleOpenHelper = useCallback(
    (item: ProjectHelperItem) => {
      openHelperInPanel(item.key, {
        title: item.name,
        pinned: true,
        payload: {
          helperKey: item.key,
          name: item.name,
          terminalAddress: item.terminalAddress,
          shortAddress: item.shortAddress,
          taskId: item.taskId,
          taskTitle: item.taskTitle,
          taskNumTag: item.taskNumTag,
          threadAgentKey: item.threadAgentKey,
          status: item.status,
          active: item.active,
          actionLabel: item.actionLabel,
          kind: item.kind,
          modelBadge: item.modelBadge,
          started: item.started,
          ended: item.ended,
          record: item.record,
        },
      });
    },
    [openHelperInPanel],
  );

  const matchesSearch = useCallback(
    (row: ProjectThreadRow): boolean => {
      if (!qLow) return true;
      const hay = `${row.numTag} ${row.id} ${row.title} ${row.branch} ${row.folderAlias} ${row.latest}`.toLowerCase();
      return qLow.split(/\s+/).every((tok) => hay.includes(tok));
    },
    [qLow],
  );

  // Align Herdr `OPEN_GROUPS`: review tasks live inside `Working` (with an inline `In review` pill).
  const sections = useMemo(() => {
    const buckets: Record<'waiting' | 'working' | 'paused' | 'proposed', TaskTreeNode[]> = {
      waiting: [],
      working: [],
      paused: [],
      proposed: [],
    };

    const filterTree = (node: TaskTreeNode): TaskTreeNode | null => {
      const filteredKids = node.children
        .map(filterTree)
        .filter((n): n is TaskTreeNode => Boolean(n));
      if (matchesSearch(node) || filteredKids.length > 0) {
        return { ...node, children: filteredKids };
      }
      return null;
    };

    for (const root of tree.roots) {
      const kept = filterTree(root);
      if (!kept || kept.group === 'finished' || kept.group === 'archived') continue;
      if (kept.group === 'waiting') buckets.waiting.push(kept);
      else if (kept.group === 'review' || kept.group === 'working') buckets.working.push(kept);
      else if (kept.group === 'paused') buckets.paused.push(kept);
      else buckets.proposed.push(kept);
    }

    return [
      {
        key: 'waiting' as const,
        label: t(lang, 'group_waiting'),
        countColor: 'var(--blocked)',
        nodes: buckets.waiting,
      },
      {
        key: 'working' as const,
        label: t(lang, 'group_working'),
        countColor: 'var(--working)',
        nodes: buckets.working,
      },
      {
        key: 'paused' as const,
        label: t(lang, 'group_paused'),
        countColor: 'var(--muted)',
        nodes: buckets.paused,
      },
      {
        key: 'proposed' as const,
        label: t(lang, 'group_proposed'),
        countColor: 'var(--muted)',
        nodes: buckets.proposed,
      },
    ];
  }, [tree.roots, lang, matchesSearch]);

  const filteredFinished = useMemo(
    () => tree.finished.filter(matchesSearch),
    [tree.finished, matchesSearch],
  );

  const visibleFinished = useMemo(
    () => (qLow ? filteredFinished : filteredFinished.slice(0, visibleFinishedLimit)),
    [filteredFinished, qLow, visibleFinishedLimit],
  );

  const totalFinishedCount = useMemo(() => {
    if (qLow) return filteredFinished.length;
    return finishedTotal !== null
      ? Math.max(finishedTotal, filteredFinished.length)
      : filteredFinished.length;
  }, [qLow, filteredFinished.length, finishedTotal]);

  const hasMoreFinishedToShow =
    !qLow &&
    (visibleFinished.length < filteredFinished.length ||
      (finishedMore && visibleFinished.length < totalFinishedCount));

  const remainingFinishedCount = Math.max(0, totalFinishedCount - visibleFinished.length);

  const handleShowMoreFinished = useCallback(() => {
    const nextLimit = visibleFinishedLimit + FINISHED_PAGE_LIMIT;
    setVisibleFinishedLimit(nextLimit);
    if (finishedMore && filteredFinished.length < nextLimit) {
      void loadFinishedPage(filteredFinished.length);
    }
  }, [visibleFinishedLimit, finishedMore, filteredFinished.length, loadFinishedPage]);

  const handleOpenThread = useCallback(
    (row: ProjectThreadRow, openDiff = false, agentKey?: string) => {
      openThreadInPanel(row.id, {
        title: row.numTag ? `${row.numTag} ${row.title}` : row.title,
        openDiff,
        agentKey: agentKey ?? '',
      });
    },
    [openThreadInPanel],
  );

  const handleAddTaskToChat = useCallback(
    (row: ProjectThreadRow) => {
      addMentionToProjectComposer(mentionFromTask(row.raw), {
        project: activePmName || undefined,
        focusComposer: true,
      });
    },
    [addMentionToProjectComposer, activePmName],
  );

  const addToChatLabel = t(lang, 'addToChat');
  const renderAddToChatButton = (row: ProjectThreadRow) => (
    <button
      type="button"
      data-testid={`thread-add-to-chat-${row.id}`}
      className={styles.addToChatBtn}
      title={addToChatLabel}
      aria-label={addToChatLabel}
      onClick={(e) => {
        e.stopPropagation();
        handleAddTaskToChat(row);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.stopPropagation();
        }
      }}
    >
      <MessageCirclePlus size={13.5} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );

  const openTaskMenu = useTaskContextMenu();
  function taskMenu(e: React.MouseEvent<HTMLElement>, row: ProjectThreadRow) {
    openTaskMenu(e, row.raw, activePm, diff => handleOpenThread(row, diff), () => {
      if (activePmNameRef.current !== activePmName) return;
      setExtraFinished([]);
      void loadFinishedPage(0);
    });
  }

  const handleListKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === '/' && document.activeElement !== searchInputRef.current) {
      e.preventDefault();
      searchInputRef.current?.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const root = listContainerRef.current;
    if (!root) return;
    const focusables = Array.from(
      root.querySelectorAll<HTMLElement>('[data-thread-nav-row="true"]'),
    ).filter(el => !el.closest('details:not([open])'));
    if (!focusables.length) return;
    const idx = focusables.indexOf(document.activeElement as HTMLElement);
    if (idx < 0 && document.activeElement === searchInputRef.current && e.key === 'ArrowDown') {
      e.preventDefault();
      focusables[0]?.focus();
      return;
    }
    if (idx < 0) return;
    e.preventDefault();
    const nextIdx =
      e.key === 'ArrowDown'
        ? Math.min(focusables.length - 1, idx + 1)
        : Math.max(0, idx - 1);
    focusables[nextIdx]?.focus();
  }, []);

  const renderFolderPill = (alias: string) => (
    <span
      className="font-mono"
      style={{
        height: 17,
        padding: '0 5px',
        maxWidth: 84,
        borderRadius: 'var(--radius-xs)',
        backgroundColor: 'var(--tonal-pill-muted)',
        color: 'var(--muted)',
        fontSize: 10,
        lineHeight: '17px',
        display: 'inline-flex',
        alignItems: 'center',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        flexShrink: 0,
      }}
    >
      {alias}
    </span>
  );

  const renderOpenBadge = () => (
    <span
      style={{
        height: 18,
        padding: '0 5.5px',
        borderRadius: 'var(--radius-sm)',
        backgroundColor: 'var(--status-review-bg)',
        color: 'var(--accent)',
        fontSize: 10.5,
        fontWeight: 500,
        lineHeight: '18px',
        display: 'inline-flex',
        alignItems: 'center',
        flexShrink: 0,
      }}
    >
      {t(lang, 'sideTabOpened')}
    </span>
  );

  const renderReviewPill = () => (
    <span
      style={{
        height: 18,
        padding: '0 5.5px',
        borderRadius: 'var(--radius-sm)',
        backgroundColor: 'var(--status-review-bg)',
        color: 'var(--status-review-fg)',
        fontSize: 10.5,
        fontWeight: 500,
        lineHeight: '18px',
        display: 'inline-flex',
        alignItems: 'center',
        flexShrink: 0,
      }}
    >
      {t(lang, 'reviewBadge')}
    </span>
  );

  const renderAgentChip = (
    ag: ThreadAgentEntry,
    row: ProjectThreadRow,
    opts: { inline?: boolean; dimmed?: boolean; inEpic?: boolean; reservedRightPx?: number } = {},
  ) => {
    const inline = Boolean(opts.inline);
    const dimmed = Boolean(opts.dimmed || ag.ended);
    const isHovered = hoveredAgentKey === ag.key;
    const effectiveWidth =
      panelWidth > 0 ? Math.max(180, panelWidth - (opts.reservedRightPx ?? 0)) : 0;
    const parts = inline
      ? inlineAgentBadgeParts(ag, effectiveWidth, { inEpic: opts.inEpic })
      : {
          name: ag.displayName || ag.roleLabel,
          action: ag.actionLabel || '',
          model: ag.modelBadge || ag.model || '',
        };
    const hasCustomHelperSlug =
      !inline &&
      ag.role === 'helper' &&
      Boolean(ag.nameSuffix) &&
      !ag.purpose &&
      ag.nameSuffix !== ag.roleLabel;
    const tipText = [
      ag.displayName || ag.roleLabel,
      ag.actionLabel,
      ag.modelBadge || ag.model,
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <button
        key={ag.key}
        type="button"
        data-testid={inline ? `agent-inline-${ag.key}` : `agent-chip-${ag.key}`}
        title={tipText}
        aria-label={tipText}
        onClick={(e) => {
          e.stopPropagation();
          handleOpenThread(row, false, ag.role === 'worker' ? '' : ag.key);
        }}
        onMouseEnter={() => setHoveredAgentKey(ag.key)}
        onMouseLeave={() => setHoveredAgentKey((cur) => (cur === ag.key ? null : cur))}
        className="transition-craft"
        style={{
          height: inline ? 20 : 22,
          padding: inline ? '0 6px' : '0 7px',
          gap: 4.5,
          borderRadius: 'var(--radius-sm)',
          backgroundColor: isHovered ? 'var(--tonal-chip-hover)' : 'var(--tonal-chip)',
          display: 'inline-flex',
          alignItems: 'center',
          maxWidth: '100%',
          flexShrink: 0,
          cursor: 'pointer',
          opacity: dimmed ? 0.78 : 1,
        }}
      >
        {!inline && <AgentStatusDot status={ag.status} role={ag.role} />}
        <AgentProgramGlyph kind={ag.programKey || ag.kind || ag.model} size={11} muted={dimmed} />
        {parts.name && (
          <span
            style={{
              fontSize: 11,
              fontWeight: dimmed ? 400 : 500,
              color: dimmed ? 'var(--muted)' : inline ? 'var(--muted)' : 'var(--foreground)',
              whiteSpace: 'nowrap',
            }}
          >
            {parts.name}
          </span>
        )}
        {parts.action && (
          <>
            {parts.name && (
              <span style={{ fontSize: 10.5, color: 'var(--dim)' }} aria-hidden="true">
                ·
              </span>
            )}
            <span
              style={{
                fontSize: 11,
                color: dimmed ? 'var(--dim)' : 'var(--muted)',
                whiteSpace: 'nowrap',
              }}
            >
              {parts.action}
            </span>
          </>
        )}
        {hasCustomHelperSlug && (
          <>
            <span style={{ fontSize: 10.5, color: 'var(--dim)' }} aria-hidden="true">
              ·
            </span>
            <span
              style={{
                fontSize: 10.5,
                color: 'var(--dim)',
                maxWidth: 96,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {ag.nameSuffix}
            </span>
          </>
        )}
        {parts.model && (
          <>
            {(parts.name || parts.action || hasCustomHelperSlug) && (
              <span style={{ fontSize: 10.5, color: 'var(--dim)' }} aria-hidden="true">
                ·
              </span>
            )}
            <span
              className="font-mono"
              style={{
                fontSize: 10.5,
                color: 'var(--dim)',
                maxWidth: 96,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {parts.model}
            </span>
          </>
        )}
      </button>
    );
  };

  const renderDoneFoldRow = (foldId: string, count: number, expanded: boolean, onToggle: () => void) => (
    <button
      key={foldId}
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className="transition-craft"
      style={{
        height: 22,
        padding: '0 6px',
        gap: 5,
        borderRadius: 'var(--radius-sm)',
        display: 'inline-flex',
        alignItems: 'center',
        fontSize: 11,
        color: 'var(--dim)',
        cursor: 'pointer',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.backgroundColor = 'var(--hover)';
        e.currentTarget.style.color = 'var(--muted)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.backgroundColor = 'transparent';
        e.currentTarget.style.color = 'var(--dim)';
      }}
    >
      {expanded ? <ChevronDown size={10.5} /> : <ChevronRight size={10.5} />}
      <span>{t(lang, 'foldedDone', count)}</span>
    </button>
  );

  const renderSummaryPills = (summary: TaskTreeNode['summary']) => {
    if (!summary) return null;
    const items: Array<{
      key: string;
      color: string;
      solid: boolean;
      count: number;
      bg: string;
      active: boolean;
    }> = [];
    if (summary.waiting > 0) {
      items.push({
        key: 'waiting',
        color: 'var(--blocked)',
        solid: true,
        count: summary.waiting,
        bg: 'var(--status-blocked-bg)',
        active: true,
      });
    }
    if (summary.review > 0) {
      items.push({
        key: 'review',
        color: 'var(--status-review-fg)',
        solid: true,
        count: summary.review,
        bg: 'var(--status-review-bg)',
        active: true,
      });
    }
    if (summary.working > 0) {
      items.push({
        key: 'working',
        color: 'var(--working)',
        solid: true,
        count: summary.working,
        bg: 'var(--status-working-bg)',
        active: true,
      });
    }
    if (summary.offline > 0) {
      items.push({
        key: 'offline',
        color: 'var(--dim)',
        solid: true,
        count: summary.offline,
        bg: 'var(--tonal-well)',
        active: false,
      });
    }
    const queued = summary.paused + summary.proposed;
    if (queued > 0) {
      items.push({
        key: 'queued',
        color: 'var(--muted)',
        solid: false,
        count: queued,
        bg: 'var(--tonal-well)',
        active: false,
      });
    }
    if (summary.done > 0) {
      items.push({
        key: 'done',
        color: 'var(--done)',
        solid: true,
        count: summary.done,
        bg: 'var(--tonal-well)',
        active: false,
      });
    }
    if (!items.length) return null;

    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        {items.map((it) => (
          <span
            key={it.key}
            className="font-mono tabular-nums"
            style={{
              height: 18,
              padding: '0 5.5px',
              gap: 4,
              borderRadius: 'var(--radius-sm)',
              backgroundColor: it.bg,
              color: it.active ? it.color : 'var(--muted)',
              fontSize: 10.5,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
            }}
          >
            <span
              style={{
                width: 5.5,
                height: 5.5,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: it.solid ? it.color : 'transparent',
                border: it.solid ? 'none' : `1.25px solid ${it.color}`,
                opacity: it.key === 'done' ? 0.8 : 1,
              }}
            />
            <span>{it.count}</span>
          </span>
        ))}
      </span>
    );
  };

  const renderFinishedRow = (row: ProjectThreadRow, inEpic = false) => {
    const tabKey = makeSideTabKey('thread', row.id);
    const diffTabKey = makeSideTabKey('diff', row.id);
    const isOpened = openTabsSet.has(tabKey) || openTabsSet.has(diffTabKey);
    const folderAlias = threadFolderBadge(row, projFolders);
    const relAge = ageFrom(
      row.updated,
      nowMs,
      lang,
      machineClockOffsetMs(mergedState, row.raw.machine ?? activePmMachine),
    );

    return (
      <div
        key={row.id}
        role="button"
        tabIndex={0}
        data-thread-nav-row="true"
        data-testid={`thread-row-${row.id}`}
        onContextMenu={e => taskMenu(e, row)}
        onClick={() => handleOpenThread(row)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenThread(row);
          }
        }}
        title={row.latest ? `${row.numTag ? `${row.numTag} ` : ''}${row.title}\n${row.latest}` : row.title}
        className={`transition-craft ${styles.taskRow}`}
        style={{
          minHeight: 28,
          padding: inEpic ? '4px 6px 4px 2px' : '4px 8px 4px 4px',
          borderRadius: inEpic ? 'var(--radius-md)' : 'var(--radius-lg)',
          display: 'flex',
          alignItems: 'center',
          gap: 7,
          cursor: 'pointer',
          backgroundColor: 'transparent',
          color: 'var(--muted)',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'var(--hover)';
          e.currentTarget.style.color = 'var(--foreground)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = 'transparent';
          e.currentTarget.style.color = 'var(--muted)';
        }}
      >
        <span className={styles.leadingCluster}>
          {renderAddToChatButton(row)}
          <span
            style={{
              width: 16,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <ThreadStatusMark row={row} />
          </span>
        </span>
        {row.numTag && (
          <span
            className="font-mono tabular-nums"
            style={{ fontSize: 11.5, color: 'var(--dim)', flexShrink: 0 }}
          >
            {row.numTag}
          </span>
        )}
        {folderAlias && renderFolderPill(folderAlias)}
        <span
          style={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontSize: 13,
            fontWeight: 400,
          }}
        >
          {row.title}
        </span>
        {isOpened && renderOpenBadge()}
        {row.commit ? (
          <span
            className="font-mono tabular-nums"
            style={{
              fontSize: 11,
              color: 'color-mix(in srgb, var(--done) 84%, transparent)',
              flexShrink: 0,
            }}
          >
            {row.commit}
          </span>
        ) : relAge ? (
          <span
            className="font-mono tabular-nums"
            style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}
          >
            {relAge}
          </span>
        ) : null}
      </div>
    );
  };

  const renderSingleThread = (
    node: TaskTreeNode,
    opts: { hideEndedFold?: boolean; inEpic?: boolean } = {},
  ) => {
    const inEpic = Boolean(opts.inEpic);
    const tabKey = makeSideTabKey('thread', node.id);
    const diffTabKey = makeSideTabKey('diff', node.id);
    const isOpened = openTabsSet.has(tabKey) || openTabsSet.has(diffTabKey);
    const folderAlias = threadFolderBadge(node, projFolders);
    const relAge = ageFrom(
      node.updated,
      nowMs,
      lang,
      machineClockOffsetMs(mergedState, node.raw.machine ?? activePmMachine),
    );

    const mutedTitle =
      node.group === 'proposed' ||
      node.group === 'paused' ||
      node.offline ||
      node.group === 'finished';
    const isReview = node.group === 'review' || node.status === 'review';

    const { inlineWorker, subAgents, ended: rawEnded } = threadAgentLayout(node.agents);
    const endedAgents = opts.hideEndedFold ? [] : rawEnded;
    const hasSubChips = subAgents.length > 0;

    // Clean trailing metadata per status (matches Herdr `threadsPanel`)
    const narrowPanel = panelWidth > 0 && panelWidth < 420;
    let rightMetaText = relAge;
    let rightMetaPill = false;
    if (isReview) {
      rightMetaText = !hasSubChips && node.reviewModel && !(narrowPanel && inlineWorker) ? node.reviewModel : '';
    } else if (node.group === 'working') {
      rightMetaText = node.steps?.pill || relAge;
    } else if (node.group === 'proposed' || node.group === 'waiting') {
      const firstUnmet = threadListDeps(node)?.items.find((d) => !d.isMet);
      const unmetRef = firstUnmet
        ? formatDepRef(firstUnmet, (id) => taskNumberById.get(id) ?? null)
        : '';
      if (unmetRef) {
        rightMetaText = t(lang, 'waitsDep', unmetRef);
        rightMetaPill = true;
      } else if (node.group === 'proposed') {
        rightMetaText = t(lang, 'queuedLabel');
      }
    }

    const reservedRightPx =
      23 +
      (folderAlias ? 62 : 0) +
      (isReview ? 68 : 0) +
      (isOpened ? 52 : 0) +
      (rightMetaText ? 48 : 0);

    const restBg = node.waiting
      ? 'color-mix(in srgb, var(--blocked) 7%, transparent)'
      : hasSubChips
        ? 'var(--tonal-card)'
        : 'transparent';

    const foldKey = `agents:${node.id}`;
    const foldOpen = endedAgents.length > 0 && Boolean(expandedDone[foldKey]);

    return (
      <div key={node.id} style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        <div
          role="button"
          tabIndex={0}
          data-thread-nav-row="true"
          data-testid={`thread-row-${node.id}`}
          onContextMenu={e => taskMenu(e, node)}
          onClick={() => handleOpenThread(node)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleOpenThread(node);
            }
          }}
          title={
            node.latest
              ? `${node.numTag ? `${node.numTag} ` : ''}${node.title}\n${node.latest}`
              : node.title
          }
          className={`transition-craft ${styles.taskRow}`}
          style={{
            padding: hasSubChips
              ? inEpic
                ? '6px 6px 6px 2px'
                : '6px 8px 6px 4px'
              : inEpic
                ? '4.5px 6px 4.5px 2px'
                : '4.5px 8px 4.5px 4px',
            borderRadius: inEpic ? 'var(--radius-md)' : 'var(--radius-lg)',
            cursor: 'pointer',
            backgroundColor: restBg,
            display: 'flex',
            flexDirection: 'column',
            gap: hasSubChips ? 5 : 0,
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--hover)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = restBg;
          }}
        >
          {/* Single clean title row */}
          <div
            style={{
              minHeight: 22,
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              minWidth: 0,
              overflow: 'hidden',
            }}
          >
            <span className={styles.leadingCluster}>
              {renderAddToChatButton(node)}
              <span
                style={{
                  width: 16,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <ThreadStatusMark row={node} />
              </span>
            </span>

            {node.numTag && (
              <span
                className="font-mono tabular-nums"
                style={{
                  fontSize: 11.5,
                  color: node.waiting ? 'var(--blocked)' : 'var(--dim)',
                  flexShrink: 0,
                }}
              >
                {node.numTag}
              </span>
            )}

            {folderAlias && renderFolderPill(folderAlias)}

            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: 13,
                fontWeight: mutedTitle ? 400 : 500,
                color: mutedTitle ? 'var(--muted)' : 'var(--foreground)',
              }}
            >
              {node.title}
            </span>

            {inlineWorker &&
              renderAgentChip(inlineWorker, node, {
                inline: true,
                inEpic,
                reservedRightPx,
              })}
            {isOpened && renderOpenBadge()}
            {isReview && renderReviewPill()}

            {rightMetaText && rightMetaPill ? (
              <span
                className="font-mono"
                style={{
                  height: 18,
                  padding: '0 6px',
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--tonal-pill-muted)',
                  color: 'var(--muted)',
                  fontSize: 10.5,
                  lineHeight: '18px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  flexShrink: 0,
                }}
              >
                {rightMetaText}
              </span>
            ) : rightMetaText ? (
              <span
                className="font-mono tabular-nums"
                style={{
                  fontSize: 11,
                  color: 'var(--dim)',
                  flexShrink: 0,
                }}
              >
                {rightMetaText}
              </span>
            ) : null}
          </div>

          {/* Multi-agent compact sub-row (>= 2 active agents or single non-worker; zero tree wires) */}
          {hasSubChips && (
            <div
              style={{
                paddingLeft: 23,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
              }}
            >
              {subAgents.map((ag) => renderAgentChip(ag, node, { inline: false, inEpic }))}
            </div>
          )}
        </div>

        {/* Folded ended agents (if any) */}
        {endedAgents.length > 0 && (
          <div
            style={{
              paddingLeft: 23,
              paddingBottom: 2,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              gap: 3,
            }}
          >
            {renderDoneFoldRow(foldKey, endedAgents.length, foldOpen, () =>
              setExpandedDone((prev) => ({ ...prev, [foldKey]: !prev[foldKey] })),
            )}
            {foldOpen && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {endedAgents.map((ag) =>
                  renderAgentChip(ag, node, { inline: false, dimmed: true, inEpic }),
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderNode = (node: TaskTreeNode, inEpic = false): React.ReactNode => {
    const isParent =
      node.container || node.children.length > 0 || node.finishedChildren.length > 0;
    if (!isParent) {
      return renderSingleThread(node, { hideEndedFold: inEpic, inEpic });
    }

    const defaultOpen = Boolean(
      node.summary &&
        (node.summary.waiting > 0 ||
          node.summary.review > 0 ||
          node.summary.working > 0 ||
          node.group === 'waiting'),
    );
    const open =
      node.id in epicOverrides ? epicOverrides[node.id] : defaultOpen;
    const toggleEpic = () =>
      setEpicOverrides((prev) => ({ ...prev, [node.id]: !open }));

    const childItems: React.ReactNode[] = [];
    if (open) {
      for (const ch of node.children) {
        childItems.push(renderNode(ch, true));
      }

      const isSubParent = (ch: TaskTreeNode) =>
        ch.container || ch.children.length > 0 || ch.finishedChildren.length > 0;
      const ownEnded = node.container ? [] : node.agents.ended;
      const endedChildAgents = [
        ...ownEnded.map(agent => ({ agent, owner: node })),
        ...node.children
          .filter((ch) => !isSubParent(ch))
          .flatMap(owner => owner.agents.ended.map(agent => ({ agent, owner }))),
      ];
      const tailDoneCount = node.finishedChildren.length + endedChildAgents.length;
      if (tailDoneCount > 0) {
        const foldKey = `epic:${node.id}`;
        const foldOpen = Boolean(expandedDone[foldKey]);
        childItems.push(
          <div key={foldKey} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div>
              {renderDoneFoldRow(foldKey, tailDoneCount, foldOpen, () =>
                setExpandedDone((prev) => ({ ...prev, [foldKey]: !prev[foldKey] })),
              )}
            </div>
            {foldOpen && (
              <>
                {node.finishedChildren.map((fc) => renderFinishedRow(fc, true))}
                {endedChildAgents.length > 0 && (
                  <div style={{ paddingLeft: 22, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {endedChildAgents.map(({ agent, owner }) =>
                      renderAgentChip(agent, owner, { inline: false, dimmed: true, inEpic: true }),
                    )}
                  </div>
                )}
              </>
            )}
          </div>,
        );
      }
    }

    const hasExpandedChildren = open && childItems.length > 0;

    if (node.container) {
      const hdr = (
        <div
          role="button"
          tabIndex={0}
          data-thread-nav-row="true"
          data-testid={`epic-row-${node.id}`}
          onContextMenu={e => taskMenu(e, node)}
          onClick={toggleEpic}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleEpic();
            }
          }}
          className={`transition-craft ${styles.taskRow}`}
          style={{
            minHeight: 28,
            padding: hasExpandedChildren ? '3.5px 6px 3.5px 2px' : '3.5px 8px 3.5px 4px',
            borderRadius: hasExpandedChildren ? 'var(--radius-md)' : 'var(--radius-lg)',
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            cursor: 'pointer',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--hover)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'transparent';
          }}
        >
          <span className={styles.leadingCluster}>
            {renderAddToChatButton(node)}
            <span
              style={{
                width: 16,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--muted)',
                flexShrink: 0,
              }}
            >
              {open ? <ChevronDown size={12.5} /> : <ChevronRight size={12.5} />}
            </span>
          </span>
          {node.numTag && (
            <span
              className="font-mono tabular-nums"
              style={{ fontSize: 11.5, color: 'var(--dim)', flexShrink: 0 }}
            >
              {node.numTag}
            </span>
          )}
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 13,
              fontWeight: 600,
              color: 'var(--foreground)',
            }}
          >
            {node.title}
          </span>
          {renderSummaryPills(node.summary)}
        </div>
      );

      if (!hasExpandedChildren) {
        return <div key={node.id}>{hdr}</div>;
      }

      // Plan B Tonal Group Pod: concentric outer pod + recessed child well (zero tree wires)
      return (
        <div
          key={node.id}
          style={{
            padding: 4,
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--tonal-pod)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          {hdr}
          <div
            style={{
              padding: 3,
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--tonal-pod-well)',
              display: 'flex',
              flexDirection: 'column',
              gap: 1,
            }}
          >
            {childItems}
          </div>
        </div>
      );
    }

    // Non-container parent thread (has own worker + sub-tasks)
    const ownSelf: TaskTreeNode = {
      ...node,
      agents: { ...node.agents, ended: [] },
    };
    const parentHead = (
      <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <button
          type="button"
          aria-label={open ? t(lang, 'fold') : t(lang, 'unfold')}
          onClick={toggleEpic}
          className="transition-craft"
          style={{
            width: 20,
            height: 20,
            borderRadius: 'var(--radius-sm)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--muted)',
            flexShrink: 0,
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.backgroundColor = 'var(--hover)';
            e.currentTarget.style.color = 'var(--foreground)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.backgroundColor = 'transparent';
            e.currentTarget.style.color = 'var(--muted)';
          }}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          {renderSingleThread(ownSelf, {
            hideEndedFold: true,
            inEpic: hasExpandedChildren || inEpic,
          })}
        </div>
      </div>
    );

    if (!hasExpandedChildren) {
      return <div key={node.id}>{parentHead}</div>;
    }

    return (
      <div
        key={node.id}
        style={{
          padding: 4,
          borderRadius: 'var(--radius-xl)',
          backgroundColor: 'var(--tonal-pod)',
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
        }}
      >
        {parentHead}
        <div
          style={{
            padding: 3,
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--tonal-pod-well)',
            display: 'flex',
            flexDirection: 'column',
            gap: 1,
          }}
        >
          {childItems}
        </div>
      </div>
    );
  };

  const archived = tree.archived.filter(matchesSearch);
  const helpersExpanded = isSectionExpanded('helpers', true);
  const tempSessionsExpanded = isSectionExpanded('temp_sessions', true);
  const sessionsExpanded = isSectionExpanded('sessions', true);
  const finishedExpanded = isSectionExpanded('finished', true);
  const archivedExpanded = isSectionExpanded('archived', false);
  const hasAnyOpen = sections.some((s) => s.nodes.length > 0);
  const showEmpty =
    !hasAnyOpen &&
    !archived.length &&
    filteredFinished.length === 0 &&
    filteredHelpers.length === 0 &&
    (Boolean(qLow) || liveSessions.length === 0);

  const renderHelperRow = (item: ProjectHelperItem) => {
    const tabKey = makeSideTabKey('helper', item.key);
    const isOpened = openTabsSet.has(tabKey);
    const relAge = ageFrom(
      item.active ? item.started : item.ended || item.started,
      nowMs,
      lang,
      projectClockOffsetMs,
    );
    const stateLabel = formatHelperStateLabel(item, lang);
    const excerpt = helperOutputExcerpt(item);
    const scopeText = item.taskId
      ? item.taskNumTag || `#${item.taskId}`
      : t(lang, 'helperStandalone');
    const secondaryParts = [
      item.actionLabel && item.actionLabel !== stateLabel ? item.actionLabel : stateLabel,
      excerpt,
    ].filter(Boolean);
    const dotColor = item.active
      ? item.status === 'blocked'
        ? 'var(--blocked)'
        : item.status === 'working'
          ? 'var(--working)'
          : 'var(--dim)'
      : item.status === 'done'
        ? 'var(--done)'
        : 'var(--dim)';
    const dotSolid =
      item.status === 'working' ||
      item.status === 'blocked' ||
      (!item.active && item.status === 'done');

    return (
      <div
        key={item.key}
        role="button"
        tabIndex={0}
        data-thread-nav-row="true"
        data-testid={`desktop-helper-row-${item.key}`}
        onClick={() => handleOpenHelper(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleOpenHelper(item);
          }
        }}
        title={[
          `${item.name} · ${stateLabel}`,
          item.taskTitle ? `${item.taskNumTag} ${item.taskTitle}`.trim() : t(lang, 'helperStandalone'),
          item.shortAddress,
          excerpt,
        ]
          .filter(Boolean)
          .join('\n')}
        className="transition-craft"
        style={{
          padding: '5px 8px',
          borderRadius: 'var(--radius-lg)',
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          cursor: 'pointer',
          backgroundColor: isOpened ? 'var(--selected)' : 'transparent',
        }}
        onMouseEnter={(e) => {
          if (!isOpened) e.currentTarget.style.backgroundColor = 'var(--hover)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = isOpened ? 'var(--selected)' : 'transparent';
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <span
            style={{
              width: 16,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 6.5,
                height: 6.5,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: dotSolid ? dotColor : 'transparent',
                border: dotSolid ? 'none' : `1.3px solid ${dotColor}`,
                flexShrink: 0,
              }}
            />
          </span>

          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: 13,
              fontWeight: item.active ? 550 : 450,
              color: item.active ? 'var(--foreground)' : 'var(--muted)',
            }}
          >
            {item.name}
          </span>

          <span
            className={item.taskId ? 'font-mono tabular-nums' : undefined}
            style={{
              fontSize: 10.5,
              color: 'var(--dim)',
              padding: '0 5px',
              height: 17,
              lineHeight: '17px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--tonal-well)',
              flexShrink: 0,
              maxWidth: 84,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {scopeText}
          </span>

          {item.shortAddress && (
            <span
              className="font-mono"
              style={{ fontSize: 10.5, color: 'var(--dim)', flexShrink: 0 }}
            >
              {item.shortAddress}
            </span>
          )}

          {relAge && (
            <span
              className="font-mono tabular-nums"
              style={{
                fontSize: 11,
                color: item.status === 'blocked' ? 'var(--blocked)' : 'var(--dim)',
                flexShrink: 0,
              }}
            >
              {relAge}
            </span>
          )}
        </div>

        <div
          style={{
            paddingLeft: 23,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            fontSize: 11.5,
            color: item.status === 'blocked' ? 'var(--blocked)' : 'var(--dim)',
          }}
        >
          {item.modelBadge && (
            <span className="font-mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
              {item.modelBadge}
            </span>
          )}
          {item.modelBadge && secondaryParts.length > 0 && (
            <span aria-hidden="true" style={{ flexShrink: 0 }}>
              ·
            </span>
          )}
          {secondaryParts.length > 0 && (
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {secondaryParts.join(' · ')}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      onKeyDown={handleListKeyDown}
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
    >
      {/* Quiet Frameless Search Filter */}
      <div style={{ padding: '8px 10px 4px' }}>
        <div
          style={{
            height: 28,
            padding: '0 8px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--tonal-well)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Search size={12.5} style={{ color: 'var(--dim)', flexShrink: 0 }} />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation();
                setQuery('');
              }
            }}
            placeholder={t(lang, 'filterThreads')}
            style={{
              flex: 1,
              minWidth: 0,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              fontSize: 12,
              color: 'var(--foreground)',
            }}
          />
          {query && (
            <button
              type="button"
              aria-label={t(lang, 'close')}
              onClick={() => setQuery('')}
              style={{ color: 'var(--dim)', display: 'inline-flex' }}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Grouped Threads List */}
      <div
        ref={listContainerRef}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '6px 10px 16px',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        {showEmpty && (
          <div
            style={{
              padding: '28px 12px',
              textAlign: 'center',
              color: 'var(--dim)',
              fontSize: 12.5,
            }}
          >
            {t(lang, 'noThreads')}
          </div>
        )}

        {sections.map((sec) => {
          if (!sec.nodes.length) return null;
          const expanded = isSectionExpanded(sec.key, true);
          return (
            <section
              key={sec.key}
              data-testid={`threads-group-${sec.key}`}
              style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
            >
              <CollapsibleGroupHeader
                variant="threads"
                testId={`threads-group-toggle-${sec.key}`}
                title={sec.label}
                count={sec.nodes.length}
                countColor={sec.countColor}
                expanded={expanded}
                onToggle={() => toggleSection(sec.key, true)}
              />
              {expanded && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  {sec.nodes.map((node) => renderNode(node, false))}
                </div>
              )}
            </section>
          );
        })}

        {/* Project Helpers (standalone PM helpers + active/recent task helpers; omitted when empty) */}
        {filteredHelpers.length > 0 && (
          <section
            ref={helpersSectionRef}
            data-testid="desktop-helpers-section"
            style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
          >
            <CollapsibleGroupHeader
              variant="threads"
              testId="threads-group-toggle-helpers"
              icon={<Wrench size={11.5} />}
              title={t(lang, 'groupHelpers')}
              count={filteredHelpers.length}
              countColor={
                projectHelpers.blockedCount > 0
                  ? 'var(--blocked)'
                  : projectHelpers.workingCount > 0
                    ? 'var(--working)'
                    : 'var(--muted)'
              }
              expanded={helpersExpanded}
              onToggle={() => toggleSection('helpers', true)}
            />
            {helpersExpanded && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {filteredHelpers.map(renderHelperRow)}
              </div>
            )}
          </section>
        )}

        {/* Project-linked Temp Sessions (separate from task board) */}
        {activePm && !activePm.archived && (
          <section
            data-testid="project-temp-sessions-section"
            style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
          >
            <CollapsibleGroupHeader
              variant="threads"
              testId="threads-group-toggle-temp_sessions"
              icon={<NoWorkspaceIcon size={11} color="currentColor" />}
              title={t(lang, 'quickProjectSectionTitle')}
              count={projectTempSessions.length}
              countColor="var(--dim)"
              expanded={tempSessionsExpanded}
              onToggle={() => toggleSection('temp_sessions', true)}
              trailingAction={
                <button
                  type="button"
                  data-testid="project-new-temp-session-btn"
                  onClick={() =>
                    openQuickWorkspace({
                      quickId: null,
                      focusNew: true,
                      projectSlug: activeProjectSlug,
                      machine: activePm.machine || '',
                    })
                  }
                  className="transition-craft"
                  style={{
                    height: 20,
                    padding: '0 6px',
                    borderRadius: 'var(--radius-sm)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    fontSize: 11,
                    fontWeight: 500,
                    color: 'var(--accent)',
                    backgroundColor: 'color-mix(in srgb, var(--accent) 10%, transparent)',
                  }}
                >
                  <Plus size={11} />
                  <span>{t(lang, 'quickNewForProject')}</span>
                </button>
              }
            />
            {tempSessionsExpanded &&
              (projectTempSessions.length === 0 ? (
                <div style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--dim)' }}>
                  {t(lang, 'quickNoProjectSessions')}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  {projectTempSessions.map((q) => {
                    const qm = quickSessionMachine(q);
                    const rel = ageFrom(
                      Number(q.last_active_ms || q.last_activity_ms) || q.updated_at,
                      nowMs,
                      lang,
                      machineClockOffsetMs(mergedState, qm),
                    );
                    return (
                      <button
                        key={q.id}
                        type="button"
                        data-thread-nav-row="true"
                        data-testid={`project-temp-session-row-${q.id}`}
                        onClick={() => openQuickWorkspace({ quickId: q.id })}
                        className="transition-craft"
                        style={{
                          height: 30,
                          padding: '0 8px',
                          borderRadius: 'var(--radius-lg)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 7,
                          width: '100%',
                          textAlign: 'left',
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = 'var(--hover)';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = 'transparent';
                        }}
                      >
                        <SessionStatusMark status={q.status} />
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontSize: 13,
                            color: 'var(--foreground)',
                          }}
                        >
                          {q.title}
                        </span>
                        <span
                          className="font-mono tabular-nums"
                          style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}
                        >
                          {quickEngineDisplay(q)}
                          {rel ? ` · ${rel}` : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
          </section>
        )}

        {/* Live Worktree Sessions */}
        {liveSessions.length > 0 && !qLow && (
          <section
            data-testid="threads-group-sessions"
            style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
          >
            <CollapsibleGroupHeader
              variant="threads"
              testId="threads-group-toggle-sessions"
              title={t(lang, 'groupSessions')}
              count={liveSessions.length}
              countColor="var(--muted)"
              expanded={sessionsExpanded}
              onToggle={() => toggleSection('sessions', true)}
            />
            {sessionsExpanded && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {liveSessions.map((term) => {
                  const st = terminalLiveStatus(term);
                  const label =
                    term.title ||
                    term.name ||
                    term.foreground?.name ||
                    term.cwd.split('/').pop() ||
                    term.address;
                  const progHint = String(
                    term.status?.app || term.foreground?.name || '',
                  );
                  const shortAddr = shortTerminalAddress(term.address);

                  const quick = quickSessionForTerminal(mergedState.quick_sessions, term.address);
                  return (
                    <div
                      key={term.address}
                      role={quick ? 'button' : undefined}
                      tabIndex={quick ? 0 : undefined}
                      data-thread-nav-row={quick ? 'true' : undefined}
                      data-testid={`session-row-${term.address}`}
                      onClick={quick ? () => openQuickWorkspace({ quickId: quick.id }) : undefined}
                      onKeyDown={quick ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openQuickWorkspace({ quickId: quick.id });
                        }
                      } : undefined}
                      className="transition-craft"
                      style={{
                        height: 30,
                        padding: '0 8px',
                        borderRadius: 'var(--radius-lg)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                        cursor: quick ? 'pointer' : undefined,
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.backgroundColor = quick ? 'var(--hover)' : 'transparent';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = 'transparent';
                      }}
                    >
                      <span
                        style={{
                          width: 16,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <AgentProgramGlyph kind={progHint} size={13} />
                      </span>
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontSize: 13,
                          color: st === 'idle' ? 'var(--muted)' : 'var(--foreground)',
                        }}
                      >
                        {label}
                      </span>
                      {shortAddr && (
                        <span
                          className="font-mono"
                          style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}
                        >
                          {shortAddr}
                        </span>
                      )}
                      <span
                        style={{
                          width: 14,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <SessionStatusMark status={st} />
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Finished Section (shown directly like Herdr mod, with inline `Show more`) */}
        {(visibleFinished.length > 0 || totalFinishedCount > 0) && (
          <section
            data-testid="threads-group-finished"
            style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
          >
            <CollapsibleGroupHeader
              variant="threads"
              testId="threads-group-toggle-finished"
              title={t(lang, 'groupFinished')}
              count={totalFinishedCount}
              countColor="var(--done)"
              expanded={finishedExpanded}
              onToggle={() => toggleSection('finished', true)}
            />
            {finishedExpanded && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {visibleFinished.map((fin) => renderFinishedRow(fin, false))}

                {loadingMore ? (
                  <div
                    style={{
                      height: 26,
                      padding: '0 8px',
                      gap: 7,
                      display: 'flex',
                      alignItems: 'center',
                      fontSize: 12,
                      color: 'var(--dim)',
                    }}
                  >
                    <span
                      style={{
                        width: 16,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <Loader2 size={12} className="spinner" />
                    </span>
                    <span>{t(lang, 'loadingMoreFinished')}</span>
                  </div>
                ) : hasMoreFinishedToShow ? (
                  <button
                    type="button"
                    data-testid="threads-show-more"
                    onClick={handleShowMoreFinished}
                    className="transition-craft"
                    style={{
                      height: 26,
                      padding: '0 8px',
                      gap: 7,
                      borderRadius: 'var(--radius-lg)',
                      display: 'flex',
                      alignItems: 'center',
                      fontSize: 12,
                      color: 'var(--dim)',
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.backgroundColor = 'var(--hover)';
                      e.currentTarget.style.color = 'var(--foreground)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = 'transparent';
                      e.currentTarget.style.color = 'var(--dim)';
                    }}
                  >
                    <span
                      style={{
                        width: 16,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <ChevronDown size={12} />
                    </span>
                    <span>
                      {t(
                        lang,
                        'loadMoreFinished',
                        remainingFinishedCount > 0 ? remainingFinishedCount : undefined,
                      )}
                    </span>
                  </button>
                ) : null}
              </div>
            )}
          </section>
        )}
        {archived.length > 0 && (
          <section
            data-testid="threads-group-archived"
            style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
          >
            <CollapsibleGroupHeader
              variant="threads"
              testId="threads-group-toggle-archived"
              title={t(lang, 'archivedTitle')}
              count={tree.archivedCount}
              countColor="var(--dim)"
              expanded={archivedExpanded}
              onToggle={() => toggleSection('archived', false)}
            />
            {archivedExpanded && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {archived.map((row) => renderFinishedRow(row))}
                {tree.archivedCount > tree.archived.length && (
                  <small style={{ padding: '4px 8px', fontSize: 11, color: 'var(--dim)' }}>
                    {t(lang, 'archivePreviewLimit', tree.archived.length)}
                  </small>
                )}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
