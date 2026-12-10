import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Brain,
  ChevronDown,
  Columns2,
  Copy,
  FileCode2,
  FileText,
  Folder,
  GitBranch,
  GitCompare,
  Globe,
  MessageCircle,
  Minimize2,
  PanelRight,
  Pin,
  Plus,
  Rows2,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import {
  activateSideTab,
  activateTabInPane,
  backToIndex,
  closeAllSideTabs,
  closeOtherSideTabs,
  closeRightSideTabs,
  closeSidePanel,
  closeSideTab,
  createRafCoalescer,
  detectWorkbenchDropZone,
  dropSideTab,
  escapeSidePanel,
  findWorkbenchLeaf,
  findWorkbenchLeafByTabKey,
  focusWorkbenchPane,
  getSidePanelPaneLayout,
  getWorkbenchLeaves,
  type IndexTab,
  isWorkbenchSplit,
  mergeWorkbenchPanes,
  pinSideTab,
  reorderSideTab,
  resetWorkbenchSplitRatio,
  resizeWorkbenchSplit,
  resolvePanelMode,
  resolveSplitLayout,
  setIndexTab,
  type SideTab,
  type SideTabKind,
  SPLIT_CARD_MARGIN_R,
  SPLIT_GRIP_OVERHANG,
  IPAD_SPLIT_GRIP_TOUCH_HIT_PX,
  splitWorkbenchTab,
  t,
  WORKBENCH_DEFAULT_PANE_ID,
  WORKBENCH_MAX_PANES,
  type WorkbenchDropZone,
  type WorkbenchSplitDirection,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import tauriBridge from '../../bridge/tauri';
import { documentDiskPath, splitTabRootAndPath } from './docPaths';
import { useContextMenu } from '../ui';
import { registerOverlayBlocker, useOverlayBlocker } from '../ui/OverlayRegistry';
import { copyMenuText } from '../../domain/clipboard';
import { BrowserTabView } from './BrowserTabView';
import { clearDocEditorDraft, DocTabView } from './DocTabView';
import { FilesTabView } from './FilesTabView';
import { HelperDetailTab } from './HelperDetailTab';
import { LibraryIndexView } from './LibraryIndexView';
import { MemoryIndexView } from './MemoryIndexView';
import { SideChatTabView } from './SideChatTabView';
import { SAVE_AND_CLOSE_TAB_EVENT } from './splitUtils';
import { TerminalTabView } from './TerminalTabView';
import { ThreadDetailTab } from './ThreadDetailTab';
import { ThreadsIndexView } from './ThreadsIndexView';
import { WorkbenchLauncherView } from './WorkbenchLauncherView';
import {
  resolveWorkbenchDropLabel,
  WorkbenchDragGhost,
  WorkbenchDropOverlay,
  type WorkbenchDropTarget,
  type WorkbenchOverlayRect,
  WorkbenchPaneTree,
  WorkbenchTabReorderIndicator,
} from './WorkbenchPaneTree';

export interface SplitWorkbenchProps {
  viewWidth?: number;
}

function renderTabIcon(kind: SideTabKind) {
  switch (kind) {
    case 'thread':
      return <GitBranch size={12} style={{ flexShrink: 0 }} />;
    case 'helper':
      return <Wrench size={12} style={{ flexShrink: 0 }} />;
    case 'diff':
      return <GitCompare size={12} style={{ flexShrink: 0 }} />;
    case 'memory':
    case 'memory-index':
      return <Brain size={12} style={{ flexShrink: 0 }} />;
    case 'library-index':
      return <BookOpen size={12} style={{ flexShrink: 0 }} />;
    case 'repo-file':
      return <FileCode2 size={12} style={{ flexShrink: 0 }} />;
    case 'launcher':
      return <Plus size={12} style={{ flexShrink: 0 }} />;
    case 'files':
      return <Folder size={12} style={{ flexShrink: 0 }} />;
    case 'browser':
      return <Globe size={12} style={{ flexShrink: 0 }} />;
    case 'side-chat':
      return <MessageCircle size={12} style={{ flexShrink: 0 }} />;
    case 'terminal':
      return <Terminal size={12} style={{ flexShrink: 0 }} />;
    case 'doc':
    default:
      return <FileText size={12} style={{ flexShrink: 0 }} />;
  }
}

function formatCompactTabLabel(tab: SideTab): string {
  if (tab.kind === 'thread' || tab.kind === 'diff') {
    const match = tab.title.match(/#\d+/);
    if (match) {
      return tab.kind === 'diff' ? `± ${match[0]}` : match[0];
    }
  }
  const slashIdx = tab.title.lastIndexOf('/');
  return slashIdx >= 0 && slashIdx < tab.title.length - 1
    ? tab.title.slice(slashIdx + 1)
    : tab.title;
}

function computeDropPreviewRect(
  baseLeft: number,
  baseTop: number,
  baseW: number,
  baseH: number,
  zone: WorkbenchDropZone,
): WorkbenchOverlayRect {
  const inset = 6;
  const gap = 3;
  const innerW = Math.max(0, baseW - inset * 2);
  const innerH = Math.max(0, baseH - inset * 2);
  const midX = Math.round(baseW / 2);
  const midY = Math.round(baseH / 2);
  switch (zone) {
    case 'left':
      return {
        left: baseLeft + inset,
        top: baseTop + inset,
        width: Math.max(0, midX - inset - gap),
        height: innerH,
      };
    case 'right':
      return {
        left: baseLeft + midX + gap,
        top: baseTop + inset,
        width: Math.max(0, baseW - midX - inset - gap),
        height: innerH,
      };
    case 'top':
      return {
        left: baseLeft + inset,
        top: baseTop + inset,
        width: innerW,
        height: Math.max(0, midY - inset - gap),
      };
    case 'bottom':
      return {
        left: baseLeft + inset,
        top: baseTop + midY + gap,
        width: innerW,
        height: Math.max(0, baseH - midY - inset - gap),
      };
    case 'center':
    default:
      return {
        left: baseLeft + inset,
        top: baseTop + inset,
        width: innerW,
        height: innerH,
      };
  }
}

export function SplitWorkbench({ viewWidth = 1280 }: SplitWorkbenchProps) {
  const {
    hostId,
    lang,
    activePm,
    activeWorkbenchScope,
    bootstrap,
    mergedState,
    sidePanel,
    panelSizes,
    adaptiveLayout,
    showLibraryMemoryTabs,
    dispatchSidePanel,
    openLauncherInPanel,
    updatePanelWidth,
    resetPanelWidth,
  } = useApp();

  const isQuickScope = activeWorkbenchScope?.kind === 'quick';
  const scopeOwnerId = isQuickScope
    ? `quick:${activeWorkbenchScope.quickId}`
    : activePm?.name;

  // Avoid mounting a hidden project/quick scope's index or detail queries. Keep a panel
  // already opened for this scope mounted so closing it preserves editor drafts.
  const project = scopeOwnerId;
  const projectScopeKey = project ? `${hostId || 'local'}::${project}` : undefined;
  const [openedProject, setOpenedProject] = useState<string>();
  useEffect(() => {
    setOpenedProject(previous => (sidePanel.panelOpen || previous === projectScopeKey) ? projectScopeKey : undefined);
  }, [projectScopeKey, sidePanel.panelOpen]);

  // Clear cached in-memory DocTabView drafts & native browser child WebViews once their tab is closed
  const prevTabsByProjectRef = useRef<{
    scopeKey: string;
    pmKey: string;
    hostId: string;
    tabs: Map<string, SideTab>;
  } | null>(null);
  useEffect(() => {
    const pmKey = project ?? '';
    const scopeKey = `${hostId || 'local'}::${pmKey}`;
    const currentTabs = new Map(sidePanel.tabs.map((tb) => [tb.key, tb]));
    const prev = prevTabsByProjectRef.current;
    if (prev && prev.scopeKey === scopeKey) {
      for (const [oldKey, oldTab] of prev.tabs.entries()) {
        if (!currentTabs.has(oldKey)) {
          clearDocEditorDraft(prev.pmKey, oldKey, prev.hostId);
          const sid =
            oldTab.kind === 'browser' && typeof oldTab.payload?.sessionId === 'string'
              ? oldTab.payload.sessionId.trim()
              : '';
          if (sid) {
            void tauriBridge.workbenchNativeClose(sid);
          }
        }
      }
    }
    prevTabsByProjectRef.current = { scopeKey, pmKey, hostId: hostId || 'local', tabs: currentTabs };
  }, [hostId, project, sidePanel.tabs]);
  const [deleteTabKey, setDeleteTabKey] = useState('');
  useEffect(() => {
    if (deleteTabKey) setDeleteTabKey('');
  }, [deleteTabKey]);
  const [dragging, setDragging] = useState(false);
  const [dividerDragging, setDividerDragging] = useState(false);
  const [gripHovered, setGripHovered] = useState(false);
  const [hoveredTabKey, setHoveredTabKey] = useState<string | null>(null);
  const openMenu = useContextMenu();
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);

  const [tabDragState, setTabDragState] = useState<{
    tab: SideTab;
    sourcePaneId: string;
    x: number;
    y: number;
    dropTarget: WorkbenchDropTarget | null;
  } | null>(null);

  useOverlayBlocker(
    Boolean(dragging || dividerDragging || tabDragState || overflowMenuOpen),
    'split-workbench-overlay',
  );

  const tabStripRef = useRef<HTMLDivElement | null>(null);
  const activeTabButtonRef = useRef<HTMLDivElement | null>(null);
  const diffBackRef = useRef<(() => boolean) | null>(null);
  const panelRootRef = useRef<HTMLDivElement | null>(null);
  const bodyContainerRef = useRef<HTMLDivElement | null>(null);
  const suppressNextTabClickRef = useRef<boolean>(false);
  const activeTabDragCleanupRef = useRef<(() => void) | null>(null);
  const activeGripDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeTabDragCleanupRef.current?.();
      activeTabDragCleanupRef.current = null;
      activeGripDragCleanupRef.current?.();
      activeGripDragCleanupRef.current = null;
    };
  }, []);

  const mode = useMemo(() => resolvePanelMode(sidePanel), [sidePanel]);
  const layout = useMemo(
    () =>
      resolveSplitLayout(viewWidth, sidePanel.panelOpen, mode, panelSizes, {
        minMainWidthPx: adaptiveLayout.minMainWidthPx,
      }),
    [viewWidth, sidePanel.panelOpen, mode, panelSizes, adaptiveLayout.minMainWidthPx],
  );

  const paneLayout = useMemo(() => getSidePanelPaneLayout(sidePanel), [sidePanel]);
  const paneLeaves = useMemo(() => getWorkbenchLeaves(paneLayout), [paneLayout]);
  const focusedPaneId = sidePanel.focusedPaneId || paneLeaves[0]?.id || WORKBENCH_DEFAULT_PANE_ID;
  const isSplitView = !layout.isOverlay && isWorkbenchSplit(sidePanel);
  const canSplitMore = paneLeaves.length < WORKBENCH_MAX_PANES;

  const tabsByKey = useMemo(() => {
    const map = new Map<string, SideTab>();
    for (const tb of sidePanel.tabs) map.set(tb.key, tb);
    return map;
  }, [sidePanel.tabs]);

  const activeTab: SideTab | null = useMemo(() => {
    if (sidePanel.showingIndex) return null;
    if (sidePanel.activeTabKey) {
      const found = tabsByKey.get(sidePanel.activeTabKey);
      if (found) return found;
    }
    return sidePanel.tabs[sidePanel.tabs.length - 1] ?? null;
  }, [sidePanel.showingIndex, sidePanel.activeTabKey, sidePanel.tabs, tabsByKey]);

  const waitingThreadsCount = useMemo(() => {
    if (!activePm) return 0;
    return mergedState.tasks.filter(
      (tk) => tk.pm === activePm.name && tk.status === 'blocked' && !tk.answered,
    ).length;
  }, [activePm, mergedState.tasks]);

  // Keep active tab scrolled into view inside horizontal strip
  useEffect(() => {
    const el = activeTabButtonRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'smooth',
      });
    }
  }, [activeTab?.key, sidePanel.tabs.length]);

  // Dismiss context/overflow menus on outside click or Escape
  useEffect(() => {
    if (!overflowMenuOpen) return;
    const closeMenus = () => {
      setOverflowMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeMenus();
      }
    };
    window.addEventListener('mousedown', closeMenus);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', closeMenus);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [overflowMenuOpen]);

  const launcherTitle = useMemo(() => t(lang, 'sideTabNew'), [lang]);

  const handleSplitTab = useCallback(
    (tabKey: string, direction: WorkbenchSplitDirection) => {
      dispatchSidePanel((prev) =>
        splitWorkbenchTab(prev, tabKey, direction, { launcherTitle }),
      );
    },
    [dispatchSidePanel, launcherTitle],
  );

  const handleMergePanes = useCallback(
    (keepPaneId?: string) => {
      dispatchSidePanel((prev) => mergeWorkbenchPanes(prev, keepPaneId));
    },
    [dispatchSidePanel],
  );

  const computeDropTarget = useCallback(
    (
      clientX: number,
      clientY: number,
      draggingTabKey: string,
      sourcePaneId: string,
    ): WorkbenchDropTarget | null => {
      // 1. Check tab strips first (supports smooth horizontal reordering in both single-pane
      //    skyline header and split-pane headers, as well as cross-pane tab bar insertion).
      const panelEl = panelRootRef.current;
      if (panelEl) {
        const panelRect = panelEl.getBoundingClientRect();
        const strips = panelEl.querySelectorAll<HTMLElement>('[data-workbench-tab-strip]');
        for (const strip of Array.from(strips)) {
          const sRect = strip.getBoundingClientRect();
          if (
            sRect.width <= 0 ||
            sRect.height <= 0 ||
            clientX < sRect.left - 8 ||
            clientX > sRect.right + 8 ||
            clientY < sRect.top - 6 ||
            clientY > sRect.bottom + 6
          ) {
            continue;
          }
          const targetPaneId = strip.dataset.workbenchTabStrip || WORKBENCH_DEFAULT_PANE_ID;
          const targetLeaf = findWorkbenchLeaf(paneLayout, targetPaneId);
          if (!targetLeaf) continue;

          const tabEls = Array.from(strip.querySelectorAll<HTMLElement>('[data-workbench-tab-key]'));
          if (tabEls.length === 0) {
            if (targetPaneId === sourcePaneId) return null;
            return {
              kind: 'reorder',
              targetPaneId,
              insertIndex: targetLeaf.tabKeys.length,
              indicatorRect: {
                left: sRect.left - panelRect.left + 4,
                top: sRect.top - panelRect.top + 4,
                height: Math.max(18, sRect.height - 8),
              },
            };
          }

          let insertIndex = targetLeaf.tabKeys.length;
          let indicatorViewportX = sRect.left + 2;
          let matchedSlot = false;
          for (let i = 0; i < tabEls.length; i += 1) {
            const el = tabEls[i];
            const r = el.getBoundingClientRect();
            if (r.width <= 0) continue;
            const realIdx = Number.parseInt(el.dataset.workbenchTabIndex ?? '', 10);
            const tabIdx = Number.isFinite(realIdx) ? realIdx : i;
            const midX = r.left + r.width / 2;
            if (clientX < midX) {
              insertIndex = tabIdx;
              indicatorViewportX = r.left - 2;
              matchedSlot = true;
              break;
            }
            insertIndex = tabIdx + 1;
            indicatorViewportX = r.right + 2;
          }

          if (!matchedSlot && tabEls.length > 0) {
            const lastEl = tabEls[tabEls.length - 1];
            const lastRect = lastEl.getBoundingClientRect();
            const lastReal = Number.parseInt(lastEl.dataset.workbenchTabIndex ?? '', 10);
            if (Number.isFinite(lastReal)) insertIndex = lastReal + 1;
            if (lastRect.width > 0) indicatorViewportX = lastRect.right + 2;
          }

          if (targetPaneId === sourcePaneId) {
            const curIdx = targetLeaf.tabKeys.indexOf(draggingTabKey);
            if (curIdx >= 0 && (insertIndex === curIdx || insertIndex === curIdx + 1)) {
              return null;
            }
          }

          return {
            kind: 'reorder',
            targetPaneId,
            insertIndex,
            indicatorRect: {
              left: indicatorViewportX - panelRect.left,
              top: sRect.top - panelRect.top + Math.max(2, Math.round((sRect.height - 20) / 2)),
              height: 20,
            },
          };
        }
      }

      // 2. Check workbench body panes & outer edges for auto-split / move preview.
      const bodyEl = bodyContainerRef.current;
      if (!bodyEl) return null;
      const bodyRect = bodyEl.getBoundingClientRect();
      if (
        bodyRect.width <= 0 ||
        bodyRect.height <= 0 ||
        clientX < bodyRect.left ||
        clientX > bodyRect.right ||
        clientY < bodyRect.top ||
        clientY > bodyRect.bottom
      ) {
        return null;
      }

      const sourceLeaf = findWorkbenchLeaf(paneLayout, sourcePaneId);
      const sourceTabCount = sourceLeaf?.tabKeys.length ?? 0;

      // Outer workbench edge drop when already split (full-span top/bottom/left/right drop)
      if (isSplitView) {
        const rootEdgePx = 18;
        const lx = clientX - bodyRect.left;
        const ly = clientY - bodyRect.top;
        const canAddRootSplit = sourceTabCount === 1 || paneLeaves.length < WORKBENCH_MAX_PANES;
        if (canAddRootSplit) {
          if (ly <= rootEdgePx) {
            return {
              kind: 'pane',
              targetPaneId: 'root',
              zone: 'top',
              previewRect: computeDropPreviewRect(0, 0, bodyRect.width, bodyRect.height, 'top'),
            };
          }
          if (bodyRect.height - ly <= rootEdgePx) {
            return {
              kind: 'pane',
              targetPaneId: 'root',
              zone: 'bottom',
              previewRect: computeDropPreviewRect(0, 0, bodyRect.width, bodyRect.height, 'bottom'),
            };
          }
          if (lx <= rootEdgePx) {
            return {
              kind: 'pane',
              targetPaneId: 'root',
              zone: 'left',
              previewRect: computeDropPreviewRect(0, 0, bodyRect.width, bodyRect.height, 'left'),
            };
          }
          if (bodyRect.width - lx <= rootEdgePx) {
            return {
              kind: 'pane',
              targetPaneId: 'root',
              zone: 'right',
              previewRect: computeDropPreviewRect(0, 0, bodyRect.width, bodyRect.height, 'right'),
            };
          }
        }
      }

      const paneNodes = bodyEl.querySelectorAll<HTMLElement>('[data-workbench-pane-id]');
      if (paneNodes.length === 0) {
        // Index view (Threads / Library / Memory): allow dragging any header tab directly into the
        // workbench body to split (left/right/top/bottom) or open (center).
        let zone = detectWorkbenchDropZone(
          clientX - bodyRect.left,
          clientY - bodyRect.top,
          bodyRect.width,
          bodyRect.height,
          { preferSplit: true },
        );
        if (zone !== 'center' && paneLeaves.length >= WORKBENCH_MAX_PANES && sourceTabCount >= 2) {
          zone = 'center';
        }
        return {
          kind: 'pane',
          targetPaneId: 'root',
          zone,
          previewRect: computeDropPreviewRect(0, 0, bodyRect.width, bodyRect.height, zone),
        };
      }

      for (const paneEl of Array.from(paneNodes)) {
        const rect = paneEl.getBoundingClientRect();
        if (
          rect.width <= 0 ||
          rect.height <= 0 ||
          clientX < rect.left ||
          clientX > rect.right ||
          clientY < rect.top ||
          clientY > rect.bottom
        ) {
          continue;
        }
        const targetPaneId = paneEl.dataset.workbenchPaneId || WORKBENCH_DEFAULT_PANE_ID;
        const localX = clientX - rect.left;
        const localY = clientY - rect.top;
        const isSamePane = targetPaneId === sourcePaneId;

        // Dragging over another pane's header outside its tab strip moves the tab into that pane
        let zone =
          isSplitView && !isSamePane && localY <= 36
            ? 'center'
            : detectWorkbenchDropZone(localX, localY, rect.width, rect.height, {
                preferSplit: isSamePane,
              });

        // No-op: dropping onto center of the same pane
        if (isSamePane && zone === 'center') {
          return null;
        }

        // Respect max panes cap visually
        if (paneLeaves.length >= WORKBENCH_MAX_PANES && zone !== 'center') {
          const willCollapse = sourceTabCount === 1 && !isSamePane;
          if (!willCollapse) {
            if (isSamePane) return null;
            zone = 'center';
          }
        }

        return {
          kind: 'pane',
          targetPaneId,
          zone,
          previewRect: computeDropPreviewRect(
            rect.left - bodyRect.left,
            rect.top - bodyRect.top,
            rect.width,
            rect.height,
            zone,
          ),
        };
      }

      return null;
    },
    [isSplitView, paneLayout, paneLeaves.length],
  );

  const handleTabDragPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, tab: SideTab, sourcePaneId: string) => {
      if (e.button !== 0 || layout.isOverlay) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest('button')) return;

      activeTabDragCleanupRef.current?.();
      suppressNextTabClickRef.current = false;

      const pointerId = e.pointerId;
      const captureHost = panelRootRef.current;
      const startX = e.clientX;
      const startY = e.clientY;
      let dragActive = false;
      let cleaned = false;
      let latestTarget: WorkbenchDropTarget | null = null;
      let releaseOverlayBlocker: (() => void) | null = null;
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        activeTabDragCleanupRef.current = null;
        if (dragActive) {
          document.body.style.cursor = prevCursor;
          document.body.style.userSelect = prevUserSelect;
          try {
            if (
              captureHost &&
              typeof pointerId === 'number' &&
              typeof captureHost.releasePointerCapture === 'function' &&
              captureHost.hasPointerCapture?.(pointerId)
            ) {
              captureHost.releasePointerCapture(pointerId);
            }
          } catch {
            // Ignore capture release errors
          }
        }
        releaseOverlayBlocker?.();
        releaseOverlayBlocker = null;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKeyDown, true);
        setTabDragState(null);
      };

      const onCancel = (ev?: PointerEvent | FocusEvent) => {
        if (
          ev &&
          'pointerId' in ev &&
          typeof pointerId === 'number' &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== pointerId
        ) {
          return;
        }
        cleanup();
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') {
          if (dragActive) {
            ev.preventDefault();
            ev.stopPropagation();
          }
          cleanup();
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (typeof pointerId === 'number' && typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) {
          return;
        }
        const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
        if (!dragActive) {
          if (dist < 6) return;
          dragActive = true;
          // Synchronously hide any native child WKWebView via OverlayRegistry on the very
          // first drag frame before the pointer can reach a child NSView.
          releaseOverlayBlocker = registerOverlayBlocker('split-workbench-tab-drag');
          document.body.style.cursor = 'grabbing';
          document.body.style.userSelect = 'none';
          try {
            if (
              captureHost &&
              typeof pointerId === 'number' &&
              typeof captureHost.setPointerCapture === 'function'
            ) {
              captureHost.setPointerCapture(pointerId);
            }
          } catch {
            // Ignore capture errors in synthetic test environments
          }
        }
        latestTarget = computeDropTarget(ev.clientX, ev.clientY, tab.key, sourcePaneId);
        setTabDragState({
          tab,
          sourcePaneId,
          x: ev.clientX,
          y: ev.clientY,
          dropTarget: latestTarget,
        });
      };

      const onUp = (ev: PointerEvent) => {
        if (typeof pointerId === 'number' && typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) {
          return;
        }
        const shouldDrop = dragActive;
        const dropToApply = latestTarget;
        cleanup();
        if (shouldDrop) {
          suppressNextTabClickRef.current = true;
          setTimeout(() => {
            suppressNextTabClickRef.current = false;
          }, 0);
          if (dropToApply) {
            if (dropToApply.kind === 'reorder') {
              dispatchSidePanel((prev) =>
                reorderSideTab(prev, {
                  tabKey: tab.key,
                  targetPaneId: dropToApply.targetPaneId,
                  targetIndex: dropToApply.insertIndex,
                }),
              );
            } else {
              dispatchSidePanel((prev) =>
                dropSideTab(prev, {
                  tabKey: tab.key,
                  targetPaneId: dropToApply.targetPaneId,
                  zone: dropToApply.zone,
                  launcherTitle,
                }),
              );
            }
          }
        }
      };

      activeTabDragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
      window.addEventListener('keydown', onKeyDown, true);
    },
    [computeDropTarget, dispatchSidePanel, launcherTitle, layout.isOverlay],
  );

  const shouldSuppressTabClick = useCallback(() => suppressNextTabClickRef.current, []);

  function tabMenu(event: React.MouseEvent<HTMLElement>, tab: SideTab, paneId?: string) {
    const zh = lang === 'zh';
    const isFile = ['doc', 'repo-file', 'memory'].includes(tab.kind);
    const loc = splitTabRootAndPath(tab);
    const path = activePm && isFile && documentDiskPath(activePm, mergedState.home || bootstrap?.ledgerHome || '', loc.root, loc.path, String(tab.payload?.source || ''));
    const ownerLeaf = paneId
      ? findWorkbenchLeaf(paneLayout, paneId)
      : findWorkbenchLeafByTabKey(paneLayout, tab.key);
    const paneOnly = isSplitView && Boolean(ownerLeaf);
    const paneTabCount = paneOnly ? (ownerLeaf?.tabKeys.length ?? 0) : sidePanel.tabs.length;
    const isRightmost = paneOnly
      ? ownerLeaf?.tabKeys[ownerLeaf.tabKeys.length - 1] === tab.key
      : sidePanel.tabs.at(-1)?.key === tab.key;

    setOverflowMenuOpen(false);
    openMenu(event, [
      [!tab.pinned && { label: zh ? '固定标签页' : 'Pin tab', icon: Pin, run: () => dispatchSidePanel(s => pinSideTab(s, tab.key, true)) }],
      !layout.isOverlay
        ? [
            {
              label: t(lang, 'workbenchSplitRight'),
              icon: Columns2,
              disabled: !canSplitMore,
              run: () => handleSplitTab(tab.key, 'horizontal'),
            },
            {
              label: t(lang, 'workbenchSplitDown'),
              icon: Rows2,
              disabled: !canSplitMore,
              run: () => handleSplitTab(tab.key, 'vertical'),
            },
            isSplitView && {
              label: t(lang, 'workbenchMergePanes'),
              icon: Minimize2,
              run: () => handleMergePanes(ownerLeaf?.id),
            },
          ]
        : [],
      [
        { label: t(lang, 'sideTabClose'), icon: X, run: () => dispatchSidePanel(s => closeSideTab(s, tab.key)) },
        { label: t(lang, 'sideTabCloseOthers'), disabled: paneTabCount < 2, run: () => dispatchSidePanel(s => closeOtherSideTabs(s, tab.key, { paneOnly })) },
        { label: t(lang, 'sideTabCloseRight'), disabled: isRightmost, run: () => dispatchSidePanel(s => closeRightSideTabs(s, tab.key, { paneOnly })) },
        { label: t(lang, 'sideTabCloseAll'), run: () => dispatchSidePanel(closeAllSideTabs) },
      ],
      [!!path && !tab.payload?.isNew && { label: zh ? '复制文件路径' : 'Copy file path', icon: Copy, run: () => copyMenuText(path, lang) }],
    ]);
  }

  // A nested diff can also lose focus to the document when its selected control unmounts.
  useEffect(() => {
    if (!sidePanel.panelOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.xterm, [data-terminal-pty="true"]')) return;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        if (panelRootRef.current && !panelRootRef.current.contains(target)) return;
      }
      if (!layout.isOverlay && target !== document.body) return;
      if (!sidePanel.confirmCloseTabKey && diffBackRef.current?.()) {
        e.preventDefault();
        return;
      }
      if (!layout.isOverlay) return;
      const res = escapeSidePanel(sidePanel, { isWide: layout.wide });
      if (res.action !== 'none') {
        e.preventDefault();
        dispatchSidePanel(() => res.state);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [layout.isOverlay, layout.wide, sidePanel, dispatchSidePanel]);

  const handlePanelKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (overflowMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        setOverflowMenuOpen(false);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.xterm, [data-terminal-pty="true"]')) return;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        const val = (target as HTMLInputElement | HTMLTextAreaElement).value;
        if (val && target.dataset.allowEscPass !== 'true') {
          target.blur();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (!sidePanel.confirmCloseTabKey && diffBackRef.current?.()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const res = escapeSidePanel(sidePanel, { isWide: layout.wide });
      if (res.action !== 'none') {
        e.preventDefault();
        e.stopPropagation();
        dispatchSidePanel(() => res.state);
      }
    },
    [overflowMenuOpen, sidePanel, layout.wide, dispatchSidePanel],
  );

  // Resize grip drag & double-click reset (Pointer Events — mouse & touch + synchronous OverlayRegistry)
  const handleGripPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.detail >= 2) {
        resetPanelWidth(mode);
        return;
      }

      activeGripDragCleanupRef.current?.();

      const gripEl = e.currentTarget;
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startWidth = layout.cardWidth;

      try {
        if (typeof pointerId === 'number' && typeof gripEl.setPointerCapture === 'function') {
          gripEl.setPointerCapture(pointerId);
        }
      } catch {
        // Ignore capture errors in synthetic test environments
      }

      const releaseBlocker = registerOverlayBlocker('split-workbench-grip-drag');
      setDragging(true);
      const bodyStyle = document.body.style as CSSStyleDeclaration & { webkitUserSelect?: string };
      const prevCursor = bodyStyle.cursor;
      const prevUserSelect = bodyStyle.userSelect;
      const prevWebkitUserSelect = bodyStyle.webkitUserSelect ?? '';
      bodyStyle.cursor = 'col-resize';
      bodyStyle.userSelect = 'none';
      bodyStyle.webkitUserSelect = 'none';

      const widthCoalescer = createRafCoalescer<number>((draggedWidth) => {
        updatePanelWidth(mode, draggedWidth, viewWidth);
      });

      let cleaned = false;
      const cleanup = (flushPending = false) => {
        if (cleaned) return;
        cleaned = true;
        activeGripDragCleanupRef.current = null;
        if (flushPending) {
          widthCoalescer.flush();
        } else {
          widthCoalescer.cancel();
        }
        try {
          if (
            typeof pointerId === 'number' &&
            typeof gripEl.releasePointerCapture === 'function' &&
            gripEl.hasPointerCapture?.(pointerId)
          ) {
            gripEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release errors
        }
        releaseBlocker();
        setDragging(false);
        bodyStyle.cursor = prevCursor;
        bodyStyle.userSelect = prevUserSelect;
        bodyStyle.webkitUserSelect = prevWebkitUserSelect;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
      };

      const onMove = (moveEvent: PointerEvent) => {
        if (
          typeof pointerId === 'number' &&
          typeof moveEvent.pointerId === 'number' &&
          moveEvent.pointerId !== pointerId
        ) {
          return;
        }
        const dx = startX - moveEvent.clientX;
        const draggedWidth = Math.round(startWidth + dx);
        widthCoalescer.schedule(draggedWidth);
      };

      const onUp = (ev?: PointerEvent) => {
        if (
          ev &&
          typeof pointerId === 'number' &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== pointerId
        ) {
          return;
        }
        cleanup(true);
      };

      const onCancel = (ev?: PointerEvent | FocusEvent) => {
        if (
          ev &&
          'pointerId' in ev &&
          typeof pointerId === 'number' &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== pointerId
        ) {
          return;
        }
        cleanup(false);
      };

      activeGripDragCleanupRef.current = () => cleanup(false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
    },
    [layout.cardWidth, mode, resetPanelWidth, updatePanelWidth, viewWidth],
  );

  const handleGripDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      resetPanelWidth(mode);
    },
    [mode, resetPanelWidth],
  );

  const handleTabStripWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const strip = tabStripRef.current;
    if (!strip) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      strip.scrollLeft += e.deltaY;
    }
  }, []);

  const confirmCloseTab = useMemo(
    () =>
      sidePanel.confirmCloseTabKey
        ? sidePanel.tabs.find((tb) => tb.key === sidePanel.confirmCloseTabKey) ?? null
        : null,
    [sidePanel.confirmCloseTabKey, sidePanel.tabs],
  );

  const indexSwitchItems: Array<{ id: IndexTab; label: string; badge?: number }> = useMemo(() => {
    const items: Array<{ id: IndexTab; label: string; badge?: number }> = [
      {
        id: 'threads',
        label: t(lang, 'threads'),
        badge: waitingThreadsCount > 0 ? waitingThreadsCount : undefined,
      },
    ];
    if (showLibraryMemoryTabs) {
      items.push(
        {
          id: 'library',
          label: t(lang, 'libraryTab'),
        },
        {
          id: 'memory',
          label: t(lang, 'memoryTab'),
        },
      );
    }
    return items;
  }, [lang, waitingThreadsCount, showLibraryMemoryTabs]);

  const isCompactIndexHeader = sidePanel.showingIndex || !activeTab;
  const nativeBrowserPanelVisible = sidePanel.panelOpen && !isCompactIndexHeader;

  useEffect(() => {
    if (!nativeBrowserPanelVisible) {
      const seq = tauriBridge.nextWorkbenchNativeSyncSeq();
      void tauriBridge.workbenchNativeHideAll(seq);
    }
  }, [nativeBrowserPanelVisible]);

  const visibleTabs = useMemo(() => {
    if (sidePanel.tabs.length <= 2) return sidePanel.tabs;
    if (!activeTab) return sidePanel.tabs.slice(-2);
    const activeIdx = sidePanel.tabs.findIndex((tb) => tb.key === activeTab.key);
    if (activeIdx <= 0) return sidePanel.tabs.slice(0, 2);
    return [sidePanel.tabs[activeIdx - 1], sidePanel.tabs[activeIdx]];
  }, [sidePanel.tabs, activeTab]);

  const hiddenTabsCount = Math.max(0, sidePanel.tabs.length - visibleTabs.length);

  const closeTabInScope = useCallback(
    (tabKey: string, opts?: { force?: boolean }) => {
      dispatchSidePanel((prev) => {
        const next = closeSideTab(prev, tabKey, opts);
        if (isQuickScope && next.tabs.length === 0) {
          return { ...next, panelOpen: false, showingIndex: false };
        }
        return next;
      });
    },
    [dispatchSidePanel, isQuickScope],
  );

  const renderTabContent = useCallback(
    (tab: SideTab, paneId: string, isFocused: boolean, paneWidth: number) => {
      const instanceKey = `${hostId || 'local'}:${scopeOwnerId ?? ''}:${tab.key}`;
      if (tab.kind === 'launcher') {
        return <WorkbenchLauncherView key={instanceKey} paneId={paneId} />;
      }
      if (tab.kind === 'files') {
        return <FilesTabView key={instanceKey} tab={tab} panelWidth={paneWidth} />;
      }
      if (tab.kind === 'browser') {
        return (
          <BrowserTabView
            key={instanceKey}
            tab={tab}
            panelVisible={nativeBrowserPanelVisible}
          />
        );
      }
      if (tab.kind === 'side-chat') {
        return <SideChatTabView key={instanceKey} tab={tab} />;
      }
      if (tab.kind === 'terminal') {
        return <TerminalTabView key={instanceKey} tab={tab} />;
      }
      if (tab.kind === 'library-index') {
        return <LibraryIndexView key={instanceKey} onRequestDelete={setDeleteTabKey} />;
      }
      if (tab.kind === 'memory-index') {
        return <MemoryIndexView key={instanceKey} onRequestDelete={setDeleteTabKey} />;
      }
      if (tab.kind === 'helper') {
        return <HelperDetailTab key={instanceKey} tab={tab} />;
      }
      if (tab.kind === 'thread' || tab.kind === 'diff') {
        return (
          <ThreadDetailTab
            diffBackRef={isFocused ? diffBackRef : undefined}
            key={instanceKey}
            tab={tab}
            panelWidth={paneWidth}
          />
        );
      }
      return (
        <DocTabView
          key={instanceKey}
          tab={tab}
          requestDelete={deleteTabKey === tab.key}
          isFocused={isFocused}
        />
      );
    },
    [hostId, scopeOwnerId, deleteTabKey, nativeBrowserPanelVisible],
  );

  const cardElement = (
    <div
      ref={panelRootRef}
      tabIndex={-1}
      onKeyDown={handlePanelKeyDown}
      style={{
        width: layout.cardWidth,
        height: layout.isOverlay ? 'calc(100% - 20px)' : '100%',
        marginTop: layout.isOverlay ? 10 : 0,
        marginRight: layout.isOverlay ? SPLIT_CARD_MARGIN_R : 0,
        marginBottom: layout.isOverlay ? 10 : 0,
        borderRadius: layout.isOverlay ? 'var(--radius-card)' : undefined,
        backgroundColor: 'var(--background)',
        border: layout.isOverlay ? '1px solid var(--border)' : 'none',
        borderLeft: layout.isOverlay ? '1px solid var(--border)' : '1px solid var(--border-subtle)',
        boxShadow: layout.isOverlay ? 'var(--shadow-float)' : 'none',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        flexShrink: 0,
        outline: 'none',
        position: 'relative',
      }}
    >
      {/* Unified 48px Single-Horizon Skyline Header */}
      <div
        data-testid="split-skyline-header"
        style={{
          height: 48,
          minHeight: 48,
          padding: '0 10px 0 12px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          backgroundColor: 'var(--background)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flex: 1,
            minWidth: 0,
          }}
        >
          {/* Frameless Directory Links: Threads | Library | Memory (PM projects only) */}
          {!isQuickScope && (
            <div
              role="tablist"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 12,
                flexShrink: 0,
              }}
            >
              {indexSwitchItems.map((item) => {
                const active = isCompactIndexHeader && sidePanel.indexTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() =>
                      dispatchSidePanel((prev) => backToIndex(setIndexTab(prev, item.id)))
                    }
                    className="transition-craft"
                    style={{
                      position: 'relative',
                      height: 48,
                      padding: '0 1px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: 12.5,
                      fontWeight: active ? 600 : 500,
                      color: active ? 'var(--foreground)' : 'var(--muted)',
                      backgroundColor: 'transparent',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <span>{item.label}</span>
                    {item.badge ? (
                      <span
                        className="tabular-nums"
                        style={{
                          minWidth: 16,
                          height: 15,
                          padding: '0 4px',
                          borderRadius: 'var(--radius-pill)',
                          fontSize: 10.5,
                          fontWeight: 600,
                          lineHeight: '15px',
                          backgroundColor: 'color-mix(in srgb, var(--blocked) 20%, transparent)',
                          color: 'var(--blocked)',
                        }}
                      >
                        {item.badge}
                      </span>
                    ) : null}
                    {active ? (
                      <span
                        style={{
                          position: 'absolute',
                          left: 0,
                          right: 0,
                          bottom: 0,
                          height: 2,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--foreground)',
                        }}
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}

          {!isSplitView && sidePanel.tabs.length > 0 && (
            <>
              {!isQuickScope && (
                <div
                  style={{
                    width: 1,
                    height: 14,
                    backgroundColor: 'var(--border)',
                    opacity: 0.65,
                    flexShrink: 0,
                  }}
                />
              )}

              {/* Compact Visible Detail Tabs (max 2) */}
              <div
                ref={tabStripRef}
                data-workbench-tab-strip={focusedPaneId}
                onWheel={handleTabStripWheel}
                className="scrollbar-hidden"
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 32,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  overflowX: 'auto',
                  overflowY: 'hidden',
                }}
              >
                {visibleTabs.map((tab) => {
                  const isActive = !isCompactIndexHeader && activeTab?.key === tab.key;
                  const isHovered = hoveredTabKey === tab.key;
                  const isDraggingThis = tabDragState?.tab.key === tab.key;
                  const compactLabel = formatCompactTabLabel(tab);
                  const ownerLeaf = findWorkbenchLeafByTabKey(paneLayout, tab.key);
                  const ownerPaneId = ownerLeaf?.id ?? focusedPaneId;
                  const tabIndexInLeaf = ownerLeaf
                    ? Math.max(0, ownerLeaf.tabKeys.indexOf(tab.key))
                    : Math.max(0, sidePanel.tabs.findIndex((tb) => tb.key === tab.key));

                  return (
                    <div
                      key={tab.key}
                      data-testid={`workbench-tab-${tab.key}`}
                      data-workbench-tab-key={tab.key}
                      data-workbench-tab-index={tabIndexInLeaf}
                      ref={isActive ? activeTabButtonRef : undefined}
                      role="tab"
                      aria-selected={isActive}
                      draggable={false}
                      onDragStart={(e) => e.preventDefault()}
                      onPointerDown={(e) => handleTabDragPointerDown(e, tab, ownerPaneId)}
                      onClick={() => {
                        if (suppressNextTabClickRef.current) return;
                        dispatchSidePanel((prev) => activateSideTab(prev, tab.key));
                      }}
                      onDoubleClick={() => {
                        if (!tab.pinned) {
                          dispatchSidePanel((prev) => pinSideTab(prev, tab.key, true));
                        }
                      }}
                      onAuxClick={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          e.stopPropagation();
                          closeTabInScope(tab.key);
                        }
                      }}
                      onContextMenu={e => tabMenu(e, tab, ownerPaneId)}
                      onMouseEnter={() => setHoveredTabKey(tab.key)}
                      onMouseLeave={() => setHoveredTabKey((cur) => (cur === tab.key ? null : cur))}
                      title={
                        tab.dirty
                          ? t(lang, 'sideTabDirtyHint', tab.title)
                          : !tab.pinned
                            ? `${tab.title} (${lang === 'zh' ? '双击固定标签页' : 'Double-click to pin'})`
                            : tab.title
                      }
                      className="transition-craft"
                      style={{
                        height: 26,
                        maxWidth: layout.cardWidth < 440 ? 112 : 148,
                        padding: '0 5px 0 8px',
                        borderRadius: 'var(--radius-md)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        cursor: layout.isOverlay ? 'pointer' : isDraggingThis ? 'grabbing' : 'grab',
                        touchAction: layout.isOverlay ? 'auto' : 'none',
                        flexShrink: 0,
                        opacity: isDraggingThis ? 0.38 : 1,
                        backgroundColor: isActive
                          ? 'var(--surface)'
                          : isHovered
                            ? 'var(--hover)'
                            : 'transparent',
                        border: isActive ? '1px solid var(--border)' : '1px solid transparent',
                        color: isActive || isHovered ? 'var(--foreground)' : 'var(--muted)',
                      }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          color: isActive ? 'var(--foreground)' : 'inherit',
                        }}
                      >
                        {renderTabIcon(tab.kind)}
                      </span>
                      <span
                        style={{
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontSize: 12,
                          fontWeight: isActive ? 600 : 500,
                          fontStyle: tab.pinned ? 'normal' : 'italic',
                          opacity: tab.missing ? 0.55 : 1,
                        }}
                      >
                        {compactLabel}
                      </span>

                      <button
                        type="button"
                        data-testid={`workbench-tab-close-${tab.key}`}
                        onPointerDown={(e) => e.stopPropagation()}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          closeTabInScope(tab.key);
                        }}
                        title={
                          tab.dirty && !isHovered
                            ? t(lang, 'sideTabDirtyHint', tab.title)
                            : t(lang, 'sideTabClose')
                        }
                        style={{
                          width: 15,
                          height: 15,
                          borderRadius: 'var(--radius-xs)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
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
                        {tab.dirty && !isHovered ? (
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--accent)',
                            }}
                          />
                        ) : (
                          <X size={11} />
                        )}
                      </button>
                    </div>
                  );
                })}

                {/* Overflow +N Dropdown Menu */}
                {sidePanel.tabs.length > 2 && (
                  <div style={{ position: 'relative', flexShrink: 0 }}>
                    <button
                      type="button"
                      data-testid="split-tab-overflow-btn"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        setOverflowMenuOpen((prev) => !prev);
                      }}
                      title={t(lang, 'sideTabsAll', sidePanel.tabs.length)}
                      className="transition-craft tabular-nums"
                      style={{
                        height: 24,
                        padding: '0 6px',
                        borderRadius: 'var(--radius-md)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 2,
                        fontSize: 11.5,
                        fontWeight: 500,
                        color: overflowMenuOpen ? 'var(--foreground)' : 'var(--muted)',
                        backgroundColor: overflowMenuOpen ? 'var(--surface)' : 'transparent',
                        border: overflowMenuOpen
                          ? '1px solid var(--border)'
                          : '1px solid transparent',
                      }}
                    >
                      <span>+{hiddenTabsCount}</span>
                      <ChevronDown size={11} />
                    </button>

                    {overflowMenuOpen && (
                      <div
                        onMouseDown={(e) => e.stopPropagation()}
                        style={{
                          position: 'absolute',
                          top: 30,
                          right: 0,
                          width: 240,
                          maxHeight: 320,
                          overflowY: 'auto',
                          padding: 4,
                          borderRadius: 'var(--radius-xl)',
                          backgroundColor: 'var(--surface)',
                          border: '1px solid var(--border)',
                          boxShadow: 'var(--shadow-float)',
                          zIndex: 60,
                        }}
                      >
                        {sidePanel.tabs.map((tb) => {
                          const isCur = !isCompactIndexHeader && activeTab?.key === tb.key;
                          return (
                            <div
                              key={tb.key}
                              onContextMenu={e => tabMenu(e, tb)}
                              onClick={() => {
                                dispatchSidePanel((prev) => activateSideTab(prev, tb.key));
                                setOverflowMenuOpen(false);
                              }}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 6,
                                padding: '5px 8px',
                                borderRadius: 'var(--radius-md)',
                                cursor: 'pointer',
                                backgroundColor: isCur ? 'var(--selected)' : 'transparent',
                                color: isCur ? 'var(--foreground)' : 'var(--muted)',
                                fontSize: 12,
                              }}
                            >
                              {renderTabIcon(tb.kind)}
                              <span
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  fontStyle: tb.pinned ? 'normal' : 'italic',
                                }}
                              >
                                {tb.title}
                              </span>
                              {tb.dirty && (
                                <span
                                  style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: 'var(--radius-pill)',
                                    backgroundColor: 'var(--accent)',
                                    flexShrink: 0,
                                  }}
                                />
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  dispatchSidePanel((prev) => closeSideTab(prev, tb.key));
                                }}
                                style={{
                                  width: 18,
                                  height: 18,
                                  borderRadius: 'var(--radius-xs)',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  color: 'var(--muted)',
                                }}
                              >
                                <X size={11} />
                              </button>
                            </div>
                          );
                        })}
                        <div
                          style={{
                            height: 1,
                            margin: '4px 2px',
                            backgroundColor: 'var(--border)',
                          }}
                        />
                        {activeTab && (
                          <button
                            type="button"
                            onClick={() => {
                              dispatchSidePanel((prev) => closeOtherSideTabs(prev, activeTab.key));
                              setOverflowMenuOpen(false);
                            }}
                            style={{
                              width: '100%',
                              textAlign: 'left',
                              padding: '5px 8px',
                              borderRadius: 'var(--radius-md)',
                              fontSize: 12,
                              color: 'var(--muted)',
                            }}
                          >
                            {t(lang, 'sideTabCloseOthers')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            dispatchSidePanel((prev) => closeAllSideTabs(prev));
                            setOverflowMenuOpen(false);
                          }}
                          style={{
                            width: '100%',
                            textAlign: 'left',
                            padding: '5px 8px',
                            borderRadius: 'var(--radius-md)',
                            fontSize: 12,
                            color: 'var(--muted)',
                          }}
                        >
                          {t(lang, 'sideTabCloseAll')}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}

          {/* New Workbench Tab (+) Launcher Trigger (shown in skyline when single-pane or index) */}
          {!isSplitView && (
            <button
              type="button"
              data-testid="split-new-tab-btn"
              onClick={() => openLauncherInPanel()}
              title={t(lang, 'sideTabNew')}
              aria-label={t(lang, 'sideTabNew')}
              className="transition-craft"
              style={{
                width: 26,
                height: 26,
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color:
                  !isCompactIndexHeader && activeTab?.kind === 'launcher'
                    ? 'var(--foreground)'
                    : 'var(--muted)',
                backgroundColor:
                  !isCompactIndexHeader && activeTab?.kind === 'launcher'
                    ? 'var(--surface)'
                    : 'transparent',
                flexShrink: 0,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--hover)';
                e.currentTarget.style.color = 'var(--foreground)';
              }}
              onMouseLeave={(e) => {
                const isLauncher = !isCompactIndexHeader && activeTab?.kind === 'launcher';
                e.currentTarget.style.backgroundColor = isLauncher ? 'var(--surface)' : 'transparent';
                e.currentTarget.style.color = isLauncher ? 'var(--foreground)' : 'var(--muted)';
              }}
            >
              <Plus size={15} />
            </button>
          )}
        </div>

        {/* Right Header Controls: Quick Split / Merge + Panel Toggle (◫) */}
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          {!layout.isOverlay && !isCompactIndexHeader && !isSplitView && activeTab && (
            <button
              type="button"
              data-testid="split-quick-right-btn"
              onClick={() => handleSplitTab(activeTab.key, 'horizontal')}
              title={t(lang, 'workbenchSplitRight')}
              aria-label={t(lang, 'workbenchSplitRight')}
              className="transition-craft"
              style={{
                width: 28,
                height: 28,
                borderRadius: 'var(--radius-md)',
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
              <Columns2 size={14} />
            </button>
          )}

          {isSplitView && (
            <button
              type="button"
              data-testid="split-merge-panes-btn"
              onClick={() => handleMergePanes()}
              title={t(lang, 'workbenchMergePanes')}
              aria-label={t(lang, 'workbenchMergePanes')}
              className="transition-craft"
              style={{
                width: 28,
                height: 28,
                borderRadius: 'var(--radius-md)',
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
              <Minimize2 size={14} />
            </button>
          )}

          <button
            type="button"
            onClick={() => dispatchSidePanel(closeSidePanel)}
            title={t(lang, 'closeSidePanel')}
            aria-label={t(lang, 'closeSidePanel')}
            className="transition-craft"
            style={{
              width: 28,
              height: 28,
              borderRadius: 'var(--radius-md)',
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
            <PanelRight size={15} />
          </button>
        </div>
      </div>

      {/* Dirty Tab Close Confirmation Banner */}
      {confirmCloseTab && (
        <div
          style={{
            padding: '8px 12px',
            backgroundColor: 'color-mix(in srgb, var(--blocked) 12%, var(--background))',
            borderBottom: '1px solid color-mix(in srgb, var(--blocked) 35%, transparent)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            fontSize: 12,
          }}
        >
          <span style={{ color: 'var(--foreground)', fontWeight: 500 }}>
            {t(lang, 'sideTabDirtyWarning')}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent(SAVE_AND_CLOSE_TAB_EVENT, {
                    detail: { tabKey: confirmCloseTab.key },
                  }),
                );
              }}
              style={{
                padding: '3px 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--accent)',
                color: 'var(--accent-fg)',
                fontWeight: 600,
                fontSize: 11.5,
              }}
            >
              {t(lang, 'sideTabSaveAndClose')}
            </button>
            <button
              type="button"
              onClick={() =>
                dispatchSidePanel((prev) =>
                  closeSideTab(prev, confirmCloseTab.key, { force: true }),
                )
              }
              style={{
                padding: '3px 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'color-mix(in srgb, var(--ansi1) 18%, transparent)',
                color: 'var(--ansi1)',
                fontWeight: 500,
                fontSize: 11.5,
              }}
            >
              {t(lang, 'sideTabDiscardAndClose')}
            </button>
            <button
              type="button"
              onClick={() =>
                dispatchSidePanel((prev) => ({ ...prev, confirmCloseTabKey: null }))
              }
              style={{
                padding: '3px 8px',
                borderRadius: 'var(--radius-md)',
                color: 'var(--muted)',
                fontSize: 11.5,
              }}
            >
              {t(lang, 'sideTabCancelClose')}
            </button>
          </div>
        </div>
      )}

      {/* Main Panel Body */}
      <div
        ref={bodyContainerRef}
        data-testid="split-workbench-body"
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
        }}
      >
        {isCompactIndexHeader ? (
          isQuickScope ? (
            <WorkbenchLauncherView paneId={focusedPaneId} />
          ) : sidePanel.indexTab === 'library' && showLibraryMemoryTabs ? (
            <LibraryIndexView onRequestDelete={setDeleteTabKey} />
          ) : sidePanel.indexTab === 'memory' && showLibraryMemoryTabs ? (
            <MemoryIndexView onRequestDelete={setDeleteTabKey} />
          ) : (
            <ThreadsIndexView panelWidth={layout.cardWidth} />
          )
        ) : layout.isOverlay ? (
          activeTab ? (
            renderTabContent(activeTab, focusedPaneId, true, layout.cardWidth)
          ) : null
        ) : (
          <WorkbenchPaneTree
            node={paneLayout}
            tabsByKey={tabsByKey}
            focusedPaneId={focusedPaneId}
            isSplit={isSplitView}
            canSplitMore={canSplitMore}
            availableWidth={layout.cardWidth}
            lang={lang}
            isTouchAdaptive={adaptiveLayout.isTouchAdaptive}
            dropTarget={tabDragState?.dropTarget ?? null}
            draggingTabKey={tabDragState?.tab.key ?? null}
            renderTabIcon={renderTabIcon}
            formatTabLabel={formatCompactTabLabel}
            renderTabBody={renderTabContent}
            onFocusPane={(paneId) => dispatchSidePanel((prev) => focusWorkbenchPane(prev, paneId))}
            onActivateTab={(paneId, tabKey) =>
              dispatchSidePanel((prev) => activateTabInPane(prev, paneId, tabKey))
            }
            onPinTab={(tabKey) => dispatchSidePanel((prev) => pinSideTab(prev, tabKey, true))}
            onCloseTab={(tabKey) => closeTabInScope(tabKey)}
            onNewTabInPane={(paneId) => openLauncherInPanel(paneId)}
            onSplitTab={handleSplitTab}
            onTabContextMenu={(e, tb, paneId) => tabMenu(e, tb, paneId)}
            onTabPointerDown={handleTabDragPointerDown}
            onResizeSplit={(splitId, ratio) =>
              dispatchSidePanel((prev) => resizeWorkbenchSplit(prev, splitId, ratio))
            }
            onResetSplitRatio={(splitId) =>
              dispatchSidePanel((prev) => resetWorkbenchSplitRatio(prev, splitId))
            }
            onDividerDragStateChange={setDividerDragging}
            shouldSuppressTabClick={shouldSuppressTabClick}
          />
        )}

        {/* Transparent iframe-safe drag shield while dragging a tab, outer grip, or internal split divider */}
        {(tabDragState || dividerDragging || dragging) && (
          <div
            data-testid="workbench-drag-shield"
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 55,
              backgroundColor: 'transparent',
            }}
          />
        )}

        {/* Unified Smooth-Morphing Drop Preview Overlay (left / right / top / bottom / center across panes or root) */}
        {tabDragState?.dropTarget?.kind === 'pane' && (
          <WorkbenchDropOverlay
            zone={tabDragState.dropTarget.zone}
            targetPaneId={tabDragState.dropTarget.targetPaneId}
            previewRect={tabDragState.dropTarget.previewRect}
            label={resolveWorkbenchDropLabel(
              lang,
              tabDragState.dropTarget.zone,
              tabDragState.dropTarget.targetPaneId,
            )}
          />
        )}
      </div>

      {/* Tab Bar Reorder Insertion Indicator */}
      {tabDragState?.dropTarget?.kind === 'reorder' && (
        <WorkbenchTabReorderIndicator
          targetPaneId={tabDragState.dropTarget.targetPaneId}
          insertIndex={tabDragState.dropTarget.insertIndex}
          left={tabDragState.dropTarget.indicatorRect.left}
          top={tabDragState.dropTarget.indicatorRect.top}
          height={tabDragState.dropTarget.indicatorRect.height}
        />
      )}

      {/* Floating Cursor Ghost Card while dragging a tab */}
      {tabDragState && (
        <WorkbenchDragGhost
          icon={renderTabIcon(tabDragState.tab.kind)}
          label={formatCompactTabLabel(tabDragState.tab)}
          x={tabDragState.x}
          y={tabDragState.y}
        />
      )}
    </div>
  );

  // Narrow viewport (< 700px): floating overlay drawer sheet with backdrop click-to-close
  if (layout.isOverlay) {
    if (!sidePanel.panelOpen) return null;
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 45,
          display: 'flex',
          justifyContent: 'flex-end',
        }}
      >
        <div
          onClick={() => dispatchSidePanel(closeSidePanel)}
          className="animate-fade-in"
          style={{
            position: 'absolute',
            inset: 0,
            backgroundColor: 'var(--scrim-soft)',
          }}
        />
        <div
          className="animate-fade-in"
          style={{
            position: 'relative',
            zIndex: 1,
            height: '100%',
            display: 'flex',
            alignItems: 'stretch',
          }}
        >
          {cardElement}
        </div>
      </div>
    );
  }

  // Inline split workbench (Medium & Wide viewports)
  const showGripVisual = gripHovered || dragging;
  const isTouchAdaptive = adaptiveLayout.isTouchAdaptive;

  return (
    <aside
      data-testid="split-workbench-aside"
      data-panel-open={sidePanel.panelOpen ? 'true' : 'false'}
      data-card-width={layout.cardWidth}
      aria-hidden={!sidePanel.panelOpen || undefined}
      className={`split-panel-transition ${dragging ? 'split-panel-dragging' : ''}`.trim()}
      style={{
        width: layout.renderedWidth,
        height: '100%',
        paddingLeft: sidePanel.panelOpen ? SPLIT_GRIP_OVERHANG : 0,
        position: 'relative',
        flexShrink: 0,
        overflow: sidePanel.panelOpen && isTouchAdaptive ? 'visible' : 'hidden',
        display: 'flex',
        justifyContent: 'flex-start',
        opacity: sidePanel.panelOpen ? 1 : 0,
        pointerEvents: sidePanel.panelOpen ? 'auto' : 'none',
      }}
    >
      {/* Centered Resize Grip (28px invisible touch hit target + 1px hairline on iPad) */}
      {sidePanel.panelOpen && (
        <div
          data-testid="split-workbench-resize-grip"
          className="panel-grip"
          onPointerDown={handleGripPointerDown}
          onDragStart={(e) => e.preventDefault()}
          onDoubleClick={handleGripDoubleClick}
          onMouseEnter={() => setGripHovered(true)}
          onMouseLeave={() => setGripHovered(false)}
          title={t(lang, 'resetPanelWidthTip')}
          style={{
            position: 'absolute',
            left: isTouchAdaptive ? SPLIT_GRIP_OVERHANG - IPAD_SPLIT_GRIP_TOUCH_HIT_PX / 2 : 0,
            top: 0,
            bottom: 0,
            width: isTouchAdaptive ? IPAD_SPLIT_GRIP_TOUCH_HIT_PX : 10,
            cursor: 'col-resize',
            touchAction: 'none',
            zIndex: 20,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {isTouchAdaptive ? (
            <div
              data-testid="split-workbench-resize-hairline"
              style={{
                width: 1,
                height: '100%',
                backgroundColor: dragging ? 'var(--accent)' : 'var(--border)',
                opacity: dragging ? 0.95 : showGripVisual ? 0.72 : 0.42,
                transition: 'opacity 120ms ease-out, background-color 120ms ease-out',
                pointerEvents: 'none',
              }}
            />
          ) : (
            <>
              {/* Soft accent vertical line avoiding 12px rounded corners */}
              <div
                style={{
                  position: 'absolute',
                  left: 4,
                  top: 12,
                  bottom: 12,
                  width: 2,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--accent)',
                  opacity: dragging ? 0.92 : showGripVisual ? 0.55 : 0,
                  transition: 'opacity 120ms ease-out',
                  pointerEvents: 'none',
                }}
              />
              {/* Centered 3x28px pill */}
              <div
                style={{
                  width: 3,
                  height: 28,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: dragging ? 'var(--accent)' : 'var(--muted)',
                  opacity: showGripVisual ? 1 : 0,
                  transition: 'opacity 120ms ease-out, background-color 120ms ease-out',
                  pointerEvents: 'none',
                }}
              />
            </>
          )}
        </div>
      )}

      {(sidePanel.panelOpen || (projectScopeKey && openedProject === projectScopeKey)) && cardElement}
    </aside>
  );
}
