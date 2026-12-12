import { SPLIT_MAIN_MIN_PX } from './splitPanel';

/**
 * Adaptive layout breakpoints & pane geometry for iPhone / iPad / Stage Manager / Desktop.
 *
 * Viewport tiers (for iOS / iPadOS / Android touch platforms):
 * - `< 900px` wide OR `< 540px` tall (e.g., iPhone 393×852, iPhone Pro Max landscape 932×430,
 *   iPad mini portrait 744×1133, iPad Slide Over) -> `mobile` (`MobileShell`, single-column)
 * - `900–1279px` wide & `>= 540px` tall (e.g., iPad mini landscape 1133×744, iPad Air/11"
 *   landscape 1180×820, iPad Pro 12.9" portrait 1024×1366, Stage Manager split) -> `tablet-compact`
 *   (`WorkspaceShell` 2-pane: compact left sidebar 236px + main conversation; opening the right
 *   workbench auto-collapses the inline left sidebar so the conversation stays `>= 460px`, while
 *   the left sidebar remains accessible on demand as a slide-over drawer)
 * - `>= 1280px` wide & `>= 540px` tall (e.g., iPad Pro 12.9"/13" landscape 1366×1024, external
 *   display) -> `tablet-wide` (`WorkspaceShell` 3-pane: left sidebar + conversation + right
 *   workbench coexist simultaneously, both sides collapsible & touch-resizable)
 * - Non-mobile desktop platforms -> `desktop` (standard desktop `WorkspaceShell`)
 */

export const ADAPTIVE_TABLET_MIN_WIDTH = 900;
export const ADAPTIVE_TABLET_MIN_HEIGHT = 540;
export const ADAPTIVE_WIDE_MIN_WIDTH = 1280;

export const TABLET_COMPACT_SIDEBAR_WIDTH = 236;
export const TABLET_COMPACT_DRAWER_WIDTH = 244;
export const TABLET_WIDE_SIDEBAR_DEFAULT_WIDTH = 248;
export const DESKTOP_SIDEBAR_DEFAULT_WIDTH = 268;

export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 340;
export const SIDEBAR_WIDTH_STORAGE_KEY = 'dudu.sidebarWidth';

export const TABLET_COMPACT_MAIN_MIN_PX = 460;
export const TABLET_WIDE_MAIN_MIN_PX = 460;

export type AdaptiveLayoutMode = 'mobile' | 'tablet-compact' | 'tablet-wide' | 'desktop';
export type AdaptiveShellKind = 'mobile' | 'workspace';

export interface AdaptiveLayoutInput {
  viewportWidth: number;
  viewportHeight: number;
  isMobilePlatform: boolean;
  /**
   * On mobile/iPad platforms (which always run in remote gateway mode), keep `MobileShell`
   * until at least one remote host is paired (or while a pairing deep link is active).
   * Defaults to `true` when omitted so pure viewport checks remain ergonomic.
   */
  hasPairedHost?: boolean;
}

export interface AdaptiveLayoutState {
  mode: AdaptiveLayoutMode;
  shell: AdaptiveShellKind;
  viewportWidth: number;
  viewportHeight: number;
  isTouchAdaptive: boolean;
  allowThreeColumns: boolean;
  autoCollapseSidebarOnRightOpen: boolean;
  sidebarResizable: boolean;
  defaultSidebarWidth: number;
  collapsedSidebarWidth: number;
  drawerSidebarWidth: number;
  minMainWidthPx: number;
}

export interface AdaptiveSidebarCoordinationState {
  /** Whether the inline left sidebar is currently collapsed. */
  sidebarCollapsed: boolean;
  /** Whether the temporary left slide-over drawer is open (used in `tablet-compact` when right panel is open). */
  sidebarDrawerOpen: boolean;
  /** True when the inline sidebar was auto-collapsed by opening the right workbench (not manually collapsed). */
  sidebarAutoCollapsedByRight: boolean;
}

function clampNum(value: number, min: number, max: number): number {
  if (max < min) return max;
  return Math.max(min, Math.min(value, max));
}

export function resolveAdaptiveLayout(input: AdaptiveLayoutInput): AdaptiveLayoutState {
  const width =
    Number.isFinite(input.viewportWidth) && input.viewportWidth > 0
      ? Math.round(input.viewportWidth)
      : 1280;
  const height =
    Number.isFinite(input.viewportHeight) && input.viewportHeight > 0
      ? Math.round(input.viewportHeight)
      : 800;
  const isMobile = Boolean(input.isMobilePlatform);
  const hasPairedHost = input.hasPairedHost !== false;

  if (!isMobile) {
    return {
      mode: 'desktop',
      shell: 'workspace',
      viewportWidth: width,
      viewportHeight: height,
      isTouchAdaptive: false,
      allowThreeColumns: true,
      autoCollapseSidebarOnRightOpen: false,
      sidebarResizable: true,
      defaultSidebarWidth: DESKTOP_SIDEBAR_DEFAULT_WIDTH,
      collapsedSidebarWidth: 52,
      drawerSidebarWidth: DESKTOP_SIDEBAR_DEFAULT_WIDTH,
      minMainWidthPx: SPLIT_MAIN_MIN_PX,
    };
  }

  if (
    !hasPairedHost ||
    width < ADAPTIVE_TABLET_MIN_WIDTH ||
    height < ADAPTIVE_TABLET_MIN_HEIGHT
  ) {
    return {
      mode: 'mobile',
      shell: 'mobile',
      viewportWidth: width,
      viewportHeight: height,
      isTouchAdaptive: true,
      allowThreeColumns: false,
      autoCollapseSidebarOnRightOpen: false,
      sidebarResizable: false,
      defaultSidebarWidth: TABLET_COMPACT_SIDEBAR_WIDTH,
      collapsedSidebarWidth: 0,
      drawerSidebarWidth: TABLET_COMPACT_DRAWER_WIDTH,
      minMainWidthPx: SPLIT_MAIN_MIN_PX,
    };
  }

  if (width < ADAPTIVE_WIDE_MIN_WIDTH) {
    return {
      mode: 'tablet-compact',
      shell: 'workspace',
      viewportWidth: width,
      viewportHeight: height,
      isTouchAdaptive: true,
      allowThreeColumns: false,
      autoCollapseSidebarOnRightOpen: true,
      sidebarResizable: false,
      defaultSidebarWidth: TABLET_COMPACT_SIDEBAR_WIDTH,
      collapsedSidebarWidth: 0,
      drawerSidebarWidth: TABLET_COMPACT_DRAWER_WIDTH,
      minMainWidthPx: TABLET_COMPACT_MAIN_MIN_PX,
    };
  }

  return {
    mode: 'tablet-wide',
    shell: 'workspace',
    viewportWidth: width,
    viewportHeight: height,
    isTouchAdaptive: true,
    allowThreeColumns: true,
    autoCollapseSidebarOnRightOpen: false,
    sidebarResizable: true,
    defaultSidebarWidth: TABLET_WIDE_SIDEBAR_DEFAULT_WIDTH,
    collapsedSidebarWidth: 0,
    drawerSidebarWidth: TABLET_WIDE_SIDEBAR_DEFAULT_WIDTH,
    minMainWidthPx: TABLET_WIDE_MAIN_MIN_PX,
  };
}

export function clampSidebarWidth(widthPx: number, mode: AdaptiveLayoutMode): number {
  const n = Number(widthPx);
  if (!Number.isFinite(n) || n <= 0) {
    return resolveSidebarWidth(mode, null);
  }
  if (mode === 'tablet-compact') {
    return clampNum(Math.round(n), 224, 244);
  }
  return clampNum(Math.round(n), SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
}

export function resolveSidebarWidth(
  mode: AdaptiveLayoutMode,
  savedWidthPx?: number | null,
): number {
  if (mode === 'tablet-compact') {
    return TABLET_COMPACT_SIDEBAR_WIDTH;
  }
  if (mode === 'mobile') {
    return TABLET_COMPACT_SIDEBAR_WIDTH;
  }
  if (savedWidthPx != null && Number.isFinite(savedWidthPx) && savedWidthPx > 0) {
    return clampSidebarWidth(savedWidthPx, mode);
  }
  return mode === 'tablet-wide'
    ? TABLET_WIDE_SIDEBAR_DEFAULT_WIDTH
    : DESKTOP_SIDEBAR_DEFAULT_WIDTH;
}

export function readStoredSidebarWidth(
  storage?: Pick<Storage, 'getItem'> | null,
): number | null {
  try {
    const store = storage === undefined ? localStorage : storage;
    const raw = store?.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return clampNum(Math.round(parsed), SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
  } catch {
    return null;
  }
}

export function saveStoredSidebarWidth(
  widthPx: number | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null,
): number | null {
  try {
    const store = storage === undefined ? localStorage : storage;
    if (widthPx == null || !Number.isFinite(widthPx) || widthPx <= 0) {
      store?.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
      return null;
    }
    const clamped = clampNum(Math.round(widthPx), SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
    store?.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
    return clamped;
  } catch {
    if (widthPx == null || !Number.isFinite(widthPx) || widthPx <= 0) return null;
    return clampNum(Math.round(widthPx), SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH);
  }
}

/**
 * Reconciles left sidebar & slide-over drawer state whenever the adaptive layout mode
 * or right workbench open state changes.
 *
 * Key guarantees:
 * - In `tablet-compact` (900–1279px): opening the right workbench automatically collapses
 *   the inline left sidebar (`sidebarAutoCollapsedByRight = true`) so the central conversation
 *   never gets squeezed into a narrow strip.
 * - Closing the right workbench in `tablet-compact` restores the inline left sidebar ONLY IF
 *   it was auto-collapsed (respecting explicit user collapse).
 * - Expanding from `tablet-compact` to `tablet-wide` (>= 1280px) dismisses any slide-over
 *   drawer and restores an auto-collapsed sidebar so all three columns coexist.
 */
export function reconcileAdaptiveSidebar(
  prev: AdaptiveSidebarCoordinationState,
  next: {
    mode: AdaptiveLayoutMode;
    rightWorkbenchOpen: boolean;
  },
): AdaptiveSidebarCoordinationState {
  const { mode, rightWorkbenchOpen } = next;

  if (mode === 'tablet-compact') {
    if (rightWorkbenchOpen) {
      if (!prev.sidebarCollapsed) {
        return {
          sidebarCollapsed: true,
          sidebarDrawerOpen: false,
          sidebarAutoCollapsedByRight: true,
        };
      }
      return prev;
    }

    // Right workbench closed in `tablet-compact`
    if (prev.sidebarAutoCollapsedByRight) {
      return {
        sidebarCollapsed: false,
        sidebarDrawerOpen: false,
        sidebarAutoCollapsedByRight: false,
      };
    }
    if (prev.sidebarDrawerOpen) {
      return {
        ...prev,
        sidebarDrawerOpen: false,
      };
    }
    return prev;
  }

  // `tablet-wide` or `desktop` (3 columns allowed) or `mobile`
  if (prev.sidebarDrawerOpen || prev.sidebarAutoCollapsedByRight) {
    return {
      sidebarCollapsed: prev.sidebarAutoCollapsedByRight ? false : prev.sidebarCollapsed,
      sidebarDrawerOpen: false,
      sidebarAutoCollapsedByRight: false,
    };
  }
  return prev;
}

/**
 * Whether opening the left sidebar must close the right workbench first.
 *
 * `tablet-compact` cannot fit sidebar + conversation + workbench side by side, so the two
 * side columns are mutually exclusive there: opening the right one auto-collapses the left
 * (see `reconcileAdaptiveSidebar`) and opening the left one closes the right. This replaces
 * the old slide-over drawer that dimmed the still-open workbench underneath.
 */
export function shouldCloseRightWorkbenchOnLeftOpen(ctx: {
  mode: AdaptiveLayoutMode;
  rightWorkbenchOpen: boolean;
}): boolean {
  return ctx.mode === 'tablet-compact' && ctx.rightWorkbenchOpen;
}

/**
 * Handles tapping the left sidebar toggle button (`PanelLeft` / `⌘B` / collapse icon).
 *
 * - In `tablet-compact` while the right workbench is open: expands the inline left sidebar
 *   (the caller closes the right workbench, see `shouldCloseRightWorkbenchOnLeftOpen`) and
 *   dismisses any leftover slide-over drawer.
 * - Otherwise: toggles the inline left sidebar and clears auto-collapse tracking.
 */
export function toggleAdaptiveSidebar(
  prev: AdaptiveSidebarCoordinationState,
  ctx: {
    mode: AdaptiveLayoutMode;
    rightWorkbenchOpen: boolean;
  },
): AdaptiveSidebarCoordinationState {
  if (shouldCloseRightWorkbenchOnLeftOpen(ctx)) {
    return {
      sidebarCollapsed: false,
      sidebarDrawerOpen: false,
      sidebarAutoCollapsedByRight: false,
    };
  }

  return {
    sidebarCollapsed: !prev.sidebarCollapsed,
    sidebarDrawerOpen: false,
    sidebarAutoCollapsedByRight: false,
  };
}

export function dismissAdaptiveSidebarDrawer(
  prev: AdaptiveSidebarCoordinationState,
): AdaptiveSidebarCoordinationState {
  if (!prev.sidebarDrawerOpen) return prev;
  return {
    ...prev,
    sidebarDrawerOpen: false,
  };
}
