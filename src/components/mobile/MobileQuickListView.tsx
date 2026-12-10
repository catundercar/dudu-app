import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  Folder,
  MoreHorizontal,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { QuickSessionRecord } from '../../bridge/types';
import {
  ageFrom,
  contextShort,
  extractQuickQuestion,
  filterQuickSessionsByScope,
  formatQuickExecError,
  machineClockOffsetMs,
  quickEngineDisplay,
  quickLinkedProjectsSummary,
  type QuickScopeFilter,
  quickSessionMachine,
  quickSessionProjectName,
  quickSessionProjectSlug,
  quickSessionSourceId,
  resolveQuickLiveState,
  splitArchivedQuickSessions,
  t,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import { EDGE_SWIPE_ZONE_PX } from './mobileGestures';
import type { RemoteHostRecord } from './mobileHostAdapter';
import { MobileQuickCreateComposer } from './MobileQuickCreateComposer';
import { useMobileKeyboard } from './useMobileKeyboard';

export type QuickListFilterKey =
  | 'all'
  | 'unlinked'
  | 'by_project'
  | `project:${string}`
  | 'local'
  | `ssh:${string}`;

export interface MobileQuickListViewProps {
  activeHost: RemoteHostRecord | null;
  previewOnly?: boolean;
  initialProjectSlug?: string | null;
  initialMachine?: string | null;
  focusNew?: boolean;
  onBack: () => void;
  onSelectQuick: (quickId: string, initialSession?: QuickSessionRecord | null) => void;
  onSelectProject?: (pmKey: string) => void;
  onActionMenuOpenChange?: (open: boolean) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

export const MobileQuickListView: React.FC<MobileQuickListViewProps> = ({
  activeHost,
  previewOnly = false,
  initialProjectSlug = null,
  initialMachine = null,
  focusNew = false,
  onBack,
  onSelectQuick,
  onActionMenuOpenChange,
  onRegisterBackHandler,
}) => {
  const { mergedState, terminals, lang, refreshAll, refreshRemote } = useApp();
  const zh = lang === 'zh';

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [filter, setFilter] = useState<QuickListFilterKey>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [swipedRowId, setSwipedRowId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<QuickSessionRecord | null>(null);
  const [busyRowId, setBusyRowId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [createPickerOpen, setCreatePickerOpen] = useState(false);

  const keyboard = useMobileKeyboard(!previewOnly);
  const closeCreatePickerRef = useRef<(() => boolean) | null>(null);
  const touchStartRef = useRef<{ id: string; x: number; y: number } | null>(null);

  useEffect(() => {
    onActionMenuOpenChange?.(moreMenuOpen || Boolean(deleteTarget) || createPickerOpen);
  }, [moreMenuOpen, deleteTarget, createPickerOpen, onActionMenuOpenChange]);

  useEffect(() => {
    if (previewOnly || !onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      if (deleteTarget) {
        setDeleteTarget(null);
        return true;
      }
      if (closeCreatePickerRef.current?.()) {
        return true;
      }
      if (moreMenuOpen) {
        setMoreMenuOpen(false);
        return true;
      }
      if (searchOpen) {
        setSearchOpen(false);
        setQuery('');
        return true;
      }
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [previewOnly, onRegisterBackHandler, deleteTarget, moreMenuOpen, searchOpen]);

  useEffect(() => {
    if (previewOnly) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [previewOnly]);

  const { active: activeQuickRows, archived: archivedQuickRows } = useMemo(
    () => splitArchivedQuickSessions(mergedState.quick_sessions ?? []),
    [mergedState.quick_sessions],
  );

  const linkedProjectBuckets = useMemo(
    () => quickLinkedProjectsSummary(activeQuickRows, mergedState.pms),
    [activeQuickRows, mergedState.pms],
  );

  const unlinkedCount = useMemo(
    () => activeQuickRows.filter((q) => !quickSessionProjectSlug(q)).length,
    [activeQuickRows],
  );

  const linkedCount = useMemo(
    () => activeQuickRows.filter((q) => Boolean(quickSessionProjectSlug(q))).length,
    [activeQuickRows],
  );

  const remoteMachineNames = useMemo(() => {
    const names = new Set<string>();
    for (const q of activeQuickRows) {
      const m = quickSessionMachine(q);
      if (m) names.add(m);
    }
    return Array.from(names).sort();
  }, [activeQuickRows]);

  const filteredActive = useMemo(() => {
    if (filter === 'local' || filter.startsWith('ssh:')) {
      return filterQuickSessionsByScope(activeQuickRows, 'all', {
        query,
        machineFilter: filter as 'local' | `ssh:${string}`,
        pms: mergedState.pms,
      });
    }
    return filterQuickSessionsByScope(activeQuickRows, filter as QuickScopeFilter, {
      query,
      pms: mergedState.pms,
    });
  }, [activeQuickRows, filter, query, mergedState.pms]);

  const filteredArchived = useMemo(() => {
    const qLower = query.trim().toLowerCase();
    if (!qLower) return archivedQuickRows;
    return archivedQuickRows.filter((item) => {
      const m = quickSessionMachine(item);
      return `${item.title} ${item.id} ${m}`.toLowerCase().includes(qLower);
    });
  }, [archivedQuickRows, query]);

  const runQuickRowAction = useCallback(
    async (action: 'archive' | 'restore' | 'delete', q: QuickSessionRecord) => {
      setBusyRowId(q.id);
      setSwipedRowId(null);
      setActionError('');
      const qMachine = quickSessionMachine(q);
      try {
        const res = await tauriBridge.pmExec(
          ['quick', action, quickSessionSourceId(q), '--json'],
          qMachine || null,
        );
        if (res.code === 0) {
          await (qMachine ? refreshRemote() : refreshAll());
        } else {
          setActionError(formatQuickExecError(lang, action, res));
        }
      } catch (err) {
        setActionError(formatQuickExecError(lang, action, err));
      } finally {
        setBusyRowId(null);
      }
    },
    [refreshAll, refreshRemote, lang],
  );

  const handleArchiveAllIdle = useCallback(async () => {
    setMoreMenuOpen(false);
    setActionError('');
    const idleRows = activeQuickRows.filter((q) => q.status === 'idle');
    let anyLocalSucceeded = false;
    let anyRemoteSucceeded = false;
    let firstErr = '';
    for (const q of idleRows) {
      const qMachine = quickSessionMachine(q);
      try {
        const res = await tauriBridge.pmExec(
          ['quick', 'archive', quickSessionSourceId(q), '--json'],
          qMachine || null,
        );
        if (res.code === 0) {
          if (qMachine) anyRemoteSucceeded = true;
          else anyLocalSucceeded = true;
        } else if (!firstErr) {
          firstErr = formatQuickExecError(lang, 'archive', res);
        }
      } catch (err) {
        if (!firstErr) {
          firstErr = formatQuickExecError(lang, 'archive', err);
        }
      }
    }
    if (firstErr) {
      setActionError(firstErr);
    }
    if (anyLocalSucceeded) {
      await refreshAll();
    }
    if (anyRemoteSucceeded) {
      await refreshRemote();
    }
  }, [activeQuickRows, refreshAll, refreshRemote, lang]);

  const handleQuickCreated = useCallback(
    (quickId: string, session: QuickSessionRecord | null) => {
      if (quickId) {
        onSelectQuick(quickId, session);
      }
    },
    [onSelectQuick],
  );

  return (
    <div
      data-testid="mobile-quick-list-view"
      style={{
        marginTop: keyboard.viewportTop,
        marginBottom: keyboard.bottomOffset,
        flex: 1,
        minHeight: 0,
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--m-bg)',
        color: 'var(--m-ink)',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* Top Safe-Area Navigation Bar */}
      <header
        data-testid="mobile-quick-list-header"
        style={{
          paddingTop: 'calc(6px + var(--mobile-header-safe-top, env(safe-area-inset-top)))',
          paddingLeft: 14,
          paddingRight: 14,
          paddingBottom: 6,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          data-testid="quick-list-back-btn"
          className="mobile-circle-btn"
          onClick={onBack}
          aria-label={zh ? '返回收件箱' : 'Back to Inbox'}
        >
          <ChevronLeft size={18} />
        </button>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, position: 'relative' }}>
          <button
            type="button"
            data-testid="quick-list-search-btn"
            className="mobile-circle-btn"
            onClick={() => setSearchOpen((prev) => !prev)}
            aria-label={zh ? '搜索会话' : 'Search sessions'}
          >
            <Search size={15} />
          </button>

          <button
            type="button"
            data-testid="quick-list-more-btn"
            className="mobile-circle-btn"
            onClick={() => setMoreMenuOpen((prev) => !prev)}
            aria-label={zh ? '更多操作' : 'More actions'}
          >
            <MoreHorizontal size={16} />
          </button>

          {moreMenuOpen && (
            <div
              data-testid="quick-list-more-menu"
              style={{
                position: 'absolute',
                top: 42,
                right: 0,
                minWidth: 185,
                padding: 5,
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line-strong)',
                boxShadow: 'var(--shadow-float)',
                zIndex: 60,
              }}
            >
              <button
                type="button"
                data-testid="quick-list-archive-all-idle"
                onClick={() => void handleArchiveAllIdle()}
                style={{
                  width: '100%',
                  height: 36,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-lg)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 13.5,
                  color: 'var(--m-ink)',
                  textAlign: 'left',
                }}
              >
                <Archive size={14} style={{ color: 'var(--m-ink-2)' }} />
                <span>{t(lang, 'quickArchiveAllIdle')}</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Scrollable Session List */}
      <div
        className="scrollbar-hidden"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch',
          padding: '8px 18px calc(156px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
        }}
      >
        {/* Hero Block */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h1
            style={{
              margin: 0,
              fontSize: 27,
              fontWeight: 700,
              letterSpacing: '-0.028em',
              lineHeight: 1.15,
              color: 'var(--m-ink)',
            }}
          >
            {t(lang, 'noWorkspace')}
          </h1>
          <div style={{ fontSize: 12.5, color: 'var(--m-ink-3)' }}>
            {t(lang, 'quickSandboxSubtitle')}
          </div>
        </div>

        {actionError && (
          <div
            role="alert"
            data-testid="quick-list-action-error"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '9px 12px',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-dot-warn)',
              color: 'var(--m-dot-warn)',
              fontSize: 12.5,
              lineHeight: 1.4,
            }}
          >
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{actionError}</span>
            <button
              type="button"
              data-testid="quick-list-action-error-dismiss"
              onClick={() => setActionError('')}
              aria-label={zh ? '关闭错误提示' : 'Dismiss error'}
              style={{ color: 'var(--m-dot-warn)', flexShrink: 0, padding: 2 }}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* Search Bar */}
        {searchOpen && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              height: 36,
              padding: '0 12px',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line-strong)',
            }}
          >
            <Search size={14} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
            <input
              type="text"
              data-testid="quick-list-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={zh ? '搜索标题、引擎或机器…' : 'Filter by title, engine, or host…'}
              autoFocus
              style={{
                flex: 1,
                border: 'none',
                outline: 'none',
                background: 'transparent',
                fontSize: 16,
                color: 'var(--m-ink)',
              }}
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} style={{ color: 'var(--m-ink-3)' }}>
                <X size={13} />
              </button>
            )}
          </div>
        )}

        {/* Filter Pills: All / Unlinked / By Project (+ per-project & remote machine pills) */}
        <div
          data-testid="quick-list-filters"
          className="scrollbar-hidden"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            overflowX: 'auto',
            overscrollBehaviorX: 'contain',
            flexShrink: 0,
          }}
        >
          {(
            [
              { id: 'all' as QuickListFilterKey, label: t(lang, 'quickFilterAll'), cnt: activeQuickRows.length },
              { id: 'unlinked' as QuickListFilterKey, label: t(lang, 'quickFilterUnlinked'), cnt: unlinkedCount },
              { id: 'by_project' as QuickListFilterKey, label: t(lang, 'quickFilterByProject'), cnt: linkedCount },
              ...linkedProjectBuckets.map((b) => ({
                id: `project:${b.machine}::${b.slug}` as QuickListFilterKey,
                label: b.name,
                cnt: b.count,
                isProject: true,
              })),
              ...remoteMachineNames.map((mName) => ({
                id: `ssh:${mName}` as QuickListFilterKey,
                label: `ssh:${mName}`,
                cnt: activeQuickRows.filter((q) => quickSessionMachine(q) === mName).length,
                isProject: false,
              })),
            ]
          ).map((pill) => {
            const active = filter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                data-testid={`quick-filter-${pill.id}`}
                className="m-press-pill"
                onClick={() => setFilter(pill.id)}
                style={{
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-pill)',
                  fontSize: 12.5,
                  fontWeight: active ? 600 : 500,
                  color: active ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                  backgroundColor: active ? 'var(--m-cta-bg)' : 'transparent',
                  border: active ? '1px solid transparent' : '1px solid var(--m-line)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {'isProject' in pill && pill.isProject && <Folder size={11.5} style={{ flexShrink: 0 }} />}
                <span>{pill.label}</span>
                <span className="font-mono tabular-nums" style={{ opacity: 0.68, fontSize: 11.5 }}>
                  {pill.cnt}
                </span>
              </button>
            );
          })}
        </div>

        {/* Active QuickSessions */}
        {filteredActive.length === 0 ? (
          <div
            data-testid="quick-list-empty"
            style={{
              padding: '38px 20px',
              borderRadius: 'var(--radius-bubble)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line)',
              textAlign: 'center',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <NoWorkspaceIcon size={24} color="var(--m-ink-3)" />
            <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--m-ink)' }}>
              {t(lang, 'quickEmptyTitle')}
            </div>
            <div style={{ fontSize: 13, color: 'var(--m-ink-3)', maxWidth: 280 }}>
              {t(lang, 'quickEmptyHint')}
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {filteredActive.map((q) => {
              const qMachine = quickSessionMachine(q);
              const qProjSlug = quickSessionProjectSlug(q);
              const qProjName = quickSessionProjectName(q, mergedState.pms);
              const qLive = resolveQuickLiveState(q, terminals);
              const qQuestion = qLive.status === 'blocked' ? extractQuickQuestion(q) : null;
              const ctx = contextShort(q.context_tokens);
              const relAge = ageFrom(
                Number(q.last_active_ms) || q.updated_at,
                nowMs,
                lang,
                machineClockOffsetMs(mergedState, qMachine),
              );
              const isSwiped = swipedRowId === q.id;
              const dotStyle: React.CSSProperties =
                qLive.status === 'error'
                  ? { width: 7, height: 7, borderRadius: 'var(--radius-pill)', backgroundColor: 'var(--m-dot-warn)', flexShrink: 0 }
                  : qLive.status === 'blocked'
                    ? { width: 7, height: 7, borderRadius: 'var(--radius-pill)', backgroundColor: 'var(--m-dot-wait)', flexShrink: 0 }
                    : qLive.status === 'working'
                      ? { width: 7, height: 7, borderRadius: 'var(--radius-pill)', backgroundColor: 'var(--m-dot-work)', flexShrink: 0 }
                      : { width: 7, height: 7, borderRadius: 'var(--radius-pill)', border: '1.5px solid var(--m-ink-3)', flexShrink: 0 };

              return (
                <div
                  key={q.id}
                  data-swipe-horizontal="true"
                  data-horizontal-scroll="true"
                  onTouchStart={(e) => {
                    const touch = e.touches[0];
                    if (!touch || touch.clientX <= EDGE_SWIPE_ZONE_PX) return;
                    touchStartRef.current = { id: q.id, x: touch.clientX, y: touch.clientY };
                  }}
                  onTouchEnd={(e) => {
                    const st = touchStartRef.current;
                    touchStartRef.current = null;
                    const touch = e.changedTouches[0];
                    if (!st || st.id !== q.id || !touch) return;
                    const dx = touch.clientX - st.x;
                    const dy = touch.clientY - st.y;
                    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                      setSwipedRowId(dx < 0 ? q.id : null);
                    }
                  }}
                  style={{
                    position: 'relative',
                    overflow: 'hidden',
                    borderBottom: '1px solid var(--m-line)',
                  }}
                >
                  {/* Revealed Swipe-Left Actions */}
                  {isSwiped && (
                    <div
                      style={{
                        position: 'absolute',
                        top: 0,
                        right: 0,
                        bottom: 0,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        paddingRight: 2,
                        zIndex: 2,
                      }}
                    >
                      <button
                        type="button"
                        data-testid={`quick-row-archive-${q.id}`}
                        disabled={busyRowId === q.id}
                        onClick={() => void runQuickRowAction('archive', q)}
                        style={{
                          height: 34,
                          padding: '0 11px',
                          borderRadius: 'var(--radius-lg)',
                          backgroundColor: 'var(--m-surface-2)',
                          border: '1px solid var(--m-line-strong)',
                          color: 'var(--m-ink)',
                          fontSize: 12,
                          fontWeight: 550,
                        }}
                      >
                        {zh ? '归档' : 'Archive'}
                      </button>
                      <button
                        type="button"
                        data-testid={`quick-row-delete-${q.id}`}
                        disabled={busyRowId === q.id}
                        onClick={() => setDeleteTarget(q)}
                        style={{
                          height: 34,
                          padding: '0 11px',
                          borderRadius: 'var(--radius-lg)',
                          backgroundColor: 'var(--m-dot-warn)',
                          color: 'var(--on-emphasis)',
                          fontSize: 12,
                          fontWeight: 600,
                        }}
                      >
                        {zh ? '删除' : 'Delete'}
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    data-testid={`quick-session-row-${q.id}`}
                    className="m-press-row"
                    onClick={() => {
                      if (isSwiped) {
                        setSwipedRowId(null);
                        return;
                      }
                      onSelectQuick(q.id, q);
                    }}
                    style={{
                      width: '100%',
                      padding: '12px 2px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 11,
                      textAlign: 'left',
                      transform: isSwiped ? 'translateX(-124px)' : 'translateX(0)',
                      transition: 'transform 180ms ease',
                      backgroundColor: 'var(--m-bg)',
                    }}
                  >
                    <span style={dotStyle} />

                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                        <span
                          style={{
                            fontSize: 15,
                            fontWeight: 550,
                            color: 'var(--m-ink)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {q.title}
                        </span>
                        {qProjSlug && (
                          <span
                            data-testid={`mobile-quick-project-badge-${q.id}`}
                            style={{
                              fontSize: 11,
                              padding: '1px 6px',
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-surface-2)',
                              border: '1px solid var(--m-line)',
                              color: 'var(--m-ink-2)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 3,
                              maxWidth: 112,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                            }}
                          >
                            <Folder size={10} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {qProjName}
                            </span>
                          </span>
                        )}
                        {qMachine && (
                          <span
                            className="font-mono"
                            style={{
                              fontSize: 10.5,
                              padding: '1px 6px',
                              borderRadius: 'var(--radius-sm)',
                              backgroundColor: 'var(--m-surface-2)',
                              border: '1px solid var(--m-line)',
                              color: 'var(--m-ink-2)',
                              flexShrink: 0,
                            }}
                          >
                            {qMachine}
                          </span>
                        )}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 12,
                          color: 'var(--m-ink-3)',
                          minWidth: 0,
                          overflow: 'hidden',
                        }}
                      >
                        <span style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
                          {quickEngineDisplay(q)}
                        </span>
                        {q.status === 'blocked' && qQuestion ? (
                          <span
                            style={{
                              color: 'var(--m-dot-wait)',
                              fontWeight: 500,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            · {zh ? '待拍板' : 'Waiting'}: {qQuestion.question}
                          </span>
                        ) : q.scratch_files_count > 0 ? (
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 3,
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <FileText size={11} />
                            <span>{t(lang, 'scratchFiles', q.scratch_files_count)}</span>
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 12,
                        color: 'var(--m-ink-3)',
                        flexShrink: 0,
                      }}
                    >
                      <span className="font-mono tabular-nums">
                        {ctx && relAge ? `${ctx} · ${relAge}` : ctx || relAge}
                      </span>
                      <ChevronRight size={14} style={{ opacity: 0.55 }} />
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Archived Fold */}
        {filteredArchived.length > 0 && (
          <section style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <button
              type="button"
              data-testid="quick-archived-toggle"
              onClick={() => setShowArchived((prev) => !prev)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                fontWeight: 500,
                color: 'var(--m-ink-3)',
                padding: '4px 0',
                width: 'fit-content',
              }}
            >
              {showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{t(lang, 'archivedN', filteredArchived.length)}</span>
            </button>

            {showArchived &&
              filteredArchived.map((q) => (
                <div
                  key={q.id}
                  data-testid={`quick-archived-row-${q.id}`}
                  style={{
                    minHeight: 46,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    borderBottom: '1px solid var(--m-line)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onSelectQuick(q.id, q)}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      textAlign: 'left',
                      fontSize: 14,
                      color: 'var(--m-ink-2)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {q.title}
                  </button>

                  <button
                    type="button"
                    data-testid={`quick-archived-restore-${q.id}`}
                    disabled={busyRowId === q.id}
                    onClick={() => void runQuickRowAction('restore', q)}
                    aria-label={t(lang, 'quickRestore')}
                    style={{
                      height: 26,
                      padding: '0 8px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--m-surface-2)',
                      color: 'var(--m-ink-2)',
                      fontSize: 11.5,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    <RotateCcw size={11} />
                    <span>{t(lang, 'restore')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDeleteTarget(q)}
                    aria-label={t(lang, 'quickDelete')}
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: 'var(--radius-md)',
                      color: 'var(--m-ink-3)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Trash2 size={12.5} />
                  </button>
                </div>
              ))}
          </section>
        )}
      </div>

      {/* Persistent Bottom Floating Composer (shared primitive) */}
      <MobileQuickCreateComposer
        variant="floating-bar"
        showProjectPicker
        active={!previewOnly}
        activeHost={activeHost}
        initialProjectSlug={initialProjectSlug}
        initialMachine={initialMachine}
        focusOnMount={focusNew}
        closePickerRef={closeCreatePickerRef}
        onPickerOpenChange={setCreatePickerOpen}
        onCreated={handleQuickCreated}
        lang={lang}
      />

      {/* Delete Confirmation Dialog */}
      {deleteTarget && (
        <div
          data-testid="quick-delete-confirm-dialog"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 230,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
        >
          <div
            onClick={() => setDeleteTarget(null)}
            style={{ position: 'absolute', inset: 0, backgroundColor: 'var(--m-scrim)' }}
          />
          <div
            style={{
              position: 'relative',
              zIndex: 1,
              width: '100%',
              maxWidth: 340,
              padding: 18,
              borderRadius: 'var(--radius-bubble)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line-strong)',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
            }}
          >
            <div style={{ fontSize: 14.5, fontWeight: 600 }}>{deleteTarget.title}</div>
            <div style={{ fontSize: 13, color: 'var(--m-ink-2)', lineHeight: 1.45 }}>
              {t(lang, 'deleteQuickConfirm')}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                style={{
                  height: 34,
                  padding: '0 13px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--m-surface-2)',
                  fontSize: 13,
                }}
              >
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                data-testid="quick-delete-confirm-btn"
                onClick={() => {
                  const target = deleteTarget;
                  setDeleteTarget(null);
                  void runQuickRowAction('delete', target);
                }}
                style={{
                  height: 34,
                  padding: '0 14px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--m-dot-warn)',
                  color: 'var(--on-emphasis)',
                  fontSize: 13,
                  fontWeight: 600,
                }}
              >
                {t(lang, 'quickDelete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default MobileQuickListView;
