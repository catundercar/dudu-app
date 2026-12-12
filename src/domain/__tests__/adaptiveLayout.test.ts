import { describe, expect, it } from 'vitest';
import {
  type AdaptiveSidebarCoordinationState,
  clampSidebarWidth,
  DESKTOP_SIDEBAR_DEFAULT_WIDTH,
  dismissAdaptiveSidebarDrawer,
  readStoredSidebarWidth,
  reconcileAdaptiveSidebar,
  resolveAdaptiveLayout,
  resolveQuickSidePanelLayout,
  resolveSidebarWidth,
  resolveSplitLayout,
  saveStoredSidebarWidth,
  shouldCloseRightWorkbenchOnLeftOpen,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  TABLET_COMPACT_MAIN_MIN_PX,
  TABLET_COMPACT_SIDEBAR_WIDTH,
  TABLET_WIDE_SIDEBAR_DEFAULT_WIDTH,
  toggleAdaptiveSidebar,
} from '../index';

function makeMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(k: string) {
      return store.has(k) ? store.get(k)! : null;
    },
    key(idx: number) {
      return [...store.keys()][idx] ?? null;
    },
    removeItem(k: string) {
      store.delete(k);
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
  };
}

describe('adaptiveLayout domain rules', () => {
  describe('resolveAdaptiveLayout viewport & platform tiers', () => {
    it('routes iPhone portrait (393x852) to mobile single-column shell', () => {
      const res = resolveAdaptiveLayout({
        viewportWidth: 393,
        viewportHeight: 852,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(res.mode).toBe('mobile');
      expect(res.shell).toBe('mobile');
      expect(res.allowThreeColumns).toBe(false);
    });

    it('keeps iPhone Pro Max landscape (932x430) in mobile shell due to low height', () => {
      const res = resolveAdaptiveLayout({
        viewportWidth: 932,
        viewportHeight: 430,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(res.mode).toBe('mobile');
      expect(res.shell).toBe('mobile');
    });

    it('keeps iPad mini portrait (744x1133) and iPad Air portrait (820x1180) in mobile shell', () => {
      const miniPortrait = resolveAdaptiveLayout({
        viewportWidth: 744,
        viewportHeight: 1133,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(miniPortrait.mode).toBe('mobile');
      expect(miniPortrait.shell).toBe('mobile');

      const airPortrait = resolveAdaptiveLayout({
        viewportWidth: 820,
        viewportHeight: 1180,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(airPortrait.mode).toBe('mobile');
      expect(airPortrait.shell).toBe('mobile');
    });

    it('keeps unpaired iPad landscape in mobile shell so MobilePairView can complete pairing', () => {
      const unpaired = resolveAdaptiveLayout({
        viewportWidth: 1133,
        viewportHeight: 744,
        isMobilePlatform: true,
        hasPairedHost: false,
      });
      expect(unpaired.mode).toBe('mobile');
      expect(unpaired.shell).toBe('mobile');
    });

    it('routes iPad mini landscape (1133x744) to tablet-compact 2-pane adaptive shell', () => {
      const res = resolveAdaptiveLayout({
        viewportWidth: 1133,
        viewportHeight: 744,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(res.mode).toBe('tablet-compact');
      expect(res.shell).toBe('workspace');
      expect(res.isTouchAdaptive).toBe(true);
      expect(res.allowThreeColumns).toBe(false);
      expect(res.autoCollapseSidebarOnRightOpen).toBe(true);
      expect(res.defaultSidebarWidth).toBe(TABLET_COMPACT_SIDEBAR_WIDTH);
      expect(res.defaultSidebarWidth).toBeGreaterThanOrEqual(224);
      expect(res.defaultSidebarWidth).toBeLessThanOrEqual(244);
      expect(res.collapsedSidebarWidth).toBe(0);
      expect(res.minMainWidthPx).toBe(TABLET_COMPACT_MAIN_MIN_PX);
    });

    it('routes Stage Manager (900x700) and iPad Pro portrait (1024x1366) to tablet-compact', () => {
      const stage = resolveAdaptiveLayout({
        viewportWidth: 900,
        viewportHeight: 700,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(stage.mode).toBe('tablet-compact');
      expect(stage.shell).toBe('workspace');

      const proPortrait = resolveAdaptiveLayout({
        viewportWidth: 1024,
        viewportHeight: 1366,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(proPortrait.mode).toBe('tablet-compact');
      expect(proPortrait.shell).toBe('workspace');
    });

    it('routes iPad Pro landscape (1366x1024) and 1280px+ tablets to tablet-wide 3-pane shell', () => {
      const proLandscape = resolveAdaptiveLayout({
        viewportWidth: 1366,
        viewportHeight: 1024,
        isMobilePlatform: true,
        hasPairedHost: true,
      });
      expect(proLandscape.mode).toBe('tablet-wide');
      expect(proLandscape.shell).toBe('workspace');
      expect(proLandscape.isTouchAdaptive).toBe(true);
      expect(proLandscape.allowThreeColumns).toBe(true);
      expect(proLandscape.autoCollapseSidebarOnRightOpen).toBe(false);
      expect(proLandscape.sidebarResizable).toBe(true);
      expect(proLandscape.defaultSidebarWidth).toBe(TABLET_WIDE_SIDEBAR_DEFAULT_WIDTH);
    });

    it('keeps non-mobile desktop platforms in desktop mode regardless of width', () => {
      const desktop = resolveAdaptiveLayout({
        viewportWidth: 1440,
        viewportHeight: 900,
        isMobilePlatform: false,
      });
      expect(desktop.mode).toBe('desktop');
      expect(desktop.shell).toBe('workspace');
      expect(desktop.isTouchAdaptive).toBe(false);
      expect(desktop.allowThreeColumns).toBe(true);
      expect(desktop.defaultSidebarWidth).toBe(DESKTOP_SIDEBAR_DEFAULT_WIDTH);
    });
  });

  describe('left/right mutual-exclusion auto-collapse coordination', () => {
    const initialOpen: AdaptiveSidebarCoordinationState = {
      sidebarCollapsed: false,
      sidebarDrawerOpen: false,
      sidebarAutoCollapsedByRight: false,
    };

    it('auto-collapses inline left sidebar when right workbench opens in tablet-compact', () => {
      const afterRightOpen = reconcileAdaptiveSidebar(initialOpen, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: true,
      });
      expect(afterRightOpen).toEqual({
        sidebarCollapsed: true,
        sidebarDrawerOpen: false,
        sidebarAutoCollapsedByRight: true,
      });
    });

    it('restores inline left sidebar when right workbench closes if it was auto-collapsed', () => {
      const collapsedByRight = reconcileAdaptiveSidebar(initialOpen, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: true,
      });
      const restored = reconcileAdaptiveSidebar(collapsedByRight, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: false,
      });
      expect(restored).toEqual({
        sidebarCollapsed: false,
        sidebarDrawerOpen: false,
        sidebarAutoCollapsedByRight: false,
      });
    });

    it('respects manual left-sidebar collapse and does NOT auto-reopen when right workbench closes', () => {
      const manuallyCollapsed = toggleAdaptiveSidebar(initialOpen, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: false,
      });
      expect(manuallyCollapsed.sidebarCollapsed).toBe(true);
      expect(manuallyCollapsed.sidebarAutoCollapsedByRight).toBe(false);

      const withRightOpen = reconcileAdaptiveSidebar(manuallyCollapsed, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: true,
      });
      expect(withRightOpen.sidebarAutoCollapsedByRight).toBe(false);

      const withRightClosed = reconcileAdaptiveSidebar(withRightOpen, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: false,
      });
      expect(withRightClosed.sidebarCollapsed).toBe(true);
      expect(withRightClosed.sidebarAutoCollapsedByRight).toBe(false);
    });

    it('expands the inline sidebar (never a stacked drawer) on toggle while right workbench is open in tablet-compact', () => {
      const collapsedByRight = reconcileAdaptiveSidebar(initialOpen, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: true,
      });
      expect(
        shouldCloseRightWorkbenchOnLeftOpen({ mode: 'tablet-compact', rightWorkbenchOpen: true }),
      ).toBe(true);
      const expanded = toggleAdaptiveSidebar(collapsedByRight, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: true,
      });
      expect(expanded.sidebarCollapsed).toBe(false);
      expect(expanded.sidebarDrawerOpen).toBe(false);
      expect(expanded.sidebarAutoCollapsedByRight).toBe(false);

      // Caller closes the right workbench in the same batch -> reconcile keeps the sidebar open
      const settled = reconcileAdaptiveSidebar(expanded, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: false,
      });
      expect(settled).toEqual(expanded);

      // A leftover drawer (e.g. from an older state) is dismissed by the toggle as well
      const withStaleDrawer = { ...collapsedByRight, sidebarDrawerOpen: true };
      expect(
        toggleAdaptiveSidebar(withStaleDrawer, { mode: 'tablet-compact', rightWorkbenchOpen: true })
          .sidebarDrawerOpen,
      ).toBe(false);
      expect(dismissAdaptiveSidebarDrawer(withStaleDrawer).sidebarDrawerOpen).toBe(false);

      // Wide/desktop keep 3 columns: no forced close of the right workbench
      expect(
        shouldCloseRightWorkbenchOnLeftOpen({ mode: 'tablet-wide', rightWorkbenchOpen: true }),
      ).toBe(false);
      expect(
        shouldCloseRightWorkbenchOnLeftOpen({ mode: 'tablet-compact', rightWorkbenchOpen: false }),
      ).toBe(false);
    });

    it('allows 3 columns in tablet-wide and restores auto-collapsed sidebar when widening', () => {
      const inWide = reconcileAdaptiveSidebar(initialOpen, {
        mode: 'tablet-wide',
        rightWorkbenchOpen: true,
      });
      expect(inWide.sidebarCollapsed).toBe(false);

      const shrunkToCompact = reconcileAdaptiveSidebar(inWide, {
        mode: 'tablet-compact',
        rightWorkbenchOpen: true,
      });
      expect(shrunkToCompact.sidebarCollapsed).toBe(true);
      expect(shrunkToCompact.sidebarAutoCollapsedByRight).toBe(true);

      const widenedBack = reconcileAdaptiveSidebar(shrunkToCompact, {
        mode: 'tablet-wide',
        rightWorkbenchOpen: true,
      });
      expect(widenedBack.sidebarCollapsed).toBe(false);
      expect(widenedBack.sidebarDrawerOpen).toBe(false);
      expect(widenedBack.sidebarAutoCollapsedByRight).toBe(false);
    });
  });

  describe('comfortable conversation reading width (>= 460px) & sidebar width persistence', () => {
    it('guarantees >= 460px central conversation width in SplitWorkbench across tablet-compact (900..1133px)', () => {
      for (const width of [900, 1024, 1133]) {
        const split = resolveSplitLayout(width, true, 'split', null, {
          minMainWidthPx: TABLET_COMPACT_MAIN_MIN_PX,
        });
        expect(split.isOverlay).toBe(false);
        expect(split.mainWidth).toBeGreaterThanOrEqual(460);
        expect(split.cardWidth).toBeGreaterThanOrEqual(320);

        // Even with an oversized saved ratio, main conversation stays >= 460px
        const withHugeSaved = resolveSplitLayout(
          width,
          true,
          'split',
          { compactPx: 500, splitRatio: 0.78 },
          { minMainWidthPx: TABLET_COMPACT_MAIN_MIN_PX },
        );
        expect(withHugeSaved.mainWidth).toBeGreaterThanOrEqual(460);
      }
    });

    it('guarantees >= 460px central conversation width in QuickSideWorkbench on tablet-compact', () => {
      const atMini = resolveQuickSidePanelLayout(1133, 720, {
        minMainWidthPx: TABLET_COMPACT_MAIN_MIN_PX,
      });
      expect(atMini.isOverlay).toBe(false);
      expect(1133 - atMini.width).toBeGreaterThanOrEqual(460);

      const atStageMin = resolveQuickSidePanelLayout(900, 600, {
        minMainWidthPx: TABLET_COMPACT_MAIN_MIN_PX,
      });
      expect(atStageMin.isOverlay).toBe(false);
      expect(900 - atStageMin.width).toBeGreaterThanOrEqual(460);
    });

    it('clamps and persists resizable sidebar width cleanly', () => {
      const storage = makeMemoryStorage();
      expect(readStoredSidebarWidth(storage)).toBeNull();
      expect(saveStoredSidebarWidth(295, storage)).toBe(295);
      expect(storage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe('295');
      expect(readStoredSidebarWidth(storage)).toBe(295);

      expect(clampSidebarWidth(100, 'tablet-wide')).toBe(SIDEBAR_MIN_WIDTH);
      expect(clampSidebarWidth(500, 'tablet-wide')).toBe(SIDEBAR_MAX_WIDTH);
      expect(resolveSidebarWidth('tablet-compact', 320)).toBe(TABLET_COMPACT_SIDEBAR_WIDTH);
      expect(resolveSidebarWidth('tablet-wide', 295)).toBe(295);

      expect(saveStoredSidebarWidth(null, storage)).toBeNull();
      expect(readStoredSidebarWidth(storage)).toBeNull();
    });
  });
});
