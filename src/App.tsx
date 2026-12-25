import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { PanelRight } from 'lucide-react';
import {
  closeSidePanel,
  openWorkbenchToolTab,
  resolvePanelMode,
  resolveSplitLayout,
  shouldCloseRightWorkbenchOnLeftOpen,
  toggleSidePanel,
} from './domain';
import { cleanTextPaste } from './domain/textPaste';
import { isIosOrMobilePlatform, isTauri } from './bridge/tauri';
import { BoardView } from './components/board';
import { ProjectConversationView } from './components/conversation';
import { MobileShell, MobileTokensSheet, type MobileScreen } from './components/mobile';
import { useMobileKeyboard } from './components/mobile/useMobileKeyboard';
import {
  applyAndroidInsetsToRoot,
  resolveWorkspaceBackAction,
  syncInitialAndroidInsets,
  type AndroidInsetsPayload,
} from './components/mobile/mobileBack';
import {
  ArchiveProjectModal,
  EnvSetupModal,
  GatewaySettingsModal,
  ImageLightboxModal,
  MachinesModal,
  NewProjectModal,
  RenameProjectModal,
} from './components/modals';
import { Onboarding } from './components/onboarding';
import { ContextMenuProvider } from './components/ui';
import { Sidebar } from './components/sidebar';
import { useIpadSidebarGestures } from './components/sidebar/useIpadSidebarGestures';
import { QuickWorkspaceView } from './components/quick';
import { SplitWorkbench, WorkbenchToast } from './components/split';
import { AppProvider, useApp } from './state/AppContext';

function reportClientStartupLog(level: 'info' | 'warn' | 'error', message: string): void {
  if (typeof window === 'undefined' || !isTauri() || isIosOrMobilePlatform()) return;
  try {
    const internals = (window as unknown as {
      __TAURI_INTERNALS__?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    if (internals && typeof internals.invoke === 'function') {
      void Promise.resolve(internals.invoke('client_startup_log', { level, message })).catch(() => {});
    }
  } catch {
    // Best-effort diagnostics must never interfere with UI rendering.
  }
}

export class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    const stack = info.componentStack ? info.componentStack.trim().slice(0, 240) : '';
    reportClientStartupLog(
      'error',
      `error_boundary: ${error.message || String(error)}${stack ? ` | ${stack}` : ''}`,
    );
  }

  render() {
    if (this.state.error) {
      return (
        <div
          data-testid="app-error-boundary"
          style={{
            width: '100vw',
            height: '100dvh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--canvas, #0a0a0c)',
            color: 'var(--foreground, #f3f3f6)',
            fontFamily: 'var(--font-sans, system-ui, -apple-system, sans-serif)',
            padding: 32,
          }}
        >
          <div
            style={{
              maxWidth: 520,
              width: '100%',
              padding: 24,
              borderRadius: 14,
              background: 'var(--surface, #17171c)',
              border: '1px solid var(--border, #25252c)',
            }}
          >
            <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>
              Something went wrong in the view
            </div>
            <pre
              className="selectable-text"
              style={{
                fontSize: 12,
                fontFamily: 'var(--font-mono, ui-monospace, monospace)',
                color: 'var(--muted, #9898a2)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                marginBottom: 16,
              }}
            >
              {this.state.error.message}
            </pre>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => this.setState({ error: null })}
                style={{
                  padding: '6px 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--solid, #f3f3f6)',
                  color: 'var(--solid-fg, #0a0a0c)',
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                Reload View
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  padding: '6px 14px',
                  borderRadius: 8,
                  border: '1px solid var(--border, #25252c)',
                  background: 'transparent',
                  color: 'var(--foreground, #f3f3f6)',
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                Full Reload
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function WorkspaceShell() {
  const {
    lang,
    theme,
    mergedState,
    adaptiveLayout,
    activePage,
    boardScopePm,
    activePm,
    activeQuickId,
    sidebarCollapsed,
    setSidebarCollapsed,
    sidebarWidth,
    sidebarDrawerOpen,
    setSidebarDrawerOpen,
    dismissSidebarDrawer,
    rightWorkbenchOpen,
    activeWorkbenchScope,
    sidePanel,
    panelSizes,
    dispatchSidePanel,
    selectProject,
    selectQuickSession,
    switchProjectSubView,
    toggleGlobalBoard,
    openThreadInPanel,
    lightboxImage,
    setLightboxImage,
    tokenUsageOpen,
    tokenUsageScope,
    setTokenUsageOpen,
    gatewaySettingsOpen,
    setGatewaySettingsOpen,
    settingsInitialTab,
    machinesModalOpen,
    setMachinesModalOpen,
    envSetupModalOpen,
    setEnvSetupModalOpen,
    archiveTargetPm,
    setArchiveTargetPm,
    renameTargetPm,
    setRenameTargetPm,
    newProjectOpen,
    setNewProjectOpen,
    searchOpen,
    setSearchOpen,
  } = useApp();
  const showProjectConversation = activePage === 'project' && Boolean(activePm);
  const showQuickSession = activePage === 'quick' && Boolean(activeQuickId);
  const canOpenRightWorkbench = Boolean(activeWorkbenchScope);
  const isTouchAdaptive = adaptiveLayout.isTouchAdaptive;
  const keyboard = useMobileKeyboard(isTouchAdaptive);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const drawerLayerRef = useRef<HTMLDivElement | null>(null);
  const drawerScrimRef = useRef<HTMLDivElement | null>(null);
  const drawerPanelRef = useRef<HTMLDivElement | null>(null);
  const rightRevealLayerRef = useRef<HTMLDivElement | null>(null);
  const rightRevealScrimRef = useRef<HTMLDivElement | null>(null);
  const rightRevealPanelRef = useRef<HTMLDivElement | null>(null);

  const openLeftDrawer = useCallback(() => setSidebarDrawerOpen(true), [setSidebarDrawerOpen]);
  const closeLeftInline = useCallback(() => setSidebarCollapsed(true), [setSidebarCollapsed]);

  const openRightWorkbench = useCallback(() => {
    if (!canOpenRightWorkbench) return;
    dispatchSidePanel((prev) => {
      if (prev.panelOpen) return prev;
      if (showQuickSession && prev.tabs.length === 0) {
        return openWorkbenchToolTab(prev, 'files');
      }
      return toggleSidePanel(prev);
    });
  }, [canOpenRightWorkbench, showQuickSession, dispatchSidePanel]);

  const closeRightWorkbench = useCallback(() => {
    if (!canOpenRightWorkbench) return;
    dispatchSidePanel(closeSidePanel);
  }, [canOpenRightWorkbench, dispatchSidePanel]);

  // Left and right side columns are mutually exclusive in `tablet-compact`: pulling the left
  // sidebar in closes the right workbench (mirror of the right side auto-collapsing the left).
  const openLeftInline = useCallback(() => {
    if (
      shouldCloseRightWorkbenchOnLeftOpen({
        mode: adaptiveLayout.mode,
        rightWorkbenchOpen,
      })
    ) {
      closeRightWorkbench();
    }
    setSidebarCollapsed(false);
  }, [adaptiveLayout.mode, closeRightWorkbench, rightWorkbenchOpen, setSidebarCollapsed]);

  const targetRightPanelWidth = useMemo(() => {
    if (!canOpenRightWorkbench) return 360;
    const projectedViewWidth = adaptiveLayout.autoCollapseSidebarOnRightOpen
      ? adaptiveLayout.viewportWidth
      : Math.max(
          480,
          adaptiveLayout.viewportWidth -
            (sidebarCollapsed ? adaptiveLayout.collapsedSidebarWidth : sidebarWidth),
        );
    return resolveSplitLayout(projectedViewWidth, true, resolvePanelMode(sidePanel), panelSizes, {
      minMainWidthPx: adaptiveLayout.minMainWidthPx,
    }).cardWidth;
  }, [
    adaptiveLayout.autoCollapseSidebarOnRightOpen,
    adaptiveLayout.collapsedSidebarWidth,
    adaptiveLayout.minMainWidthPx,
    adaptiveLayout.viewportWidth,
    canOpenRightWorkbench,
    panelSizes,
    sidePanel,
    sidebarCollapsed,
    sidebarWidth,
  ]);

  const rightRevealTitle = useMemo(() => {
    const resumeKey = sidePanel.activeTabKey || sidePanel.lastActiveTabKey;
    const tab = resumeKey ? sidePanel.tabs.find((item) => item.key === resumeKey) : null;
    if (tab?.title) return tab.title;
    return lang === 'zh' ? '工作台' : 'Workbench';
  }, [lang, sidePanel.activeTabKey, sidePanel.lastActiveTabKey, sidePanel.tabs]);

  const { shouldIgnoreScrimClick } = useIpadSidebarGestures({
    enabled: isTouchAdaptive,
    shellRef,
    drawerLayerRef,
    drawerScrimRef,
    drawerPanelRef,
    rightRevealLayerRef,
    rightRevealScrimRef,
    rightRevealPanelRef,
    state: {
      mode: adaptiveLayout.mode,
      sidebarCollapsed,
      sidebarDrawerOpen,
      sidebarWidth,
      drawerSidebarWidth: adaptiveLayout.drawerSidebarWidth,
      rightWorkbenchOpen,
      canOpenRightWorkbench,
      targetRightPanelWidth,
      autoCollapseSidebarOnRightOpen: adaptiveLayout.autoCollapseSidebarOnRightOpen,
      openLeftDrawer,
      closeLeftDrawer: dismissSidebarDrawer,
      openLeftInline,
      closeLeftInline,
      openRightWorkbench,
      closeRightWorkbench,
    },
  });

  // Keep Android edge-to-edge safe-area insets synced when running in tablet workspace mode
  useEffect(() => {
    if (!isTouchAdaptive || typeof window === 'undefined') return;
    syncInitialAndroidInsets();
    const onAndroidInsets = (ev: Event) => {
      const detail = (ev as CustomEvent<AndroidInsetsPayload>).detail;
      applyAndroidInsetsToRoot(detail);
    };
    window.addEventListener('dudu:android-insets', onAndroidInsets);
    return () => window.removeEventListener('dudu:android-insets', onAndroidInsets);
  }, [isTouchAdaptive]);

  // Android system back button & gesture back handler when tablet runs in landscape WorkspaceShell
  const sidebarBackRef = useRef<(() => void) | null>(null);
  const workspaceBackStateRef = useRef({
    hasLightbox: false,
    tokenUsageOpen: false,
    gatewaySettingsOpen: false,
    machinesModalOpen: false,
    envSetupModalOpen: false,
    hasArchiveTarget: false,
    hasRenameTarget: false,
    newProjectOpen: false,
    searchOpen: false,
    sidebarDrawerOpen: false,
    rightWorkbenchOpen: false,
    canOpenRightWorkbench: false,
    activePage,
    hasActiveQuick: false,
    hasBoardScopePm: false,
    hasActivePm: false,
    activePmName: '',
  });
  workspaceBackStateRef.current = {
    hasLightbox: Boolean(lightboxImage),
    tokenUsageOpen,
    gatewaySettingsOpen,
    machinesModalOpen,
    envSetupModalOpen,
    hasArchiveTarget: Boolean(archiveTargetPm),
    hasRenameTarget: Boolean(renameTargetPm),
    newProjectOpen,
    searchOpen,
    sidebarDrawerOpen,
    rightWorkbenchOpen,
    canOpenRightWorkbench,
    activePage,
    hasActiveQuick: Boolean(activeQuickId),
    hasBoardScopePm: Boolean(boardScopePm),
    hasActivePm: Boolean(activePm),
    activePmName: activePm?.name ?? '',
  };

  const handleWorkspaceAndroidBack = useCallback((): boolean => {
    if (sidebarBackRef.current) {
      sidebarBackRef.current();
      return true;
    }
    const state = workspaceBackStateRef.current;
    const action = resolveWorkspaceBackAction(state);
    switch (action.kind) {
      case 'close-lightbox':
        setLightboxImage(null);
        return true;
      case 'close-tokens-sheet':
        setTokenUsageOpen(false);
        return true;
      case 'close-gateway-settings':
        setGatewaySettingsOpen(false);
        return true;
      case 'close-machines-modal':
        setMachinesModalOpen(false);
        return true;
      case 'close-env-setup-modal':
        setEnvSetupModalOpen(false);
        return true;
      case 'close-archive-project':
        setArchiveTargetPm(null);
        return true;
      case 'close-rename-project':
        setRenameTargetPm(null);
        return true;
      case 'close-new-project':
        setNewProjectOpen(false);
        return true;
      case 'close-search':
        setSearchOpen(false);
        return true;
      case 'close-sidebar-drawer':
        dismissSidebarDrawer();
        return true;
      case 'close-right-workbench':
        closeRightWorkbench();
        return true;
      case 'quick-overview':
        selectQuickSession(null);
        return true;
      case 'back-to-project':
        if (state.activePmName) {
          selectProject(state.activePmName);
          return true;
        }
        return false;
      case 'back-to-project-conversation':
        switchProjectSubView('conversation');
        return true;
      case 'close-global-board':
        toggleGlobalBoard();
        return true;
      case 'exit-app':
      default:
        return false;
    }
  }, [
    closeRightWorkbench,
    dismissSidebarDrawer,
    selectProject,
    selectQuickSession,
    setArchiveTargetPm,
    setEnvSetupModalOpen,
    setGatewaySettingsOpen,
    setLightboxImage,
    setMachinesModalOpen,
    setNewProjectOpen,
    setRenameTargetPm,
    setSearchOpen,
    setTokenUsageOpen,
    switchProjectSubView,
    toggleGlobalBoard,
  ]);

  useEffect(() => {
    if (!isTouchAdaptive || typeof window === 'undefined') return;
    const win = window as unknown as {
      __DUDU_HANDLE_BACK__?: () => boolean;
    };
    win.__DUDU_HANDLE_BACK__ = handleWorkspaceAndroidBack;
    const onBackEvent = () => {
      handleWorkspaceAndroidBack();
    };
    window.addEventListener('dudu:android-back', onBackEvent);
    return () => {
      if (win.__DUDU_HANDLE_BACK__ === handleWorkspaceAndroidBack) {
        delete win.__DUDU_HANDLE_BACK__;
      }
      window.removeEventListener('dudu:android-back', onBackEvent);
    };
  }, [isTouchAdaptive, handleWorkspaceAndroidBack]);

  // Dismiss slide-over left sidebar drawer on Escape
  useEffect(() => {
    if (!sidebarDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismissSidebarDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sidebarDrawerOpen, dismissSidebarDrawer]);

  const shellStyle: React.CSSProperties = isTouchAdaptive
    ? {
        position: 'fixed',
        top: keyboard.viewportTop,
        bottom: keyboard.bottomOffset,
        left: 0,
        right: 0,
        display: 'flex',
        overflow: 'hidden',
        background: 'var(--canvas)',
        color: 'var(--foreground)',
        paddingTop: 'var(--mobile-safe-top, env(safe-area-inset-top, 0px))',
        paddingBottom: keyboard.isOpen
          ? '0px'
          : 'var(--mobile-safe-bottom, env(safe-area-inset-bottom, 0px))',
        paddingLeft: 'env(safe-area-inset-left, 0px)',
        paddingRight: 'env(safe-area-inset-right, 0px)',
      }
    : {
        display: 'flex',
        width: '100vw',
        height: '100vh',
        overflow: 'hidden',
        background: 'var(--canvas)',
        color: 'var(--foreground)',
      };

  const renderDrawerOverlay = isTouchAdaptive;

  return (
    <div
      ref={shellRef}
      data-testid="workspace-shell"
      data-layout-mode={adaptiveLayout.mode}
      data-touch-adaptive={isTouchAdaptive ? 'true' : 'false'}
      data-keyboard-open={keyboard.isOpen ? 'true' : 'false'}
      className={isTouchAdaptive ? 'dudu-touch-adaptive' : undefined}
      style={shellStyle}
    >
      <Sidebar backHandlerRef={sidebarBackRef} />
      <main
        style={{
          flex: 1,
          minWidth: 0,
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          background: 'var(--canvas)',
        }}
      >
        {activePage === 'quick' ? (
          <QuickWorkspaceView
            rightSlot={(viewWidth) =>
              activeWorkbenchScope?.kind === 'quick' ? <SplitWorkbench viewWidth={viewWidth} /> : null
            }
          />
        ) : showProjectConversation ? (
          <ProjectConversationView
            rightSlot={(viewWidth) => <SplitWorkbench viewWidth={viewWidth} />}
          />
        ) : (
          <BoardView />
        )}
      </main>

      {renderDrawerOverlay && (
        <div
          ref={drawerLayerRef}
          data-testid="adaptive-sidebar-drawer"
          data-open={sidebarDrawerOpen ? 'true' : 'false'}
          aria-hidden={!sidebarDrawerOpen || undefined}
          className="dudu-adaptive-drawer-layer"
          style={{
            position: 'fixed',
            top: isTouchAdaptive ? keyboard.viewportTop : 0,
            bottom: isTouchAdaptive ? keyboard.bottomOffset : 0,
            left: 0,
            right: 0,
            zIndex: 48,
            overflow: 'hidden',
          }}
        >
          <div
            ref={drawerScrimRef}
            data-testid="adaptive-sidebar-drawer-scrim"
            onClick={() => {
              if (!shouldIgnoreScrimClick()) {
                dismissSidebarDrawer();
              }
            }}
            className="dudu-adaptive-drawer-scrim"
            style={{
              position: 'absolute',
              inset: 0,
              backgroundColor: 'var(--scrim-soft)',
            }}
          />
          <div
            ref={drawerPanelRef}
            data-testid="adaptive-sidebar-drawer-panel"
            className="dudu-adaptive-drawer-panel"
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: 0,
              width: adaptiveLayout.drawerSidebarWidth,
              paddingTop: 'var(--mobile-safe-top, env(safe-area-inset-top, 0px))',
              paddingBottom: keyboard.isOpen
                ? '0px'
                : 'var(--mobile-safe-bottom, env(safe-area-inset-bottom, 0px))',
              paddingLeft: 'env(safe-area-inset-left, 0px)',
              backgroundColor: 'var(--chrome)',
              display: 'flex',
            }}
          >
            <Sidebar variant="drawer" backHandlerRef={sidebarBackRef} />
          </div>
        </div>
      )}

      {isTouchAdaptive && (
        <div
          ref={rightRevealLayerRef}
          data-testid="adaptive-right-workbench-reveal"
          data-open="false"
          aria-hidden="true"
          className="dudu-adaptive-drawer-layer"
          style={{
            position: 'fixed',
            top: keyboard.viewportTop,
            bottom: keyboard.bottomOffset,
            left: 0,
            right: 0,
            zIndex: 47,
            overflow: 'hidden',
          }}
        >
          <div
            ref={rightRevealScrimRef}
            data-testid="adaptive-right-workbench-reveal-scrim"
            className="dudu-adaptive-drawer-scrim"
            style={{
              position: 'absolute',
              inset: 0,
              backgroundColor: 'var(--scrim-soft)',
            }}
          />
          <div
            ref={rightRevealPanelRef}
            data-testid="adaptive-right-workbench-reveal-panel"
            className="dudu-adaptive-right-reveal-panel"
            style={{
              position: 'absolute',
              top: 0,
              bottom: 0,
              right: 0,
              width: targetRightPanelWidth,
              paddingTop: 'var(--mobile-safe-top, env(safe-area-inset-top, 0px))',
              paddingBottom: keyboard.isOpen
                ? '0px'
                : 'var(--mobile-safe-bottom, env(safe-area-inset-bottom, 0px))',
              paddingRight: 'env(safe-area-inset-right, 0px)',
              backgroundColor: 'var(--background)',
              borderLeft: '1px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div
              style={{
                height: 44,
                flexShrink: 0,
                padding: '0 14px',
                backgroundColor: 'var(--chrome)',
                borderBottom: '1px solid var(--border-subtle)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                color: 'var(--foreground)',
                fontSize: 13,
                fontWeight: 550,
              }}
            >
              <PanelRight size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  minWidth: 0,
                }}
              >
                {rightRevealTitle}
              </span>
            </div>
          </div>
        </div>
      )}

      <NewProjectModal />
      <RenameProjectModal />
      <ArchiveProjectModal />
      <ImageLightboxModal />
      <GatewaySettingsModal
        open={gatewaySettingsOpen}
        onClose={() => setGatewaySettingsOpen(false)}
        initialTab={settingsInitialTab}
      />
      <MachinesModal />
      <EnvSetupModal />
      <Onboarding />
      <MobileTokensSheet
        open={tokenUsageOpen}
        initialScope={tokenUsageScope}
        activePm={activePm}
        pms={mergedState.pms}
        lang={lang}
        theme={theme}
        presentation="modal"
        onClose={() => setTokenUsageOpen(false)}
        onOpenThread={(pmKey, taskId) => {
          setTokenUsageOpen(false);
          if (pmKey) selectProject(pmKey);
          if (taskId) openThreadInPanel(taskId);
        }}
      />
      <WorkbenchToast />
    </div>
  );
}

function AdaptiveShell() {
  const { adaptiveLayout, activePage, activePm, activeQuickId } = useApp();
  const hasBeenWorkspaceRef = useRef(false);

  if (adaptiveLayout.shell === 'workspace') {
    hasBeenWorkspaceRef.current = true;
    return (
      <ContextMenuProvider>
        <WorkspaceShell />
      </ContextMenuProvider>
    );
  }

  let initialScreen: MobileScreen | undefined;
  if (hasBeenWorkspaceRef.current) {
    if (activePage === 'quick') {
      initialScreen = activeQuickId ? 'quick-conversation' : 'quick-list';
    } else if (activePage === 'project' && activePm) {
      initialScreen = 'conversation';
    } else {
      initialScreen = 'home';
    }
  }

  return (
    <MobileShell
      initialScreen={initialScreen}
      initialQuickId={hasBeenWorkspaceRef.current ? activeQuickId : null}
    />
  );
}

export function App() {
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__DUDU_MOUNTED__ = true;
    reportClientStartupLog('info', 'mounted');
    document.addEventListener('paste', cleanTextPaste);
    return () => document.removeEventListener('paste', cleanTextPaste);
  }, []);
  return (
    <AppErrorBoundary>
      <AppProvider>
        <AdaptiveShell />
      </AppProvider>
    </AppErrorBoundary>
  );
}

export default App;
