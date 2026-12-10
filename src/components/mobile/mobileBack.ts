export type MobileNavScreen =
  | 'pair'
  | 'home'
  | 'conversation'
  | 'quick-list'
  | 'quick-conversation';

export interface MobileBackSnapshot {
  hasLightbox: boolean;
  newProjectOpen: boolean;
  tokensSheetOpen: boolean;
  infoSheetOpen: boolean;
  hasChildOverlay: boolean;
  screen: MobileNavScreen;
  hostsCount: number;
  quickReturnScreen: 'home' | 'quick-list' | 'conversation';
  quickListReturnScreen?: 'home' | 'conversation';
}

export type MobileBackAction =
  | { kind: 'close-lightbox' }
  | { kind: 'close-new-project' }
  | { kind: 'close-tokens-sheet' }
  | { kind: 'close-info-sheet' }
  | { kind: 'close-child-overlay' }
  | { kind: 'navigate'; target: 'home' | 'quick-list' | 'conversation' }
  | { kind: 'exit-app' };

/**
 * Pure priority resolver for Android system back button & gesture back navigation.
 * Closes topmost lightbox / sheet / child overlay first, then pops detail screens back to Home,
 * and only yields `'exit-app'` when already at the root screen with no overlays open.
 */
export function resolveMobileBackAction(snapshot: MobileBackSnapshot): MobileBackAction {
  if (snapshot.hasLightbox) {
    return { kind: 'close-lightbox' };
  }
  if (snapshot.newProjectOpen) {
    return { kind: 'close-new-project' };
  }
  if (snapshot.tokensSheetOpen) {
    return { kind: 'close-tokens-sheet' };
  }
  if (snapshot.infoSheetOpen) {
    return { kind: 'close-info-sheet' };
  }
  if (snapshot.hasChildOverlay) {
    return { kind: 'close-child-overlay' };
  }

  switch (snapshot.screen) {
    case 'conversation':
      return { kind: 'navigate', target: 'home' };
    case 'quick-list':
      return { kind: 'navigate', target: snapshot.quickListReturnScreen ?? 'home' };
    case 'quick-conversation':
      return { kind: 'navigate', target: snapshot.quickReturnScreen };
    case 'pair':
      return snapshot.hostsCount > 0
        ? { kind: 'navigate', target: 'home' }
        : { kind: 'exit-app' };
    case 'home':
    default:
      return { kind: 'exit-app' };
  }
}

export interface WorkspaceBackSnapshot {
  hasLightbox: boolean;
  tokenUsageOpen: boolean;
  gatewaySettingsOpen: boolean;
  machinesModalOpen: boolean;
  envSetupModalOpen: boolean;
  hasArchiveTarget: boolean;
  hasRenameTarget: boolean;
  newProjectOpen: boolean;
  searchOpen: boolean;
  sidebarDrawerOpen: boolean;
  rightWorkbenchOpen: boolean;
  canOpenRightWorkbench: boolean;
  activePage: 'project' | 'board' | 'quick';
  hasActiveQuick: boolean;
  hasBoardScopePm: boolean;
  hasActivePm: boolean;
}

export type WorkspaceBackAction =
  | { kind: 'close-lightbox' }
  | { kind: 'close-tokens-sheet' }
  | { kind: 'close-gateway-settings' }
  | { kind: 'close-machines-modal' }
  | { kind: 'close-env-setup-modal' }
  | { kind: 'close-archive-project' }
  | { kind: 'close-rename-project' }
  | { kind: 'close-new-project' }
  | { kind: 'close-search' }
  | { kind: 'close-sidebar-drawer' }
  | { kind: 'close-right-workbench' }
  | { kind: 'quick-overview' }
  | { kind: 'back-to-project' }
  | { kind: 'back-to-project-conversation' }
  | { kind: 'close-global-board' }
  | { kind: 'exit-app' };

/**
 * Pure priority resolver for Android system back button & gesture back navigation when a tablet
 * runs in landscape `WorkspaceShell` (`tablet-compact` / `tablet-wide`).
 * Closes topmost modals/lightboxes first, then slide-over drawer, then right split workbench,
 * then pops sub-routes (`quick` conversation -> overview -> project, or `board` -> project),
 * and yields `'exit-app'` only at the root view with no overlays open.
 */
export function resolveWorkspaceBackAction(
  snapshot: WorkspaceBackSnapshot,
): WorkspaceBackAction {
  if (snapshot.hasLightbox) {
    return { kind: 'close-lightbox' };
  }
  if (snapshot.tokenUsageOpen) {
    return { kind: 'close-tokens-sheet' };
  }
  if (snapshot.gatewaySettingsOpen) {
    return { kind: 'close-gateway-settings' };
  }
  if (snapshot.machinesModalOpen) {
    return { kind: 'close-machines-modal' };
  }
  if (snapshot.envSetupModalOpen) {
    return { kind: 'close-env-setup-modal' };
  }
  if (snapshot.hasArchiveTarget) {
    return { kind: 'close-archive-project' };
  }
  if (snapshot.hasRenameTarget) {
    return { kind: 'close-rename-project' };
  }
  if (snapshot.newProjectOpen) {
    return { kind: 'close-new-project' };
  }
  if (snapshot.searchOpen) {
    return { kind: 'close-search' };
  }
  if (snapshot.sidebarDrawerOpen) {
    return { kind: 'close-sidebar-drawer' };
  }
  if (snapshot.rightWorkbenchOpen && snapshot.canOpenRightWorkbench) {
    return { kind: 'close-right-workbench' };
  }

  if (snapshot.activePage === 'quick') {
    if (snapshot.hasActiveQuick) {
      return { kind: 'quick-overview' };
    }
    if (snapshot.hasActivePm) {
      return { kind: 'back-to-project' };
    }
    return { kind: 'exit-app' };
  }

  if (snapshot.activePage === 'board') {
    if (snapshot.hasBoardScopePm && snapshot.hasActivePm) {
      return { kind: 'back-to-project-conversation' };
    }
    if (snapshot.hasActivePm) {
      return { kind: 'close-global-board' };
    }
    return { kind: 'exit-app' };
  }

  return { kind: 'exit-app' };
}

export interface AndroidInsetsPayload {
  top?: number;
  bottom?: number;
  left?: number;
  right?: number;
  ime?: number;
  imeVisible?: boolean;
}

export interface DuduAndroidBridgeInterface {
  getInsetsJson?: () => string;
  getLocalIpv4sJson?: () => string;
  setThemeMode?: (isLight: boolean) => void;
  consumeInitialDeepLink?: () => string;
}

export function getDuduAndroidBridge(): DuduAndroidBridgeInterface | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { DuduAndroid?: DuduAndroidBridgeInterface }).DuduAndroid;
  return bridge && typeof bridge === 'object' ? bridge : null;
}

export function applyAndroidInsetsToRoot(raw: AndroidInsetsPayload | null | undefined): void {
  if (!raw || typeof document === 'undefined') return;
  const style = document.documentElement?.style;
  if (!style) return;

  const toPx = (val: unknown): string => {
    const n = Number(val);
    return `${Number.isFinite(n) && n > 0 ? Math.round(n) : 0}px`;
  };

  style.setProperty('--android-safe-top', toPx(raw.top));
  style.setProperty('--android-safe-bottom', raw.imeVisible ? '0px' : toPx(raw.bottom));
  style.setProperty('--android-safe-left', toPx(raw.left));
  style.setProperty('--android-safe-right', toPx(raw.right));
  style.setProperty('--android-ime-height', raw.imeVisible ? toPx(raw.ime) : '0px');
}

export function syncInitialAndroidInsets(): void {
  const bridge = getDuduAndroidBridge();
  if (!bridge?.getInsetsJson) return;
  try {
    const json = bridge.getInsetsJson();
    if (!json) return;
    const parsed = JSON.parse(json) as AndroidInsetsPayload;
    applyAndroidInsetsToRoot(parsed);
  } catch {
    /* ignore malformed native insets payload */
  }
}
