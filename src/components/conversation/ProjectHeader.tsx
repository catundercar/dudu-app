import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bell,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  Loader2,
  PanelLeft,
  PanelRight,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Server,
  SquareKanban,
  Wrench,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, PmAdvisorState, PmRecord, TaskRecord } from '../../bridge/types';
import {
  collectProjectHelpers,
  formatAgentModelEffort,
  headerFoldersView,
  type Lang,
  type LiveStatus,
  machineClockOffsetMs,
  type NormalizedProjectFolder,
  pmContextLevel,
  pmContextTip,
  pmRecoveryState,
  pmSessionModel,
  projectDisplayName,
  resolveMachineAdvisorConfig,
  resolveMachineProfiles,
  t,
  toggleSidePanel,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { AdvisorConfigSection, PmModelSwitch } from '../shared';
import { Divider } from '../ui';
import { WorkspaceFoldersPopover } from './WorkspaceFoldersPopover';
import styles from './ProjectHeader.module.css';

export type HeaderStatusTone = 'idle' | 'working' | 'attention';

export interface HeaderStatusPresentation {
  tone: HeaderStatusTone;
  statusLabel: string;
  hintLabel: string | null;
}

export function resolveHeaderStatus(params: {
  effectiveStatus: LiveStatus;
  recoveryState: ReturnType<typeof pmRecoveryState>;
  pmStatusReady: boolean;
  lang: Lang;
}): HeaderStatusPresentation {
  const { effectiveStatus, recoveryState, pmStatusReady, lang } = params;
  if (effectiveStatus === 'blocked' || recoveryState === 'blocked') {
    const label = lang === 'zh' ? '待拍板' : 'Needs you';
    return { tone: 'attention', statusLabel: label, hintLabel: label };
  }
  if (effectiveStatus === 'working') {
    const label = t(lang, 'working');
    return { tone: 'working', statusLabel: label, hintLabel: label };
  }
  if (recoveryState === 'starting') {
    const label = lang === 'zh' ? '恢复中' : 'Recovering';
    return { tone: 'attention', statusLabel: label, hintLabel: label };
  }
  if (pmStatusReady && (effectiveStatus === 'offline' || recoveryState === 'offline')) {
    const label = t(lang, 'offline');
    return { tone: 'attention', statusLabel: label, hintLabel: label };
  }
  return {
    tone: 'idle',
    statusLabel: t(lang, effectiveStatus === 'done' ? 'done' : 'idle'),
    hintLabel: null,
  };
}

export interface ProjectHeaderProps {
  pm: PmRecord;
  pmTerm?: HcTerminal;
  liveStatus: LiveStatus;
  isTurnWorking: boolean;
  bellBadgeCount: number;
  onBellClick: () => void;
  projectSlug: string;
  projectTasks?: TaskRecord[];
  /** Incremented by `/advisor` slash command to open the PM popover focused on Advisor config. */
  pmStatusReady?: boolean;
  openAdvisorNonce?: number;
  openFoldersNonce?: number;
}

export const ProjectHeader: React.FC<ProjectHeaderProps> = ({
  pm,
  pmTerm,
  liveStatus,
  isTurnWorking,
  bellBadgeCount,
  onBellClick,
  projectSlug,
  projectTasks = [],
  pmStatusReady = true,
  openAdvisorNonce = 0,
  openFoldersNonce = 0,
}) => {
  const {
    bootstrap,
    mergedState,
    terminals,
    lang,
    machines,
    activePage,
    boardScopePm,
    switchProjectSubView,
    setSearchOpen,
    setRenameTargetPm,
    sidePanel,
    dispatchSidePanel,
    openHelperInPanel,
    focusHelpersInPanel,
    sidebarCollapsed,
    sidebarDrawerOpen,
    toggleSidebar,
    refreshAll,
    refreshRemote,
    patchPmRecord,
  } = useApp();

  const [startingPm, setStartingPm] = useState(false);
  const [rotatingPm, setRotatingPm] = useState(false);
  const [metaPopoverOpen, setMetaPopoverOpen] = useState(false);
  const [advisorHighlighted, setAdvisorHighlighted] = useState(false);
  const [advisorFocusNonce, setAdvisorFocusNonce] = useState(0);
  const [foldersPopoverOpen, setFoldersPopoverOpen] = useState(false);
  const [liveFolders, setLiveFolders] = useState<NormalizedProjectFolder[] | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [headerWidth, setHeaderWidth] = useState(0);
  const headerRef = useRef<HTMLElement | null>(null);
  const metaPopoverRef = useRef<HTMLDivElement | null>(null);
  const foldersPopoverRef = useRef<HTMLDivElement | null>(null);
  const advisorSectionRef = useRef<HTMLDivElement | null>(null);
  const lastAdvisorNonceRef = useRef<number>(openAdvisorNonce);

  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setHeaderWidth(w);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isCompact = headerWidth > 0 && headerWidth < 640;

  // Close popovers and clear stale liveFolders when switching projects
  useEffect(() => {
    setFoldersPopoverOpen(false);
    setLiveFolders(null);
    setMetaPopoverOpen(false);
    setAdvisorHighlighted(false);
  }, [pm.name]);

  useEffect(() => {
    if (openFoldersNonce) {
      setMetaPopoverOpen(false);
      setFoldersPopoverOpen(true);
    }
  }, [openFoldersNonce]);

  // Open unified project popover directly to Advisor section when `/advisor` is triggered
  useEffect(() => {
    if (!openAdvisorNonce || openAdvisorNonce === lastAdvisorNonceRef.current) return;
    lastAdvisorNonceRef.current = openAdvisorNonce;
    setFoldersPopoverOpen(false);
    setMetaPopoverOpen(true);
    setAdvisorHighlighted(true);
    setAdvisorFocusNonce((n) => n + 1);
    const raf = window.requestAnimationFrame(() => {
      advisorSectionRef.current?.scrollIntoView?.({ block: 'nearest' });
    });
    const timer = window.setTimeout(() => {
      setAdvisorHighlighted(false);
    }, 1800);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [openAdvisorNonce]);

  // Keep liveFolders cleared when `pm.folders` / `pm.repo` updates externally from state refresh
  useEffect(() => {
    setLiveFolders(null);
  }, [pm.folders, pm.repo]);

  useEffect(() => {
    if (!metaPopoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (metaPopoverRef.current && !metaPopoverRef.current.contains(e.target as Node)) {
        setMetaPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMetaPopoverOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [metaPopoverOpen]);

  const displayTitle = projectDisplayName(pm) || pm.name;
  const foldersView = useMemo(
    () =>
      headerFoldersView(pm, {
        homeDir: bootstrap?.homeDir,
        lang,
        liveFolders,
      }),
    [pm, bootstrap?.homeDir, lang, liveFolders],
  );
  const compactLimit = pm.compact_tokens ?? pm.rotate_tokens ?? null;
  const ctxLevel = pmContextLevel(pm.context_tokens, compactLimit);
  const ctxTip = pmContextTip(pm.context_tokens, lang, compactLimit);

  const engine = pmSessionModel(pm, pmTerm);
  const engineInfo = formatAgentModelEffort(engine, engine.kind);
  const engineShort = (engineInfo.model || engine.kind).toLowerCase();
  const effectiveStatus: LiveStatus = isTurnWorking ? 'working' : liveStatus;
  const recoveryState = pmStatusReady ? pmRecoveryState(pm, pmTerm) : null;
  const headerStatus = useMemo(
    () =>
      resolveHeaderStatus({
        effectiveStatus,
        recoveryState,
        pmStatusReady,
        lang,
      }),
    [effectiveStatus, recoveryState, pmStatusReady, lang],
  );

  const remoteMachine = pm.machine
    ? machines.find((m) => m.name === pm.machine)
    : undefined;

  const machineGlobalAdvisor = useMemo(
    () => resolveMachineAdvisorConfig(mergedState, pm.machine),
    [mergedState, pm.machine],
  );
  const machineProfiles = useMemo(
    () => resolveMachineProfiles(mergedState, pm.machine),
    [mergedState, pm.machine],
  );

  const handleRefreshAdvisorState = useCallback(async () => {
    await Promise.all([
      refreshAll(),
      pm.machine ? refreshRemote() : Promise.resolve(),
    ]);
  }, [refreshAll, refreshRemote, pm.machine]);

  const handlePatchedPmAdvisor = useCallback(
    (nextAdvisor: PmAdvisorState) => {
      patchPmRecord(pm, { advisor: nextAdvisor });
    },
    [patchPmRecord, pm],
  );

  const isConversationSubView = !(activePage === 'board' && boardScopePm === pm.name);
  const isOffline = pmStatusReady && recoveryState === 'offline';

  const showErrorFlash = useCallback((msg: string) => {
    setActionError(msg);
    window.setTimeout(() => {
      setActionError((cur) => (cur === msg ? null : cur));
    }, 4500);
  }, []);

  const handleOpenRename = useCallback(() => {
    setFoldersPopoverOpen(false);
    setMetaPopoverOpen(false);
    setRenameTargetPm(pm);
  }, [pm, setRenameTargetPm]);

  const handleToggleMetaPopover = useCallback(() => {
    setFoldersPopoverOpen(false);
    setMetaPopoverOpen((prev) => !prev);
  }, []);

  const handleOpenFoldersFromMenu = useCallback(() => {
    setMetaPopoverOpen(false);
    setFoldersPopoverOpen(true);
  }, []);

  const handleStartPm = useCallback(async () => {
    if (startingPm || !pm.repo) return;
    setStartingPm(true);
    setActionError(null);
    try {
      const res = await tauriBridge.pmExec(['start', '--repo', pm.repo], pm.machine, pm.repo);
      if (res.code !== 0 && tauriBridge.isTauri()) {
        showErrorFlash(res.stderr.trim() || res.stdout.trim() || 'Start PM failed');
      }
      await refreshAll();
    } catch (err) {
      showErrorFlash(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingPm(false);
    }
  }, [startingPm, pm.repo, pm.machine, refreshAll, showErrorFlash]);

  const handleRotatePm = useCallback(async () => {
    if (rotatingPm || !pm.repo) return;
    setRotatingPm(true);
    setActionError(null);
    try {
      let res = await tauriBridge.pmExec(['rotate', '--repo', pm.repo], pm.machine, pm.repo);
      if (res.code !== 0 && /unrecognized arguments.*--repo/i.test(res.stderr)) {
        res = await tauriBridge.pmExec(['rotate'], pm.machine, pm.repo);
      }
      if (res.code !== 0 && tauriBridge.isTauri()) {
        showErrorFlash(res.stderr.trim() || res.stdout.trim() || 'Rotate PM failed');
      }
      await refreshAll();
    } catch (err) {
      showErrorFlash(err instanceof Error ? err.message : String(err));
    } finally {
      setRotatingPm(false);
    }
  }, [rotatingPm, pm.repo, pm.machine, refreshAll, showErrorFlash]);

  const handleToggleSidePanel = useCallback(() => {
    dispatchSidePanel((prev) => toggleSidePanel(prev));
  }, [dispatchSidePanel]);

  const projectClockOffsetMs = machineClockOffsetMs(mergedState, pm.machine);
  const projectHelpers = useMemo(
    () =>
      collectProjectHelpers(pm, projectTasks, terminals, {
        lang,
        clockOffsetMs: projectClockOffsetMs,
      }),
    [pm, projectTasks, terminals, lang, projectClockOffsetMs],
  );

  const handleHeaderHelpersClick = useCallback(() => {
    if (projectHelpers.active.length === 1) {
      const only = projectHelpers.active[0];
      openHelperInPanel(only.key, {
        title: only.name,
        pinned: true,
        payload: {
          helperKey: only.key,
          name: only.name,
          terminalAddress: only.terminalAddress,
          shortAddress: only.shortAddress,
          taskId: only.taskId,
          taskTitle: only.taskTitle,
          taskNumTag: only.taskNumTag,
          threadAgentKey: only.threadAgentKey,
          status: only.status,
          active: only.active,
          actionLabel: only.actionLabel,
          kind: only.kind,
          modelBadge: only.modelBadge,
          started: only.started,
          ended: only.ended,
          record: only.record,
        },
      });
      return;
    }
    focusHelpersInPanel();
  }, [projectHelpers.active, openHelperInPanel, focusHelpersInPanel]);

  const rotateTip =
    lang === 'zh'
      ? rotatingPm
        ? '正在轮换 PM 会话…'
        : '交接并轮换到全新 PM 会话（释放上下文）'
      : rotatingPm
        ? 'Rotating PM session…'
        : 'Hand over & rotate to a fresh PM session';

  const sessionLabel = [engineShort, pmTerm?.address].filter(Boolean).join(' · ');

  const foldersSummaryText = useMemo(() => {
    if (foldersView.count === 0) return t(lang, 'noFoldersLinked');
    if (foldersView.count === 1) return foldersView.primaryLabel;
    return foldersView.folders.map((f) => f.alias).join(' · ');
  }, [foldersView, lang]);

  const showMultiFoldersTrigger = foldersView.count >= 2;
  const statusDotToneClass =
    headerStatus.tone === 'working'
      ? styles.statusDotWorking
      : headerStatus.tone === 'attention'
        ? styles.statusDotAttention
        : styles.statusDotIdle;

  const titleTooltip = [
    displayTitle,
    headerStatus.statusLabel,
    ctxTip || undefined,
    lang === 'zh' ? '点击打开项目菜单，双击重命名' : 'Click for project menu, double-click to rename',
  ]
    .filter(Boolean)
    .join(' · ');

  const helperBadgeCount =
    projectHelpers.activeCount > 0 ? projectHelpers.activeCount : projectHelpers.all.length;

  return (
    <header
      ref={headerRef}
      data-tauri-drag-region
      data-testid="project-skyline-header"
      className={[
        'titlebar-drag',
        styles.header,
        sidebarCollapsed ? styles.headerCollapsedSidebar : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* Left: Unified status-dot + project title menu, optional non-idle hint, and compact multi-folder counter */}
      <div className={[styles.leftGroup, isCompact ? styles.leftGroupCompact : ''].filter(Boolean).join(' ')}>
        {sidebarCollapsed ? (
          <button
            type="button"
            data-testid="project-expand-sidebar-btn"
            aria-label={lang === 'zh' ? '展开侧边栏' : 'Expand sidebar'}
            aria-expanded={sidebarDrawerOpen}
            className={[
              'no-drag transition-craft dudu-header-icon-btn',
              styles.expandSidebarBtn,
              sidebarDrawerOpen ? styles.expandSidebarBtnOpen : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={toggleSidebar}
            title={lang === 'zh' ? '展开侧边栏 (⌘B)' : 'Expand sidebar (⌘B)'}
          >
            <PanelLeft size={15} />
          </button>
        ) : null}

        {/* Unified Project Title + Semantic Status Dot + Project Menu Popover */}
        <div ref={metaPopoverRef} className={['no-drag', styles.titleMenuAnchor].join(' ')}>
          <button
            type="button"
            data-testid="pm-meta-trigger"
            aria-expanded={metaPopoverOpen}
            aria-haspopup="dialog"
            title={titleTooltip}
            className={[
              'transition-craft',
              styles.titleTrigger,
              isCompact ? styles.titleTriggerCompact : '',
              metaPopoverOpen ? styles.titleTriggerOpen : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={handleToggleMetaPopover}
            onDoubleClick={(e) => {
              e.stopPropagation();
              handleOpenRename();
            }}
          >
            <span
              data-testid="project-status-dot"
              data-status-tone={headerStatus.tone}
              aria-hidden="true"
              className={[styles.statusDot, statusDotToneClass].join(' ')}
            />
            <span data-testid="project-title-text" className={styles.titleText}>
              {displayTitle}
            </span>
            <ChevronDown
              size={13}
              aria-hidden="true"
              className={[styles.titleChevron, metaPopoverOpen ? styles.titleChevronOpen : '']
                .filter(Boolean)
                .join(' ')}
            />
          </button>

          {/* Subtle non-idle status hint beside title; idle remains quiet */}
          {headerStatus.hintLabel ? (
            <button
              type="button"
              data-testid="project-status-hint"
              data-status-tone={headerStatus.tone}
              className={[
                'transition-craft',
                styles.statusHint,
                headerStatus.tone === 'working'
                  ? styles.statusHintWorking
                  : styles.statusHintAttention,
              ].join(' ')}
              onClick={handleToggleMetaPopover}
              title={titleTooltip}
            >
              {headerStatus.hintLabel}
            </button>
          ) : null}

          {metaPopoverOpen ? (
            <div
              data-testid="pm-meta-popover"
              role="dialog"
              aria-label={displayTitle}
              className={styles.menuPopover}
            >
              {/* Project Identity + Rename + Workspace Folders Overview */}
              <div className={styles.menuProjectHeader}>
                <div className={styles.menuProjectIdentity}>
                  <span
                    aria-hidden="true"
                    className={[styles.statusDot, statusDotToneClass].join(' ')}
                  />
                  <span className={styles.menuProjectName} title={displayTitle}>
                    {displayTitle}
                  </span>
                </div>
                <span
                  data-testid="project-menu-status-tag"
                  className={[
                    styles.menuStatusTag,
                    headerStatus.tone === 'working'
                      ? styles.menuStatusTagWorking
                      : headerStatus.tone === 'attention'
                        ? styles.menuStatusTagAttention
                        : styles.menuStatusTagIdle,
                  ].join(' ')}
                >
                  {headerStatus.statusLabel}
                </span>
              </div>

              <div className={styles.menuActionList}>
                <button
                  type="button"
                  data-testid="project-menu-rename-btn"
                  className={['transition-craft', styles.menuActionRow].join(' ')}
                  onClick={handleOpenRename}
                >
                  <Pencil size={13} aria-hidden="true" className={styles.menuActionIcon} />
                  <span className={styles.menuActionLabel}>{t(lang, 'renameProject')}</span>
                </button>

                <button
                  type="button"
                  data-testid="project-menu-folders-btn"
                  className={['transition-craft', styles.menuActionRow].join(' ')}
                  onClick={handleOpenFoldersFromMenu}
                >
                  {foldersView.mode === 'empty' ? (
                    <FolderPlus size={13} aria-hidden="true" className={styles.menuActionIcon} />
                  ) : (
                    <FolderOpen size={13} aria-hidden="true" className={styles.menuActionIcon} />
                  )}
                  <span className={styles.menuActionMain}>
                    <span className={styles.menuActionLabel}>
                      {lang === 'zh' ? '关联文件夹' : 'Workspace folders'}
                    </span>
                    <span className={styles.menuActionSub} title={foldersSummaryText}>
                      {foldersSummaryText}
                    </span>
                  </span>
                  <span className={styles.menuActionMeta}>
                    <span className="tabular-nums" data-testid="project-menu-folders-count">
                      {foldersView.count}
                    </span>
                    <ChevronRight size={12} aria-hidden="true" />
                  </span>
                </button>
              </div>

              <Divider />

              {/* PM Session Status & Controls */}
              <div className={styles.pmSectionHeader}>
                <span className={styles.pmSectionTitle}>
                  {lang === 'zh' ? 'PM 会话状态' : 'PM Session'}
                </span>
                <span className={['font-mono', styles.pmSessionLabel].join(' ')} title={sessionLabel}>
                  {sessionLabel}
                </span>
              </div>

              {ctxTip ? (
                <div
                  className={[
                    styles.ctxTip,
                    ctxLevel === 'near' || ctxLevel === 'over' ? styles.ctxTipWarn : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {ctxTip}
                </div>
              ) : null}

              {pm.machine ? (
                <div className={['font-mono', styles.remoteMachineRow].join(' ')}>
                  <Server size={11} aria-hidden="true" />
                  <span>
                    {pm.machine} ({remoteMachine?.state || 'local'})
                  </span>
                </div>
              ) : null}

              {isOffline || pm.repo ? (
                <div className={styles.pmControlRow}>
                  {isOffline ? (
                    <button
                      type="button"
                      data-testid="pm-start-btn"
                      className={styles.pmPrimaryBtn}
                      onClick={() => {
                        setMetaPopoverOpen(false);
                        void handleStartPm();
                      }}
                      disabled={startingPm || !pm.repo}
                    >
                      {startingPm ? (
                        <Loader2 size={12} className="spin-icon" />
                      ) : (
                        <Play size={11.5} />
                      )}
                      <span>{lang === 'zh' ? '启动 PM' : 'Start PM'}</span>
                    </button>
                  ) : null}

                  {pm.repo ? (
                    <button
                      type="button"
                      data-testid="pm-rotate-btn"
                      className={['transition-craft', styles.pmSecondaryBtn].join(' ')}
                      title={rotateTip}
                      onClick={() => {
                        setMetaPopoverOpen(false);
                        void handleRotatePm();
                      }}
                      disabled={rotatingPm}
                    >
                      <RefreshCw size={11.5} className={rotatingPm ? 'spin-icon' : undefined} />
                      <span>{lang === 'zh' ? '轮换会话' : 'Rotate'}</span>
                    </button>
                  ) : null}
                </div>
              ) : null}

              {pmStatusReady ? (
                <PmModelSwitch
                  pm={pm}
                  pmTerm={pmTerm}
                  profiles={machineProfiles}
                  lang={lang}
                  onRefresh={handleRefreshAdvisorState}
                />
              ) : null}

              <Divider />

              <div ref={advisorSectionRef}>
                <AdvisorConfigSection
                  pm={pm}
                  projectSlug={projectSlug}
                  globalAdvisor={machineGlobalAdvisor}
                  profiles={machineProfiles}
                  lang={lang}
                  variant="desktop"
                  highlighted={advisorHighlighted}
                  focusSelectNonce={advisorFocusNonce}
                  onRefreshState={handleRefreshAdvisorState}
                  onPatchedPmAdvisor={handlePatchedPmAdvisor}
                />
              </div>
            </div>
          ) : null}
        </div>

        {/* Compact Multi-Directory Counter (`📁 N`), shown only when >= 2 folders are linked */}
        {showMultiFoldersTrigger ? (
          <div ref={foldersPopoverRef} className={['no-drag', styles.foldersAnchor].join(' ')}>
            <button
              type="button"
              data-testid="project-folders-trigger"
              aria-expanded={foldersPopoverOpen}
              aria-haspopup="dialog"
              aria-label={foldersView.tooltip}
              title={foldersView.tooltip}
              className={[
                'transition-craft',
                styles.foldersTrigger,
                foldersPopoverOpen ? styles.foldersTriggerOpen : '',
              ]
                .filter(Boolean)
                .join(' ')}
              onClick={() => {
                setMetaPopoverOpen(false);
                setFoldersPopoverOpen((prev) => !prev);
              }}
            >
              <FolderOpen size={13} aria-hidden="true" className={styles.foldersTriggerIcon} />
              <span className="tabular-nums" data-testid="project-folders-count">
                {foldersView.count}
              </span>
            </button>
          </div>
        ) : null}

        {/* Workspace Folders Management Popover (works for 0, 1, or >=2 folders) */}
        {foldersPopoverOpen ? (
          <WorkspaceFoldersPopover
            pm={pm}
            projectSlug={projectSlug}
            projectTasks={projectTasks}
            anchorRef={showMultiFoldersTrigger ? foldersPopoverRef : metaPopoverRef}
            onClose={() => setFoldersPopoverOpen(false)}
            onLiveFoldersChange={setLiveFolders}
          />
        ) : null}

        {actionError ? (
          <span title={actionError} className={styles.actionError}>
            {actionError}
          </span>
        ) : null}
      </div>

      {/* Right: On-demand Helper count (>0 only) + restrained icon controls */}
      <div className={['no-drag', styles.rightGroup].join(' ')}>
        {helperBadgeCount > 0 && (() => {
          const isBlocked = projectHelpers.pillStatus === 'blocked';
          const isWorking = projectHelpers.pillStatus === 'working';
          const ariaText = t(
            lang,
            'helperPillAria',
            projectHelpers.activeCount,
            projectHelpers.all.length,
            projectHelpers.blockedCount,
          );
          const defaultBg = isBlocked
            ? 'var(--status-blocked-bg)'
            : isWorking
              ? 'var(--tonal-chip)'
              : 'transparent';
          const defaultFg = isBlocked
            ? 'var(--blocked)'
            : isWorking
              ? 'var(--foreground)'
              : 'var(--muted)';
          return (
            <button
              type="button"
              data-testid="header-helpers-btn"
              data-status={projectHelpers.pillStatus ?? 'none'}
              data-active-count={String(projectHelpers.activeCount)}
              onClick={handleHeaderHelpersClick}
              title={ariaText}
              aria-label={ariaText}
              className="transition-craft tabular-nums"
              style={{
                height: 26,
                padding: isCompact ? '0 7px' : '0 9px',
                borderRadius: 'var(--radius-pill)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 11.5,
                fontWeight: isBlocked || isWorking ? 550 : 500,
                backgroundColor: defaultBg,
                color: defaultFg,
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = isBlocked
                  ? 'var(--status-blocked-bg)'
                  : 'var(--hover)';
                if (!isBlocked) e.currentTarget.style.color = 'var(--foreground)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = defaultBg;
                e.currentTarget.style.color = defaultFg;
              }}
            >
              {isBlocked || isWorking ? (
                <span
                  data-testid="header-helpers-dot"
                  aria-hidden="true"
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: isBlocked ? 'var(--blocked)' : 'var(--working)',
                    flexShrink: 0,
                  }}
                />
              ) : (
                <Wrench size={12} aria-hidden="true" style={{ flexShrink: 0 }} />
              )}
              <span>
                {isCompact ? String(helperBadgeCount) : t(lang, 'helperPillLabel', helperBadgeCount)}
              </span>
            </button>
          );
        })()}

        {/* Global / Project Search (`Cmd+K`) */}
        <HeaderIconButton
          onClick={() => setSearchOpen(true)}
          title={t(lang, 'searchProjectTip', '⌘K')}
          ariaLabel={t(lang, 'searchProject')}
        >
          <Search size={15} />
        </HeaderIconButton>

        {/* Waiting Bell (`🔔`) with count badge */}
        <div className={styles.bellWrap}>
          <HeaderIconButton
            onClick={onBellClick}
            title={
              bellBadgeCount > 0
                ? t(lang, 'waitingCount', bellBadgeCount)
                : t(lang, 'nothingWaiting')
            }
            ariaLabel={t(lang, 'waiting')}
            active={bellBadgeCount > 0}
          >
            <Bell size={15} />
          </HeaderIconButton>
          {bellBadgeCount > 0 ? (
            <span
              data-testid="bell-badge"
              className={['tabular-nums', styles.bellBadge].join(' ')}
              onClick={onBellClick}
            >
              {bellBadgeCount > 99 ? '99+' : bellBadgeCount}
            </span>
          ) : null}
        </div>

        {/* Switch to Scoped Project Board (Kanban) */}
        <HeaderIconButton
          onClick={() => switchProjectSubView(isConversationSubView ? 'board' : 'conversation')}
          title={t(lang, isConversationSubView ? 'boardView' : 'chatView')}
          ariaLabel={t(lang, isConversationSubView ? 'boardView' : 'chatView')}
          dataTestId="header-board-btn"
          highlighted={!isConversationSubView}
        >
          <SquareKanban size={15} />
        </HeaderIconButton>

        {/* Reopen Right Split Panel (`◫`) — shown here when SplitWorkbench is collapsed */}
        {!sidePanel.panelOpen ? (
          <HeaderIconButton
            dataTestId="project-workbench-toggle-btn"
            onClick={handleToggleSidePanel}
            title={`${t(lang, 'showSidePanel')} (⌘\\)`}
            ariaLabel={t(lang, 'showSidePanel')}
          >
            <PanelRight size={15} />
          </HeaderIconButton>
        ) : null}
      </div>
    </header>
  );
};

function HeaderIconButton({
  children,
  onClick,
  title,
  ariaLabel,
  dataTestId,
  disabled = false,
  highlighted = false,
  active = false,
  accentTint = false,
}: {
  children: React.ReactNode;
  onClick: () => void;
  title?: string;
  ariaLabel?: string;
  dataTestId?: string;
  disabled?: boolean;
  highlighted?: boolean;
  active?: boolean;
  accentTint?: boolean;
}) {
  return (
    <button
      type="button"
      data-testid={dataTestId}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel || title}
      aria-pressed={highlighted || undefined}
      className="transition-craft dudu-header-icon-btn"
      style={{
        width: 30,
        height: 30,
        borderRadius: 'var(--radius-md)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: highlighted
          ? 'var(--raised)'
          : accentTint
            ? 'color-mix(in srgb, var(--blocked) 13%, transparent)'
            : 'transparent',
        color: highlighted
          ? 'var(--foreground)'
          : accentTint
            ? 'var(--blocked)'
            : active
              ? 'var(--foreground)'
              : 'var(--muted)',
        opacity: disabled ? 0.55 : 1,
      }}
      onMouseEnter={(e) => {
        if (disabled || highlighted) return;
        e.currentTarget.style.backgroundColor = 'var(--hover)';
        if (!accentTint) e.currentTarget.style.color = 'var(--foreground)';
      }}
      onMouseLeave={(e) => {
        if (disabled || highlighted) return;
        e.currentTarget.style.backgroundColor = accentTint
          ? 'color-mix(in srgb, var(--blocked) 13%, transparent)'
          : 'transparent';
        if (!accentTint) {
          e.currentTarget.style.color = active ? 'var(--foreground)' : 'var(--muted)';
        }
      }}
    >
      {children}
    </button>
  );
}

export default ProjectHeader;
