import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Link2,
  MoreHorizontal,
  Plus,
  Server,
  Sparkles,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, PmRecord } from '../../bridge/types';
import {
  ageFrom,
  buildKanbanStatusCommand,
  groupTasksByKanbanColumn,
  KANBAN_COLUMN_ORDER,
  machineClockOffsetMs,
  parentThread,
  parseTaskSteps,
  requiresReopenConfirm,
  t,
  terminalFor,
  type KanbanColumnId,
  type KanbanTaskCard,
  type Lang,
  type MergedPmState,
} from '../../domain';
import { DuduLogo } from '../ui';
import { BoardStatusMark } from './BoardStatusMark';
import styles from './BoardView.module.css';

const DONE_PAGE_SIZE = 30;
const DRAG_THRESHOLD_PX = 8;

export function kanbanColumnTitle(col: KanbanColumnId, lang: Lang): string {
  switch (col) {
    case 'proposed':
      return t(lang, 'boardColProposed');
    case 'in_progress':
      return t(lang, 'boardColInProgress');
    case 'review':
      return t(lang, 'boardColReview');
    case 'blocked':
      return t(lang, 'boardColBlocked');
    case 'paused':
      return t(lang, 'boardColPaused');
    case 'done':
      return t(lang, 'boardColDone');
  }
}

function kanbanColumnAccent(col: KanbanColumnId): string {
  switch (col) {
    case 'blocked':
      return 'var(--blocked)';
    case 'in_progress':
      return 'var(--working)';
    case 'review':
      return 'var(--status-review-fg)';
    case 'done':
      return 'var(--done)';
    case 'paused':
      return 'var(--muted)';
    case 'proposed':
    default:
      return 'var(--dim)';
  }
}

interface PendingDragState {
  card: KanbanTaskCard;
  pointerId: number;
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  active: boolean;
}

interface BlockedPromptState {
  card: KanbanTaskCard;
  note: string;
}

interface ReopenPromptState {
  card: KanbanTaskCard;
  targetCol: KanbanColumnId;
}

interface ToastState {
  id: number;
  tone: 'info' | 'warn' | 'error';
  text: string;
}

export interface BoardKanbanViewProps {
  lang: Lang;
  filteredState: MergedPmState;
  allTasks: MergedPmState['tasks'];
  terminals: HcTerminal[];
  boardScopePm: string;
  showMachineBadges: boolean;
  hasAnyFilter: boolean;
  /** False until the first fetch for this host finishes; an empty list is not yet real. */
  projectsLoaded?: boolean;
  nowMs: number;
  collapsedColumns: KanbanColumnId[];
  showDroppedInDone: boolean;
  forceShowDropped: boolean;
  onToggleColumnCollapsed: (col: KanbanColumnId) => void;
  onToggleShowDroppedInDone: () => void;
  onSelectProject: (pmKey: string, opts?: { threadId?: string | null; openDiff?: boolean }) => void;
  onOpenNewProject: () => void;
  onClearFilters: () => void;
  onRefreshState: (machine?: string | null) => Promise<void>;
  onTaskContextMenu: (
    e: React.MouseEvent<HTMLElement>,
    task: KanbanTaskCard['raw'],
    pm: PmRecord | null,
    openDiff: (diff: boolean) => void,
  ) => void;
}

export function BoardKanbanView({
  lang,
  filteredState,
  allTasks,
  terminals,
  boardScopePm,
  showMachineBadges,
  hasAnyFilter,
  projectsLoaded = true,
  nowMs,
  collapsedColumns,
  showDroppedInDone,
  forceShowDropped,
  onToggleColumnCollapsed,
  onToggleShowDroppedInDone,
  onSelectProject,
  onOpenNewProject,
  onClearFilters,
  onRefreshState,
  onTaskContextMenu,
}: BoardKanbanViewProps) {
  const zh = lang === 'zh';
  const [doneLimit, setDoneLimit] = useState(DONE_PAGE_SIZE);
  const [optimisticStatus, setOptimisticStatus] = useState<Record<string, string>>({});
  const [dragState, setDragState] = useState<PendingDragState | null>(null);
  const [hoverCol, setHoverCol] = useState<KanbanColumnId | null>(null);
  const [quickMenuTaskId, setQuickMenuTaskId] = useState<string | null>(null);
  const [blockedPrompt, setBlockedPrompt] = useState<BlockedPromptState | null>(null);
  const [reopenPrompt, setReopenPrompt] = useState<ReopenPromptState | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const colRefs = useRef<Partial<Record<KanbanColumnId, HTMLElement | null>>>({});
  const suppressNextClickRef = useRef(false);
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);

  const showToast = useCallback((tone: ToastState['tone'], text: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    const id = ++toastSeqRef.current;
    setToast({ id, tone, text });
    toastTimerRef.current = window.setTimeout(() => {
      setToast((cur) => (cur?.id === id ? null : cur));
      toastTimerRef.current = null;
    }, 3600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Close quick status menu on outside click / Escape
  useEffect(() => {
    if (!quickMenuTaskId) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-kanban-quick-menu]')) return;
      setQuickMenuTaskId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setQuickMenuTaskId(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [quickMenuTaskId]);

  const effectiveShowDropped = showDroppedInDone || forceShowDropped;

  const columns = useMemo(
    () =>
      groupTasksByKanbanColumn(filteredState, terminals, {
        showDroppedInDone: effectiveShowDropped,
        optimisticStatusByTaskId: optimisticStatus,
      }),
    [filteredState, terminals, effectiveShowDropped, optimisticStatus],
  );

  // Clear optimistic overrides once backend state reflects them
  useEffect(() => {
    setOptimisticStatus((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const taskId of keys) {
        const live = filteredState.tasks.find((tk) => tk.id === taskId);
        if (!live || live.status === prev[taskId]) {
          delete next[taskId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [filteredState.tasks]);

  const executeStatusTransition = useCallback(
    async (card: KanbanTaskCard, targetCol: KanbanColumnId, note?: string) => {
      const cmd = buildKanbanStatusCommand(card.raw, targetCol, { note });
      if (!cmd.ok) {
        if (cmd.reason === 'note_required') {
          setBlockedPrompt({ card, note: '' });
        }
        return;
      }

      setSubmitting(true);
      setOptimisticStatus((prev) => ({ ...prev, [card.id]: cmd.targetStatus }));
      const machine = card.machine || card.pm?.machine || null;
      const cwd = card.pm?.repo || null;

      try {
        const res = await tauriBridge.pmExec(cmd.args, machine, cwd);
        if (res.code !== 0) {
          throw new Error((res.stderr || res.stdout || `exit ${res.code}`).trim());
        }

        if (targetCol === 'in_progress') {
          const liveTerm = terminalFor({ ...card.raw, type: 'task' }, terminals, card.machine);
          if (!liveTerm) {
            showToast('info', t(lang, 'boardInProgressNoWorkerHint'));
          } else {
            showToast('info', t(lang, 'boardStatusUpdated', kanbanColumnTitle(targetCol, lang)));
          }
        } else {
          showToast('info', t(lang, 'boardStatusUpdated', kanbanColumnTitle(targetCol, lang)));
        }

        await onRefreshState(machine);
      } catch (err) {
        setOptimisticStatus((prev) => {
          const next = { ...prev };
          delete next[card.id];
          return next;
        });
        const msg = err instanceof Error ? err.message : t(lang, 'boardStatusUpdateFailed');
        showToast('error', `${t(lang, 'boardStatusUpdateFailed')}: ${msg}`);
      } finally {
        setSubmitting(false);
      }
    },
    [terminals, lang, showToast, onRefreshState],
  );

  const requestStatusTransition = useCallback(
    (card: KanbanTaskCard, targetCol: KanbanColumnId) => {
      if (card.column === targetCol && !card.dropped) return;

      // Guardrail 1: Reopening a merged/released task asks confirmation first
      if (requiresReopenConfirm(card.raw, targetCol)) {
        setReopenPrompt({ card, targetCol });
        return;
      }

      // Guardrail 2: Moving to blocked requires a short reason (`--note`)
      if (targetCol === 'blocked') {
        setBlockedPrompt({ card, note: '' });
        return;
      }

      // Guardrail 3: Moving to done ALWAYS executes `--status done` (never `merged`)
      void executeStatusTransition(card, targetCol);
    },
    [executeStatusTransition],
  );

  const detectColumnAtPoint = useCallback((clientX: number, clientY: number): KanbanColumnId | null => {
    if (typeof document !== 'undefined' && typeof document.elementsFromPoint === 'function') {
      const els = document.elementsFromPoint(clientX, clientY);
      for (const el of els) {
        const colEl = (el as HTMLElement).closest?.('[data-kanban-column]') as HTMLElement | null;
        const colId = colEl?.dataset?.kanbanColumn as KanbanColumnId | undefined;
        if (colId && (KANBAN_COLUMN_ORDER as readonly string[]).includes(colId)) {
          return colId;
        }
      }
    }
    // Fallback to column rect hit-test (works reliably in jsdom and edge cases)
    for (const colId of KANBAN_COLUMN_ORDER) {
      const el = colRefs.current[colId];
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        return colId;
      }
    }
    return null;
  }, []);

  // Global Pointer Events listeners while dragging
  useEffect(() => {
    if (!dragState) return;

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerId !== dragState.pointerId) return;
      const dx = e.clientX - dragState.startX;
      const dy = e.clientY - dragState.startY;
      const becameActive = dragState.active || Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX;
      if (becameActive) {
        suppressNextClickRef.current = true;
        setHoverCol(detectColumnAtPoint(e.clientX, e.clientY));
      }
      setDragState((prev) =>
        prev
          ? {
              ...prev,
              curX: e.clientX,
              curY: e.clientY,
              active: becameActive,
            }
          : null,
      );
    };

    const finishDrag = (e: PointerEvent, cancelled: boolean) => {
      if (e.pointerId !== dragState.pointerId) return;
      const wasActive = dragState.active;
      const dropCol = !cancelled && wasActive ? detectColumnAtPoint(e.clientX, e.clientY) : null;
      const droppedCard = dragState.card;
      setDragState(null);
      setHoverCol(null);
      if (wasActive) {
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 60);
      }
      if (dropCol && dropCol !== droppedCard.column) {
        requestStatusTransition(droppedCard, dropCol);
      }
    };

    const onPointerUp = (e: PointerEvent) => finishDrag(e, false);
    const onPointerCancel = (e: PointerEvent) => finishDrag(e, true);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDragState(null);
        setHoverCol(null);
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [dragState, detectColumnAtPoint, requestStatusTransition]);

  const handleCardPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, card: KanbanTaskCard) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, [data-kanban-quick-menu]')) return;
      suppressNextClickRef.current = false;
      setDragState({
        card,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        curX: e.clientX,
        curY: e.clientY,
        active: false,
      });
    },
    [],
  );

  const totalVisibleCards = columns.reduce((acc, c) => acc + c.tasks.length, 0);
  const showEmptyBoard = totalVisibleCards === 0 && filteredState.pms.length === 0;
  const showFilterEmpty = totalVisibleCards === 0 && hasAnyFilter;

  return (
    <div className={styles.kanbanShell} data-testid="board-kanban-view">
      {showFilterEmpty ? (
        <div className={styles.emptyStateCard} data-testid="board-filter-empty">
          <Sparkles size={26} className={styles.emptyStateIcon} />
          <div className={styles.emptyStateTitle}>{t(lang, 'boardFilterEmptyTitle')}</div>
          <div className={styles.emptyStateHint}>{t(lang, 'boardFilterEmptyHint')}</div>
          <button
            type="button"
            data-testid="board-empty-clear-filters-btn"
            onClick={onClearFilters}
            className={styles.emptyPrimaryBtn}
          >
            <span>{t(lang, 'boardFilterClear')}</span>
          </button>
        </div>
      ) : showEmptyBoard && !projectsLoaded ? (
        <div className={styles.emptyStateCard} role="status" data-testid="board-projects-loading">
          <span className="conversation-loading-lines" aria-hidden="true"><i /><i /></span>
          <div className={styles.emptyStateHint}>{t(lang, 'loadingProjects')}</div>
        </div>
      ) : showEmptyBoard ? (
        <div className={styles.emptyStateCard}>
          <DuduLogo size={34} />
          <div className={styles.emptyStateTitle}>{t(lang, 'noProjects')}</div>
          <button
            type="button"
            onClick={onOpenNewProject}
            className={styles.emptyPrimaryBtn}
          >
            <Plus size={14} />
            <span>{t(lang, 'newProject')}</span>
          </button>
        </div>
      ) : (
        <div className={styles.kanbanScroller}>
          <div className={styles.kanbanColumnsRow}>
            {columns.map((col) => {
              const isCollapsed = collapsedColumns.includes(col.id);
              const isDropTarget = Boolean(
                dragState?.active && hoverCol === col.id && dragState.card.column !== col.id,
              );
              const colColor = kanbanColumnAccent(col.id);
              const visibleTasks =
                col.id === 'done' ? col.tasks.slice(0, doneLimit) : col.tasks;
              const remainingDone =
                col.id === 'done' ? Math.max(0, col.tasks.length - doneLimit) : 0;

              if (isCollapsed) {
                return (
                  <section
                    key={col.id}
                    ref={(el) => {
                      colRefs.current[col.id] = el;
                    }}
                    data-kanban-column={col.id}
                    data-testid={`kanban-col-${col.id}`}
                    data-collapsed="true"
                    className={`${styles.kanbanColCollapsed} ${
                      isDropTarget ? styles.kanbanColDropTarget : ''
                    }`}
                  >
                    <button
                      type="button"
                      data-testid={`kanban-col-toggle-${col.id}`}
                      onClick={() => onToggleColumnCollapsed(col.id)}
                      title={t(lang, 'boardColExpand')}
                      aria-label={t(lang, 'boardColExpand')}
                      className={styles.kanbanColCollapsedBtn}
                    >
                      <ChevronRight size={13} className={styles.kanbanColChevron} />
                      <span
                        className={styles.kanbanColDot}
                        style={{ backgroundColor: colColor }}
                      />
                      <span className={`${styles.kanbanColCount} tabular-nums`}>
                        {col.tasks.length}
                      </span>
                      <span className={styles.kanbanColVerticalTitle}>
                        {kanbanColumnTitle(col.id, lang)}
                      </span>
                    </button>
                  </section>
                );
              }

              return (
                <section
                  key={col.id}
                  ref={(el) => {
                    colRefs.current[col.id] = el;
                  }}
                  data-kanban-column={col.id}
                  data-testid={`kanban-col-${col.id}`}
                  data-collapsed="false"
                  className={`${styles.kanbanCol} ${
                    isDropTarget ? styles.kanbanColDropTarget : ''
                  }`}
                >
                  {/* Column Header */}
                  <div className={styles.kanbanColHeader}>
                    <div className={styles.kanbanColHeaderLeft}>
                      <span
                        className={styles.kanbanColDot}
                        style={{ backgroundColor: colColor }}
                      />
                      <span className={styles.kanbanColTitle}>
                        {kanbanColumnTitle(col.id, lang)}
                      </span>
                      <span className={`${styles.kanbanColCount} tabular-nums`}>
                        {col.tasks.length}
                      </span>
                    </div>

                    <div className={styles.kanbanColHeaderRight}>
                      {col.id === 'done' && col.droppedCount > 0 && !forceShowDropped && (
                        <button
                          type="button"
                          data-testid="kanban-done-include-dropped-btn"
                          aria-pressed={showDroppedInDone}
                          onClick={onToggleShowDroppedInDone}
                          className={`${styles.kanbanDroppedChip} ${
                            showDroppedInDone ? styles.kanbanDroppedChipActive : ''
                          }`}
                        >
                          {t(lang, 'boardColIncludeDropped')}
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid={`kanban-col-toggle-${col.id}`}
                        onClick={() => onToggleColumnCollapsed(col.id)}
                        title={t(lang, 'boardColCollapse')}
                        aria-label={t(lang, 'boardColCollapse')}
                        className={styles.kanbanColCollapseBtn}
                      >
                        <ChevronLeft size={13} />
                      </button>
                    </div>
                  </div>

                  {/* Cards List */}
                  <div className={styles.kanbanCardsList}>
                    {visibleTasks.length === 0 ? (
                      <div className={styles.kanbanColEmpty}>
                        {zh ? '暂无任务' : 'No tasks'}
                      </div>
                    ) : (
                      visibleTasks.map((card) => {
                        const steps =
                          !card.ended && !card.dropped ? parseTaskSteps(card.raw, lang) : null;
                        const relAge = card.updated
                          ? ageFrom(
                              card.updated,
                              nowMs,
                              lang,
                              machineClockOffsetMs(filteredState, card.machine),
                            )
                          : '';
                        const parentRef = card.parent
                          ? parentThread(allTasks, card.raw)
                          : null;
                        const parentRec = parentRef
                          ? allTasks.find((tk) => tk.id === parentRef.task)
                          : undefined;
                        const isDraggingSelf = Boolean(
                          dragState?.active && dragState.card.id === card.id,
                        );
                        const isQuickMenuOpen = quickMenuTaskId === card.id;

                        return (
                          <div
                            key={card.id}
                            role="button"
                            tabIndex={0}
                            data-testid={`board-task-row-${card.id}`}
                            data-kanban-card={card.id}
                            onPointerDown={(e) => handleCardPointerDown(e, card)}
                            onContextMenu={(e) =>
                              onTaskContextMenu(e, card.raw, card.pm, (openDiff) =>
                                onSelectProject(card.pmKey, { threadId: card.id, openDiff }),
                              )
                            }
                            onClick={() => {
                              if (suppressNextClickRef.current) return;
                              onSelectProject(card.pmKey, { threadId: card.id });
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                onSelectProject(card.pmKey, { threadId: card.id });
                              }
                            }}
                            className={`${styles.kanbanCard} ${
                              card.waiting ? styles.kanbanCardBlocked : ''
                            } ${isDraggingSelf ? styles.kanbanCardDragging : ''}`}
                          >
                            {/* Row 1: Status glyph + #num + Project (global) + Machine + Relative Age */}
                            <div className={styles.kanbanCardRow1}>
                              <div className={styles.kanbanCardRow1Left}>
                                <BoardStatusMark
                                  status={card.status}
                                  liveWorking={card.liveWorking}
                                  waiting={card.waiting}
                                  offline={card.offline}
                                  ended={card.ended}
                                  dropped={card.dropped}
                                  size={14}
                                />
                                {card.number != null && (
                                  <span className={`${styles.kanbanCardNum} font-mono tabular-nums`}>
                                    #{card.number}
                                  </span>
                                )}
                                {!boardScopePm && (
                                  <span className={styles.kanbanProjectBadge}>
                                    <span
                                      className={styles.kanbanProjectDot}
                                      style={{ backgroundColor: `var(--${card.pmColorToken})` }}
                                    />
                                    <span className={styles.kanbanProjectName}>{card.pmTitle}</span>
                                  </span>
                                )}
                              </div>
                              {relAge && (
                                <span className={`${styles.kanbanCardAge} tabular-nums`}>
                                  {relAge}
                                </span>
                              )}
                            </div>

                            {/* Row 2: Title (2-line clamp) + Answered badge if applicable */}
                            <div className={styles.kanbanCardTitleRow}>
                              <div
                                className={`${styles.kanbanCardTitle} ${
                                  card.waiting ? styles.kanbanCardTitleBlocked : ''
                                }`}
                              >
                                {card.title}
                              </div>
                              {card.answered && card.column === 'in_progress' && (
                                <span className={styles.kanbanAnsweredPill}>
                                  {t(lang, 'answered')}
                                </span>
                              )}
                            </div>

                            {/* Optional Blocked Options Prompt */}
                            {card.waiting && card.optionsCount > 0 && (
                              <div className={styles.kanbanOptionsHint}>
                                <AlertCircle size={11.5} />
                                <span>{t(lang, 'boardOptionsWaiting', card.optionsCount)}</span>
                              </div>
                            )}

                            {/* Row 3: Steps + Branch + Agent/Model + Parent/Deps + Quick Status Trigger */}
                            <div className={styles.kanbanCardRow3}>
                              <div className={styles.kanbanCardMetaLeft}>
                                {steps?.hasPlan && steps.pill && (
                                  <span className={`${styles.stepChip} font-mono tabular-nums`}>
                                    {steps.pill}
                                  </span>
                                )}
                                {card.branch && (
                                  <span
                                    className={`${styles.kanbanBranchPill} font-mono`}
                                    title={card.branch}
                                  >
                                    <GitBranch size={10} />
                                    <span>{card.branch}</span>
                                  </span>
                                )}
                                {card.agent.displayChip && (
                                  <span className={`${styles.agentMiniChip} font-mono`}>
                                    {card.agent.displayChip}
                                  </span>
                                )}
                                {showMachineBadges && card.machine && (
                                  <span className={`${styles.kanbanMachineChip} font-mono`}>
                                    <Server size={9.5} />
                                    <span>{card.machine}</span>
                                  </span>
                                )}
                                {parentRef && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onSelectProject(parentRec?.pm || card.pmKey, {
                                        threadId: parentRef.task,
                                      });
                                    }}
                                    className={`${styles.kanbanRelChip} font-mono`}
                                    title={parentRef.title}
                                  >
                                    ↳ {parentRef.number ? `#${parentRef.number}` : parentRef.title}
                                  </button>
                                )}
                                {card.dependsOn.length > 0 && (
                                  <span className={`${styles.kanbanRelChip} tabular-nums`}>
                                    <Link2 size={9.5} />
                                    <span>{t(lang, 'boardDepsCount', card.dependsOn.length)}</span>
                                  </span>
                                )}
                              </div>

                              {/* Quick status transition menu trigger */}
                              <div className={styles.kanbanQuickMenuWrap} data-kanban-quick-menu>
                                <button
                                  type="button"
                                  data-testid={`kanban-card-status-btn-${card.id}`}
                                  aria-label={t(lang, 'boardMoveStatus')}
                                  title={t(lang, 'boardMoveStatus')}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setQuickMenuTaskId((cur) => (cur === card.id ? null : card.id));
                                  }}
                                  className={styles.kanbanQuickBtn}
                                >
                                  <MoreHorizontal size={13} />
                                </button>

                                {isQuickMenuOpen && (
                                  <div
                                    className={styles.kanbanQuickMenu}
                                    data-testid={`kanban-card-status-menu-${card.id}`}
                                    role="menu"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <div className={styles.filterGroupHeading}>
                                      {t(lang, 'boardMoveStatus')}
                                    </div>
                                    {KANBAN_COLUMN_ORDER.map((targetCol) => {
                                      const active = card.column === targetCol && !card.dropped;
                                      return (
                                        <button
                                          key={targetCol}
                                          type="button"
                                          role="menuitem"
                                          data-testid={`kanban-move-${card.id}-to-${targetCol}`}
                                          disabled={active || submitting}
                                          onClick={() => {
                                            setQuickMenuTaskId(null);
                                            requestStatusTransition(card, targetCol);
                                          }}
                                          className={`${styles.filterOption} ${
                                            active ? styles.filterOptionSelected : ''
                                          }`}
                                        >
                                          <span
                                            className={styles.filterColorDot}
                                            style={{ backgroundColor: kanbanColumnAccent(targetCol) }}
                                          />
                                          <span className={styles.filterOptionLabel}>
                                            {kanbanColumnTitle(targetCol, lang)}
                                          </span>
                                          {active && <Check size={11} />}
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })
                    )}

                    {remainingDone > 0 && (
                      <button
                        type="button"
                        data-testid="kanban-done-load-more"
                        onClick={() => setDoneLimit((n) => n + DONE_PAGE_SIZE)}
                        className={styles.kanbanLoadMoreBtn}
                      >
                        {t(lang, 'boardColLoadMore', remainingDone)}
                      </button>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
      )}

      {/* Floating Pointer Drag Ghost */}
      {dragState?.active && (
        <div
          data-testid="kanban-drag-ghost"
          className={styles.kanbanDragGhost}
          style={{
            left: dragState.curX + 12,
            top: dragState.curY - 18,
          }}
        >
          <div className={styles.kanbanCardRow1}>
            <div className={styles.kanbanCardRow1Left}>
              <BoardStatusMark
                status={dragState.card.status}
                liveWorking={dragState.card.liveWorking}
                waiting={dragState.card.waiting}
                ended={dragState.card.ended}
                dropped={dragState.card.dropped}
                size={13.5}
              />
              {dragState.card.number != null && (
                <span className={`${styles.kanbanCardNum} font-mono tabular-nums`}>
                  #{dragState.card.number}
                </span>
              )}
              <span className={styles.kanbanProjectName}>{dragState.card.pmTitle}</span>
            </div>
          </div>
          <div className={styles.kanbanCardTitle}>{dragState.card.title}</div>
        </div>
      )}

      {/* Guardrail Modal 1: Block Reason Prompt */}
      {blockedPrompt && (
        <div
          className={styles.kanbanModalBackdrop}
          data-testid="kanban-blocked-modal"
          onClick={() => setBlockedPrompt(null)}
        >
          <div
            className={styles.kanbanModalCard}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.kanbanModalHeader}>
              <span>{t(lang, 'boardBlockedPromptTitle')}</span>
              <button
                type="button"
                onClick={() => setBlockedPrompt(null)}
                className={styles.kanbanModalClose}
              >
                <X size={14} />
              </button>
            </div>
            <div className={styles.kanbanModalSub}>
              {blockedPrompt.card.number != null ? `#${blockedPrompt.card.number} · ` : ''}
              {blockedPrompt.card.title}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = blockedPrompt.note.trim();
                if (!trimmed) return;
                const target = blockedPrompt.card;
                setBlockedPrompt(null);
                void executeStatusTransition(target, 'blocked', trimmed);
              }}
              className={styles.kanbanModalForm}
            >
              <input
                type="text"
                autoFocus
                data-testid="kanban-blocked-note-input"
                value={blockedPrompt.note}
                onChange={(e) =>
                  setBlockedPrompt((prev) => (prev ? { ...prev, note: e.target.value } : null))
                }
                placeholder={t(lang, 'boardBlockedPromptPlaceholder')}
                className={styles.kanbanModalInput}
              />
              <div className={styles.kanbanModalActions}>
                <button
                  type="button"
                  onClick={() => setBlockedPrompt(null)}
                  className={styles.kanbanModalCancelBtn}
                >
                  {t(lang, 'cancel')}
                </button>
                <button
                  type="submit"
                  data-testid="kanban-blocked-confirm-btn"
                  disabled={!blockedPrompt.note.trim() || submitting}
                  className={styles.kanbanModalConfirmBtn}
                >
                  {t(lang, 'boardBlockedPromptConfirm')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Guardrail Modal 2: Reopen Merged/Released Confirmation */}
      {reopenPrompt && (
        <div
          className={styles.kanbanModalBackdrop}
          data-testid="kanban-reopen-modal"
          onClick={() => setReopenPrompt(null)}
        >
          <div
            className={styles.kanbanModalCard}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.kanbanModalHeader}>
              <span>{t(lang, 'boardReopenConfirmTitle')}</span>
              <button
                type="button"
                onClick={() => setReopenPrompt(null)}
                className={styles.kanbanModalClose}
              >
                <X size={14} />
              </button>
            </div>
            <div className={styles.kanbanModalSub}>
              {t(lang, 'boardReopenConfirmBody')}
            </div>
            <div className={styles.kanbanModalActions}>
              <button
                type="button"
                onClick={() => setReopenPrompt(null)}
                className={styles.kanbanModalCancelBtn}
              >
                {t(lang, 'cancel')}
              </button>
              <button
                type="button"
                data-testid="kanban-reopen-confirm-btn"
                disabled={submitting}
                onClick={() => {
                  const { card, targetCol } = reopenPrompt;
                  setReopenPrompt(null);
                  if (targetCol === 'blocked') {
                    setBlockedPrompt({ card, note: '' });
                  } else {
                    void executeStatusTransition(card, targetCol);
                  }
                }}
                className={styles.kanbanModalConfirmBtn}
              >
                {t(lang, 'boardReopenConfirmAction')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lightweight Feedback Toast */}
      {toast && (
        <div
          role="status"
          data-testid="kanban-toast"
          className={`${styles.kanbanToast} ${
            toast.tone === 'error' ? styles.kanbanToastError : ''
          }`}
        >
          <span>{toast.text}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className={styles.kanbanToastClose}
          >
            <X size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
