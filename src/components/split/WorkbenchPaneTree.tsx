import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Columns2,
  Move,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Plus,
  Rows2,
  X,
} from 'lucide-react';
import {
  createRafCoalescer,
  IPAD_SPLIT_GRIP_TOUCH_HIT_PX,
  t,
  type Lang,
  type SideTab,
  type WorkbenchDropZone,
  type WorkbenchLeafPane,
  type WorkbenchPaneNode,
  type WorkbenchSplitDirection,
} from '../../domain';
import { registerOverlayBlocker } from '../ui/OverlayRegistry';

export interface WorkbenchOverlayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface WorkbenchPaneDropTarget {
  kind: 'pane';
  targetPaneId: string | 'root';
  zone: WorkbenchDropZone;
  previewRect?: WorkbenchOverlayRect;
}

export interface WorkbenchTabReorderTarget {
  kind: 'reorder';
  targetPaneId: string;
  insertIndex: number;
  indicatorRect: {
    left: number;
    top: number;
    height: number;
  };
}

export type WorkbenchDropTarget = WorkbenchPaneDropTarget | WorkbenchTabReorderTarget;

export function resolveWorkbenchDropLabel(
  lang: Lang,
  zone: WorkbenchDropZone,
  targetPaneId: string | 'root',
): string {
  switch (zone) {
    case 'left':
      return t(lang, 'workbenchDropSplitLeft');
    case 'right':
      return t(lang, 'workbenchDropSplitRight');
    case 'top':
      return t(lang, 'workbenchDropSplitTop');
    case 'bottom':
      return t(lang, 'workbenchDropSplitBottom');
    case 'center':
    default:
      return targetPaneId === 'root'
        ? t(lang, 'workbenchDropMoveHere')
        : t(lang, 'workbenchDropMoveToPane');
  }
}

function renderDropZoneIcon(zone: WorkbenchDropZone) {
  switch (zone) {
    case 'left':
      return <PanelLeft size={13} style={{ flexShrink: 0 }} />;
    case 'right':
      return <PanelRight size={13} style={{ flexShrink: 0 }} />;
    case 'top':
      return <PanelTop size={13} style={{ flexShrink: 0 }} />;
    case 'bottom':
      return <PanelBottom size={13} style={{ flexShrink: 0 }} />;
    case 'center':
    default:
      return <Move size={13} style={{ flexShrink: 0 }} />;
  }
}

export interface WorkbenchDragGhostProps {
  label: string;
  icon?: React.ReactNode;
  x: number;
  y: number;
}

export function WorkbenchDragGhost({ label, icon, x, y }: WorkbenchDragGhostProps) {
  const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const nearRightEdge = x > viewportW - 200;
  return (
    <div
      data-testid="workbench-drag-ghost"
      className="workbench-drag-ghost"
      style={{
        position: 'fixed',
        left: x,
        top: y,
        transform: nearRightEdge ? 'translate(calc(-100% - 10px), 10px)' : 'translate(12px, 12px)',
        pointerEvents: 'none',
        zIndex: 130,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '6px 12px',
        borderRadius: 'var(--radius-lg)',
        backgroundColor: 'var(--raised)',
        border: '1px solid color-mix(in srgb, var(--accent) 48%, var(--border))',
        boxShadow: 'var(--shadow-float)',
        color: 'var(--foreground)',
        fontSize: 12.5,
        fontWeight: 600,
        lineHeight: '18px',
        whiteSpace: 'nowrap',
        maxWidth: 210,
      }}
    >
      {icon ? (
        <span
          aria-hidden="true"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            color: 'var(--accent)',
            flexShrink: 0,
          }}
        >
          {icon}
        </span>
      ) : null}
      <span
        style={{
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {label}
      </span>
    </div>
  );
}

function dropOverlayPositionStyle(
  zone: WorkbenchDropZone,
  previewRect?: WorkbenchOverlayRect,
): React.CSSProperties {
  if (previewRect) {
    return {
      left: previewRect.left,
      top: previewRect.top,
      width: previewRect.width,
      height: previewRect.height,
    };
  }
  const inset = 6;
  switch (zone) {
    case 'left':
      return { left: inset, top: inset, width: 'calc(50% - 9px)', height: 'calc(100% - 12px)' };
    case 'right':
      return { left: 'calc(50% + 3px)', top: inset, width: 'calc(50% - 9px)', height: 'calc(100% - 12px)' };
    case 'top':
      return { left: inset, top: inset, width: 'calc(100% - 12px)', height: 'calc(50% - 9px)' };
    case 'bottom':
      return { left: inset, top: 'calc(50% + 3px)', width: 'calc(100% - 12px)', height: 'calc(50% - 9px)' };
    case 'center':
    default:
      return { left: inset, top: inset, width: 'calc(100% - 12px)', height: 'calc(100% - 12px)' };
  }
}

export interface WorkbenchDropOverlayProps {
  zone: WorkbenchDropZone;
  targetPaneId: string | 'root';
  label: string;
  previewRect?: WorkbenchOverlayRect;
}

export function WorkbenchDropOverlay({
  zone,
  targetPaneId,
  label,
  previewRect,
}: WorkbenchDropOverlayProps) {
  return (
    <div
      data-testid="workbench-drop-overlay"
      data-drop-target={targetPaneId}
      data-drop-zone={zone}
      data-workbench-overlay-blocker="true"
      className="workbench-drop-overlay"
      style={{
        position: 'absolute',
        ...dropOverlayPositionStyle(zone, previewRect),
        zIndex: 70,
        pointerEvents: 'none',
        borderRadius: 'var(--radius-card)',
        border: '2px solid color-mix(in srgb, var(--accent) 84%, transparent)',
        backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)',
        backdropFilter: 'blur(3px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxShadow:
          'inset 0 0 0 1px color-mix(in srgb, var(--accent) 22%, transparent), var(--shadow-float)',
        transition:
          'left 140ms var(--ease-craft), top 140ms var(--ease-craft), width 140ms var(--ease-craft), height 140ms var(--ease-craft), opacity 120ms var(--ease-craft)',
      }}
    >
      <span
        data-testid="workbench-drop-overlay-pill"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '7px 14px',
          borderRadius: 'var(--radius-pill)',
          backgroundColor: 'var(--accent)',
          color: 'var(--accent-fg)',
          fontSize: 12.5,
          fontWeight: 600,
          lineHeight: '18px',
          letterSpacing: '-0.005em',
          boxShadow: 'var(--shadow-float)',
          whiteSpace: 'nowrap',
        }}
      >
        {renderDropZoneIcon(zone)}
        <span>{label}</span>
      </span>
    </div>
  );
}

export interface WorkbenchTabReorderIndicatorProps {
  targetPaneId: string;
  insertIndex: number;
  left: number;
  top: number;
  height: number;
}

export function WorkbenchTabReorderIndicator({
  targetPaneId,
  insertIndex,
  left,
  top,
  height,
}: WorkbenchTabReorderIndicatorProps) {
  return (
    <div
      data-testid="workbench-tab-reorder-indicator"
      data-target-pane={targetPaneId}
      data-insert-index={insertIndex}
      style={{
        position: 'absolute',
        left: Math.max(2, Math.round(left) - 1),
        top: Math.round(top),
        width: 2,
        height: Math.max(18, Math.round(height)),
        borderRadius: 'var(--radius-pill)',
        backgroundColor: 'var(--accent)',
        boxShadow: '0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent)',
        pointerEvents: 'none',
        zIndex: 80,
        transition: 'left 90ms var(--ease-craft), top 90ms var(--ease-craft)',
      }}
    />
  );
}

interface WorkbenchSplitDividerProps {
  splitId: string;
  direction: WorkbenchSplitDirection;
  ratio: number;
  lang: Lang;
  isTouchAdaptive?: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onResize: (splitId: string, ratio: number) => void;
  onReset: (splitId: string) => void;
  onDragStateChange: (dragging: boolean) => void;
}

function WorkbenchSplitDivider({
  splitId,
  direction,
  ratio,
  lang,
  isTouchAdaptive = false,
  containerRef,
  onResize,
  onReset,
  onDragStateChange,
}: WorkbenchSplitDividerProps) {
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const activeCleanupRef = useRef<(() => void) | null>(null);
  const isHorizontal = direction === 'horizontal';

  useEffect(() => {
    return () => {
      activeCleanupRef.current?.();
      activeCleanupRef.current = null;
    };
  }, []);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.detail >= 2) {
        onReset(splitId);
        return;
      }

      activeCleanupRef.current?.();

      const dividerEl = e.currentTarget;
      const pointerId = e.pointerId;
      const container = containerRef.current;
      const rect = container?.getBoundingClientRect();
      const totalSize = rect ? (isHorizontal ? rect.width : rect.height) : 0;
      const startPos = isHorizontal ? e.clientX : e.clientY;
      const startRatio = ratio;

      try {
        if (typeof pointerId === 'number' && typeof dividerEl.setPointerCapture === 'function') {
          dividerEl.setPointerCapture(pointerId);
        }
      } catch {
        // Ignore capture errors in synthetic test environments
      }

      const releaseBlocker = registerOverlayBlocker(`split-workbench-divider-${splitId}`);
      setDragging(true);
      onDragStateChange(true);
      const bodyStyle = document.body.style as CSSStyleDeclaration & { webkitUserSelect?: string };
      const prevCursor = bodyStyle.cursor;
      const prevUserSelect = bodyStyle.userSelect;
      const prevWebkitUserSelect = bodyStyle.webkitUserSelect ?? '';
      bodyStyle.cursor = isHorizontal ? 'col-resize' : 'row-resize';
      bodyStyle.userSelect = 'none';
      bodyStyle.webkitUserSelect = 'none';

      const ratioCoalescer = createRafCoalescer<number>((nextRatio) => {
        onResize(splitId, nextRatio);
      });

      let cleaned = false;
      const cleanup = (flushPending = false) => {
        if (cleaned) return;
        cleaned = true;
        activeCleanupRef.current = null;
        if (flushPending) {
          ratioCoalescer.flush();
        } else {
          ratioCoalescer.cancel();
        }
        try {
          if (
            typeof pointerId === 'number' &&
            typeof dividerEl.releasePointerCapture === 'function' &&
            dividerEl.hasPointerCapture?.(pointerId)
          ) {
            dividerEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release errors
        }
        releaseBlocker();
        setDragging(false);
        onDragStateChange(false);
        bodyStyle.cursor = prevCursor;
        bodyStyle.userSelect = prevUserSelect;
        bodyStyle.webkitUserSelect = prevWebkitUserSelect;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
      };

      const onMove = (ev: PointerEvent) => {
        if (typeof pointerId === 'number' && typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) {
          return;
        }
        const curRect = containerRef.current?.getBoundingClientRect();
        const span = curRect ? (isHorizontal ? curRect.width : curRect.height) : totalSize;
        if (!span || span <= 0) return;
        const delta = (isHorizontal ? ev.clientX : ev.clientY) - startPos;
        ratioCoalescer.schedule(startRatio + delta / span);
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

      activeCleanupRef.current = () => cleanup(false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
    },
    [containerRef, isHorizontal, onDragStateChange, onReset, onResize, ratio, splitId],
  );

  const active = hovered || dragging;

  return (
    <div
      data-testid={`workbench-divider-${splitId}`}
      data-direction={direction}
      role="separator"
      aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
      title={t(lang, 'workbenchResizePaneTip')}
      onPointerDown={handlePointerDown}
      onDragStart={(e) => e.preventDefault()}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onReset(splitId);
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        position: 'relative',
        flexShrink: 0,
        width: isHorizontal ? 1 : '100%',
        height: isHorizontal ? '100%' : 1,
        backgroundColor: active ? 'var(--accent)' : 'var(--border-subtle)',
        cursor: isHorizontal ? 'col-resize' : 'row-resize',
        touchAction: 'none',
        zIndex: 15,
        transition: dragging ? 'none' : 'background-color 120ms ease-out',
      }}
    >
      {/* Expanded invisible hit target centered on the 1px divider (28px on iPad touch, 9px on desktop) */}
      <div
        className="panel-grip"
        style={{
          position: 'absolute',
          ...(isHorizontal
            ? {
                top: 0,
                bottom: 0,
                left: isTouchAdaptive ? -(IPAD_SPLIT_GRIP_TOUCH_HIT_PX / 2) : -4,
                width: isTouchAdaptive ? IPAD_SPLIT_GRIP_TOUCH_HIT_PX : 9,
              }
            : {
                left: 0,
                right: 0,
                top: isTouchAdaptive ? -(IPAD_SPLIT_GRIP_TOUCH_HIT_PX / 2) : -4,
                height: isTouchAdaptive ? IPAD_SPLIT_GRIP_TOUCH_HIT_PX : 9,
              }),
          cursor: isHorizontal ? 'col-resize' : 'row-resize',
          touchAction: 'none',
        }}
      />
    </div>
  );
}

export interface WorkbenchPaneTreeProps {
  node: WorkbenchPaneNode;
  tabsByKey: Map<string, SideTab>;
  focusedPaneId: string;
  isSplit: boolean;
  canSplitMore: boolean;
  availableWidth: number;
  lang: Lang;
  isTouchAdaptive?: boolean;
  dropTarget: WorkbenchDropTarget | null;
  draggingTabKey: string | null;
  renderTabIcon: (kind: SideTab['kind']) => React.ReactNode;
  formatTabLabel: (tab: SideTab) => string;
  renderTabBody: (
    tab: SideTab,
    paneId: string,
    isFocused: boolean,
    paneWidth: number,
  ) => React.ReactNode;
  onFocusPane: (paneId: string) => void;
  onActivateTab: (paneId: string, tabKey: string) => void;
  onPinTab: (tabKey: string) => void;
  onCloseTab: (tabKey: string) => void;
  onNewTabInPane: (paneId: string) => void;
  onSplitTab: (tabKey: string, direction: WorkbenchSplitDirection) => void;
  onTabContextMenu: (e: React.MouseEvent<HTMLElement>, tab: SideTab, paneId: string) => void;
  onTabPointerDown: (e: React.PointerEvent<HTMLElement>, tab: SideTab, paneId: string) => void;
  onResizeSplit: (splitId: string, ratio: number) => void;
  onResetSplitRatio: (splitId: string) => void;
  onDividerDragStateChange: (dragging: boolean) => void;
  shouldSuppressTabClick: () => boolean;
}

interface WorkbenchLeafViewProps {
  leaf: WorkbenchLeafPane;
  tabsByKey: Map<string, SideTab>;
  isFocused: boolean;
  isSplit: boolean;
  canSplitMore: boolean;
  estimatedWidth: number;
  lang: Lang;
  draggingTabKey: string | null;
  renderTabIcon: (kind: SideTab['kind']) => React.ReactNode;
  formatTabLabel: (tab: SideTab) => string;
  renderTabBody: (
    tab: SideTab,
    paneId: string,
    isFocused: boolean,
    paneWidth: number,
  ) => React.ReactNode;
  onFocusPane: (paneId: string) => void;
  onActivateTab: (paneId: string, tabKey: string) => void;
  onPinTab: (tabKey: string) => void;
  onCloseTab: (tabKey: string) => void;
  onNewTabInPane: (paneId: string) => void;
  onSplitTab: (tabKey: string, direction: WorkbenchSplitDirection) => void;
  onTabContextMenu: (e: React.MouseEvent<HTMLElement>, tab: SideTab, paneId: string) => void;
  onTabPointerDown: (e: React.PointerEvent<HTMLElement>, tab: SideTab, paneId: string) => void;
  shouldSuppressTabClick: () => boolean;
}

function WorkbenchLeafView({
  leaf,
  tabsByKey,
  isFocused,
  isSplit,
  canSplitMore,
  estimatedWidth,
  lang,
  draggingTabKey,
  renderTabIcon,
  formatTabLabel,
  renderTabBody,
  onFocusPane,
  onActivateTab,
  onPinTab,
  onCloseTab,
  onNewTabInPane,
  onSplitTab,
  onTabContextMenu,
  onTabPointerDown,
  shouldSuppressTabClick,
}: WorkbenchLeafViewProps) {
  const leafRef = useRef<HTMLDivElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(0);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  useEffect(() => {
    const el = leafRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    if (el.clientWidth > 0) setMeasuredWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.round(entry.contentRect?.width || el.clientWidth);
        if (w > 0) setMeasuredWidth(w);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const paneTabs: SideTab[] = [];
  for (const key of leaf.tabKeys) {
    const tb = tabsByKey.get(key);
    if (tb) paneTabs.push(tb);
  }
  const activeTab =
    (leaf.activeTabKey ? tabsByKey.get(leaf.activeTabKey) : null) ??
    paneTabs[paneTabs.length - 1] ??
    null;

  const effectiveWidth = measuredWidth > 0 ? measuredWidth : Math.max(220, Math.round(estimatedWidth));

  return (
    <div
      ref={leafRef}
      data-testid={`workbench-pane-${leaf.id}`}
      data-workbench-pane-id={leaf.id}
      data-focused={isFocused ? 'true' : 'false'}
      onPointerDownCapture={() => {
        if (!isFocused) onFocusPane(leaf.id);
      }}
      onMouseDownCapture={() => {
        if (!isFocused) onFocusPane(leaf.id);
      }}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
        overflow: 'hidden',
        backgroundColor: 'var(--background)',
      }}
    >
      {/* Per-pane tab bar rendered when workbench is split into 2+ panes */}
      {isSplit && (
        <div
          data-testid={`workbench-pane-header-${leaf.id}`}
          style={{
            height: 36,
            minHeight: 36,
            padding: '0 6px 0 8px',
            borderBottom: '1px solid var(--border-subtle)',
            boxShadow: isFocused ? 'inset 0 2px 0 0 var(--accent)' : 'none',
            backgroundColor: isFocused ? 'var(--background)' : 'var(--tonal-tab-bar)',
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            flexShrink: 0,
          }}
        >
          <div
            ref={stripRef}
            data-workbench-tab-strip={leaf.id}
            onWheel={(e) => {
              const strip = stripRef.current;
              if (strip && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                strip.scrollLeft += e.deltaY;
              }
            }}
            className="scrollbar-hidden"
            style={{
              flex: 1,
              minWidth: 0,
              height: 28,
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              overflowX: 'auto',
              overflowY: 'hidden',
            }}
          >
            {paneTabs.map((tab, tabIndex) => {
              const isTabActive = activeTab?.key === tab.key;
              const isHovered = hoveredKey === tab.key;
              const isDraggingThis = draggingTabKey === tab.key;
              const compactLabel = formatTabLabel(tab);

              return (
                <div
                  key={tab.key}
                  data-testid={`workbench-tab-${tab.key}`}
                  data-pane-id={leaf.id}
                  data-workbench-tab-key={tab.key}
                  data-workbench-tab-index={tabIndex}
                  role="tab"
                  aria-selected={isTabActive}
                  draggable={false}
                  onDragStart={(e) => e.preventDefault()}
                  onPointerDown={(e) => onTabPointerDown(e, tab, leaf.id)}
                  onClick={() => {
                    if (shouldSuppressTabClick()) return;
                    onActivateTab(leaf.id, tab.key);
                  }}
                  onDoubleClick={() => {
                    if (!tab.pinned) onPinTab(tab.key);
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      e.stopPropagation();
                      onCloseTab(tab.key);
                    }
                  }}
                  onContextMenu={(e) => onTabContextMenu(e, tab, leaf.id)}
                  onMouseEnter={() => setHoveredKey(tab.key)}
                  onMouseLeave={() => setHoveredKey((cur) => (cur === tab.key ? null : cur))}
                  title={
                    tab.dirty
                      ? t(lang, 'sideTabDirtyHint', tab.title)
                      : !tab.pinned
                        ? `${tab.title} (${lang === 'zh' ? '双击固定标签页' : 'Double-click to pin'})`
                        : tab.title
                  }
                  className="transition-craft"
                  style={{
                    height: 24,
                    maxWidth: 144,
                    padding: '0 4px 0 7px',
                    borderRadius: 'var(--radius-md)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    cursor: isDraggingThis ? 'grabbing' : 'grab',
                    touchAction: 'none',
                    flexShrink: 0,
                    opacity: isDraggingThis ? 0.38 : 1,
                    backgroundColor: isTabActive
                      ? 'var(--surface)'
                      : isHovered
                        ? 'var(--hover)'
                        : 'transparent',
                    border: isTabActive ? '1px solid var(--border)' : '1px solid transparent',
                    color:
                      isTabActive && isFocused
                        ? 'var(--foreground)'
                        : isTabActive || isHovered
                          ? 'var(--foreground)'
                          : 'var(--muted)',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}>
                    {renderTabIcon(tab.kind)}
                  </span>
                  <span
                    style={{
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: 11.5,
                      fontWeight: isTabActive ? 600 : 500,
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
                      onCloseTab(tab.key);
                    }}
                    title={
                      tab.dirty && !isHovered
                        ? t(lang, 'sideTabDirtyHint', tab.title)
                        : t(lang, 'sideTabClose')
                    }
                    style={{
                      width: 14,
                      height: 14,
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
                      <X size={10} />
                    )}
                  </button>
                </div>
              );
            })}

            {/* Per-pane '+' New Tab button */}
            <button
              type="button"
              data-testid={isFocused ? 'split-new-tab-btn' : `pane-new-tab-btn-${leaf.id}`}
              data-pane-new-tab={leaf.id}
              onClick={() => onNewTabInPane(leaf.id)}
              title={t(lang, 'sideTabNew')}
              aria-label={t(lang, 'sideTabNew')}
              className="transition-craft"
              style={{
                width: 22,
                height: 22,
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
              <Plus size={13} />
            </button>
          </div>

          {/* Per-pane quick split triggers when pane cap allows */}
          {canSplitMore && activeTab && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 1, flexShrink: 0 }}>
              <button
                type="button"
                data-testid={`pane-split-right-${leaf.id}`}
                onClick={() => onSplitTab(activeTab.key, 'horizontal')}
                title={t(lang, 'workbenchSplitRight')}
                aria-label={t(lang, 'workbenchSplitRight')}
                className="transition-craft"
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 'var(--radius-sm)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--dim)',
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
                <Columns2 size={12} />
              </button>
              <button
                type="button"
                data-testid={`pane-split-down-${leaf.id}`}
                onClick={() => onSplitTab(activeTab.key, 'vertical')}
                title={t(lang, 'workbenchSplitDown')}
                aria-label={t(lang, 'workbenchSplitDown')}
                className="transition-craft"
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 'var(--radius-sm)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--dim)',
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
                <Rows2 size={12} />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Pane Active Tab Content */}
      <div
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
        {activeTab ? renderTabBody(activeTab, leaf.id, isFocused, effectiveWidth) : null}
      </div>
    </div>
  );
}

export function WorkbenchPaneTree(props: WorkbenchPaneTreeProps) {
  const { node, availableWidth } = props;
  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  if (node.type === 'leaf') {
    return (
      <WorkbenchLeafView
        leaf={node}
        tabsByKey={props.tabsByKey}
        isFocused={props.focusedPaneId === node.id}
        isSplit={props.isSplit}
        canSplitMore={props.canSplitMore}
        estimatedWidth={availableWidth}
        lang={props.lang}
        draggingTabKey={props.draggingTabKey}
        renderTabIcon={props.renderTabIcon}
        formatTabLabel={props.formatTabLabel}
        renderTabBody={props.renderTabBody}
        onFocusPane={props.onFocusPane}
        onActivateTab={props.onActivateTab}
        onPinTab={props.onPinTab}
        onCloseTab={props.onCloseTab}
        onNewTabInPane={props.onNewTabInPane}
        onSplitTab={props.onSplitTab}
        onTabContextMenu={props.onTabContextMenu}
        onTabPointerDown={props.onTabPointerDown}
        shouldSuppressTabClick={props.shouldSuppressTabClick}
      />
    );
  }

  const isHorizontal = node.direction === 'horizontal';
  const firstWidth = isHorizontal ? Math.round(availableWidth * node.ratio) : availableWidth;
  const secondWidth = isHorizontal ? Math.max(0, availableWidth - firstWidth) : availableWidth;

  return (
    <div
      ref={splitContainerRef}
      data-testid={`workbench-split-${node.id}`}
      data-direction={node.direction}
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: isHorizontal ? 'row' : 'column',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          flex: `${node.ratio} 1 0%`,
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          overflow: 'hidden',
        }}
      >
        <WorkbenchPaneTree {...props} node={node.first} availableWidth={firstWidth} />
      </div>

      <WorkbenchSplitDivider
        splitId={node.id}
        direction={node.direction}
        ratio={node.ratio}
        lang={props.lang}
        isTouchAdaptive={props.isTouchAdaptive}
        containerRef={splitContainerRef}
        onResize={props.onResizeSplit}
        onReset={props.onResetSplitRatio}
        onDragStateChange={props.onDividerDragStateChange}
      />

      <div
        style={{
          flex: `${1 - node.ratio} 1 0%`,
          minWidth: 0,
          minHeight: 0,
          display: 'flex',
          overflow: 'hidden',
        }}
      >
        <WorkbenchPaneTree {...props} node={node.second} availableWidth={secondWidth} />
      </div>
    </div>
  );
}
