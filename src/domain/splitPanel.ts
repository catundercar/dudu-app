import { type ChangeViewState, stepBackChangeView } from './changeDiff';

export const PANEL_MIN_PX = 260;
export const PANEL_DEFAULT_COMPACT_PX = 360;
export const SPLIT_WIDE_MIN = 1080;
export const SPLIT_MEDIUM_MIN = 700;
export const SPLIT_MAIN_MIN_PX = 360;
export const SPLIT_CARD_MARGIN_R = 10;
export const SPLIT_GRIP_OVERHANG = 5;
export const SPLIT_RATIO_MIN = 0.30;
export const SPLIT_RATIO_MAX = 0.80;

export const WORKBENCH_DEFAULT_PANE_ID = 'pane-1';
export const WORKBENCH_MAX_PANES = 3;
export const WORKBENCH_SPLIT_RATIO_MIN = 0.20;
export const WORKBENCH_SPLIT_RATIO_MAX = 0.80;

export const PANEL_SIZES_STORAGE_KEY = 'dudu.panelSizes';
export const SIDE_TABS_STORAGE_KEY = 'dudu.sideTabs';
export const SHOW_LIBRARY_MEMORY_TABS_KEY = 'dudu.showLibraryMemoryTabs';
export const SIDE_TABS_MAX = 12;
export const SIDE_TABS_MAX_PROJECTS = 40;

export type PanelMode = 'compact' | 'split';
export type ViewportTier = 'wide' | 'medium' | 'narrow';
export type IndexTab = 'threads' | 'library' | 'memory';
export type WorkbenchToolKind = 'files' | 'browser' | 'side-chat' | 'terminal';
export type SideTabKind =
  | 'thread'
  | 'helper'
  | 'doc'
  | 'memory'
  | 'repo-file'
  | 'diff'
  | 'launcher'
  | 'files'
  | 'browser'
  | 'side-chat'
  | 'terminal'
  | 'library-index'
  | 'memory-index';

export const LAUNCHER_TAB_ID = 'new-tab';

export interface PanelSizes {
  compactPx: number | null;
  splitRatio: number | null;
}

export interface SplitLayout {
  tier: ViewportTier;
  wide: boolean;
  isOverlay: boolean;
  layoutKind: 'inline' | 'overlay';
  panelOpen: boolean;
  mode: PanelMode;
  cardWidth: number;
  slotWidth: number;
  renderedWidth: number;
  mainWidth: number;
  conversationPadX: number;
}

export interface SideTab {
  key: string;
  kind: SideTabKind;
  id: string;
  title: string;
  pinned: boolean;
  dirty?: boolean;
  missing?: boolean;
  lastActiveAt: number;
  payload?: Record<string, unknown>;
}

export interface WorkbenchShellSession {
  address: string;
  label: string;
  cwd: string;
  machine: string;
  hostId?: string;
  project?: string;
  quickId?: string;
}

export function makeSidePanelStorageKey(
  hostId: string | null | undefined,
  projectKey: string,
): string {
  const cleanHost = String(hostId ?? '').trim();
  const cleanProj = String(projectKey ?? '').trim() || '__default__';
  return cleanHost && cleanHost !== 'local' ? `host:${cleanHost}::${cleanProj}` : cleanProj;
}

export function makeWorkbenchScopeKey(
  hostId: string | null | undefined,
  scope: { kind: 'project' | 'quick'; key: string } | null | undefined,
): string {
  if (!scope) return makeSidePanelStorageKey(hostId, '__default__');
  const rawKey = scope.kind === 'quick' ? `quick:${scope.key}` : scope.key;
  return makeSidePanelStorageKey(hostId, rawKey);
}

export function extractWorkbenchShells(
  payload?: Record<string, unknown>,
): WorkbenchShellSession[] {
  if (!payload || !Array.isArray(payload.shells)) return [];
  const out: WorkbenchShellSession[] = [];
  for (const item of payload.shells) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const address = typeof obj.address === 'string' ? obj.address.trim() : '';
    if (!address) continue;
    out.push({
      address,
      label: typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : address,
      cwd: typeof obj.cwd === 'string' ? obj.cwd : '',
      machine: typeof obj.machine === 'string' ? obj.machine : '',
      ...(typeof obj.hostId === 'string' && obj.hostId.trim()
        ? { hostId: obj.hostId.trim() }
        : {}),
      ...(typeof obj.project === 'string' && obj.project.trim()
        ? { project: obj.project.trim() }
        : {}),
      ...(typeof obj.quickId === 'string' && obj.quickId.trim()
        ? { quickId: obj.quickId.trim() }
        : {}),
    });
  }
  return out;
}

export type WorkbenchSplitDirection = 'horizontal' | 'vertical';
export type WorkbenchDropZone = 'left' | 'right' | 'top' | 'bottom' | 'center';

export interface WorkbenchLeafPane {
  type: 'leaf';
  id: string;
  tabKeys: string[];
  activeTabKey: string | null;
}

export interface WorkbenchSplitNode {
  type: 'split';
  id: string;
  direction: WorkbenchSplitDirection;
  ratio: number;
  first: WorkbenchPaneNode;
  second: WorkbenchPaneNode;
}

export type WorkbenchPaneNode = WorkbenchLeafPane | WorkbenchSplitNode;

export interface SidePanelState {
  panelOpen: boolean;
  openedFromClosed?: boolean;
  indexTab: IndexTab;
  showingIndex: boolean;
  tabs: SideTab[];
  activeTabKey: string | null;
  lastActiveTabKey: string | null;
  confirmCloseTabKey?: string | null;
  paneLayout?: WorkbenchPaneNode;
  focusedPaneId?: string;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return max;
  return Math.max(min, Math.min(value, max));
}

/**
 * Computes the elastic maximum right-panel card width for inline layouts:
 * - No hardcoded 500px / 880px pixel ceiling
 * - Always preserves at least `SPLIT_MAIN_MIN_PX` (360px) for the left main conversation
 * - Caps the right panel at `SPLIT_RATIO_MAX` (80%) of viewport width on wide monitors
 */
export function computePanelMaxCardWidth(
  viewWidth: number,
  minMainWidthPx: number = SPLIT_MAIN_MIN_PX,
): number {
  const v = Number.isFinite(viewWidth) && viewWidth > 0 ? viewWidth : 1280;
  const effectiveMainMin =
    Number.isFinite(minMainWidthPx) && minMainWidthPx > 0 ? minMainWidthPx : SPLIT_MAIN_MIN_PX;
  const chrome = SPLIT_CARD_MARGIN_R + SPLIT_GRIP_OVERHANG;
  const maxByMain = Math.max(PANEL_MIN_PX, Math.round(v - effectiveMainMin - chrome));
  const maxByRatio = Math.max(PANEL_MIN_PX, Math.round(v * SPLIT_RATIO_MAX));
  return Math.max(PANEL_MIN_PX, Math.min(maxByMain, maxByRatio));
}

const fallbackPanelStore = new Map<string, string>();
const fallbackStorage: Storage = {
  get length() {
    return fallbackPanelStore.size;
  },
  clear() {
    fallbackPanelStore.clear();
  },
  getItem(key: string) {
    return fallbackPanelStore.has(key) ? fallbackPanelStore.get(key)! : null;
  },
  key(index: number) {
    return [...fallbackPanelStore.keys()][index] ?? null;
  },
  removeItem(key: string) {
    fallbackPanelStore.delete(key);
  },
  setItem(key: string, value: string) {
    fallbackPanelStore.set(key, String(value));
  },
};

function getDefaultStorage(): Storage {
  try {
    const ls =
      typeof globalThis !== 'undefined' ? (globalThis as { localStorage?: Storage }).localStorage : undefined;
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      return ls;
    }
  } catch {
    /* fall through to in-memory storage */
  }
  return fallbackStorage;
}

/**
 * Resolves whether the right side panel should render in compact index width (`compact`)
 * or expanded reader/workbench width (`split`).
 * Note: clicking `←` (`backToIndex`) sets `showingIndex = true`, which shrinks smoothly back to `compact`.
 */
export function resolvePanelMode(
  tabsState?:
    | Partial<SidePanelState>
    | {
        tabCount?: number;
        detail?: boolean;
        activeDoc?: boolean;
        editingDoc?: boolean;
        historyView?: boolean;
        changeOpen?: boolean;
      }
    | null,
): PanelMode {
  if (!tabsState || typeof tabsState !== 'object') return 'compact';

  if ('showingIndex' in tabsState || 'tabs' in tabsState || 'activeTabKey' in tabsState) {
    const st = tabsState as Partial<SidePanelState>;
    if (st.showingIndex === true) return 'compact';
    const hasActiveTab =
      Boolean(st.activeTabKey) &&
      (!Array.isArray(st.tabs) || st.tabs.some((t) => t.key === st.activeTabKey || t.id === st.activeTabKey));
    if (hasActiveTab) return 'split';
    if (Array.isArray(st.tabs) && st.tabs.length > 0 && st.showingIndex === false) return 'split';
  }

  const legacy = tabsState as {
    tabCount?: number;
    detail?: boolean;
    activeDoc?: boolean;
    editingDoc?: boolean;
    historyView?: boolean;
    changeOpen?: boolean;
  };
  if (
    Number(legacy.tabCount) > 0 ||
    legacy.detail ||
    legacy.activeDoc ||
    legacy.editingDoc ||
    legacy.historyView ||
    legacy.changeOpen
  ) {
    return 'split';
  }

  return 'compact';
}

export function readPanelSizes(
  storageOrJson?: Pick<Storage, 'getItem'> | string | null,
  legacyWidthText?: string | null,
): PanelSizes {
  let jsonText = '';
  let legacyText = legacyWidthText ?? null;

  if (typeof storageOrJson === 'string') {
    jsonText = storageOrJson;
  } else {
    const store = storageOrJson === undefined ? getDefaultStorage() : storageOrJson;
    if (store) {
      jsonText = store.getItem(PANEL_SIZES_STORAGE_KEY) || store.getItem('panelSizes') || '';
      if (legacyText == null) legacyText = store.getItem('panelWidth');
    }
  }

  if (jsonText.trim()) {
    try {
      const parsed: unknown = JSON.parse(jsonText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as { compactPx?: unknown; splitRatio?: unknown };
        const rawCompact = Number(obj.compactPx);
        const compactPx =
          obj.compactPx != null && Number.isFinite(rawCompact) && rawCompact > 0
            ? Math.round(Math.max(PANEL_MIN_PX, rawCompact))
            : null;
        const rawRatio = Number(obj.splitRatio);
        const splitRatio =
          obj.splitRatio != null && Number.isFinite(rawRatio) && rawRatio > 0 && rawRatio < 1
            ? Math.round(clamp(rawRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX) * 10_000) / 10_000
            : null;
        return { compactPx, splitRatio };
      }
    } catch {
      /* fall through to legacy migration */
    }
  }

  if (legacyText != null && String(legacyText).trim() !== '') {
    const legacy = Number(legacyText);
    if (Number.isFinite(legacy) && legacy > 0) {
      if (legacy <= 400) {
        return { compactPx: Math.max(PANEL_MIN_PX, Math.round(legacy)), splitRatio: null };
      }
      const migratedRatio = clamp(legacy / 1200, 0.34, 0.62);
      return { compactPx: null, splitRatio: Math.round(migratedRatio * 10_000) / 10_000 };
    }
  }

  return { compactPx: null, splitRatio: null };
}

export function savePanelSizes(
  sizes: PanelSizes,
  storage?: Pick<Storage, 'setItem'> | null,
): PanelSizes {
  const clean: PanelSizes = {
    compactPx: sizes?.compactPx ?? null,
    splitRatio: sizes?.splitRatio ?? null,
  };
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (store) {
    store.setItem(PANEL_SIZES_STORAGE_KEY, JSON.stringify(clean));
  }
  return clean;
}

export function updatePanelSizes(
  sizes: PanelSizes | null | undefined,
  mode: PanelMode,
  draggedPx: number,
  viewWidth: number = 1200,
  minMainWidthPx: number = SPLIT_MAIN_MIN_PX,
): PanelSizes {
  const prev: PanelSizes = sizes ? { compactPx: sizes.compactPx ?? null, splitRatio: sizes.splitRatio ?? null } : { compactPx: null, splitRatio: null };
  const px = Number(draggedPx);
  if (!Number.isFinite(px) || px <= 0) return prev;

  const v = Number.isFinite(viewWidth) && viewWidth > 0 ? viewWidth : 1200;
  const maxPx = computePanelMaxCardWidth(v, minMainWidthPx);

  if (mode === 'split') {
    const minPx = Math.min(360, maxPx);
    const clampedPx = Math.round(clamp(px, minPx, maxPx));
    const ratio = clamp(clampedPx / v, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX);
    return {
      compactPx: prev.compactPx,
      splitRatio: Math.round(ratio * 10_000) / 10_000,
    };
  }

  const clampedPx = Math.round(clamp(px, PANEL_MIN_PX, maxPx));
  return {
    compactPx: clampedPx,
    splitRatio: prev.splitRatio,
  };
}

export function resetPanelModeSize(sizes: PanelSizes | null | undefined, mode: PanelMode): PanelSizes {
  const prev: PanelSizes = sizes ? { compactPx: sizes.compactPx ?? null, splitRatio: sizes.splitRatio ?? null } : { compactPx: null, splitRatio: null };
  if (mode === 'split') {
    return { compactPx: prev.compactPx, splitRatio: null };
  }
  return { compactPx: null, splitRatio: prev.splitRatio };
}

/**
 * Computes Claude-Desktop-style responsive dual-mode split geometry across
 * Wide (`>= 1080px`), Medium (`700..1079px`), and Narrow (`< 700px` overlay drawer) viewports.
 */
export function resolveSplitLayout(
  viewWidth: number,
  panelOpen: boolean = true,
  mode: PanelMode = 'compact',
  savedSizes?: PanelSizes | null,
  opts?: { minMainWidthPx?: number },
): SplitLayout {
  const hasView = Number.isFinite(viewWidth) && viewWidth > 0;
  const v = hasView ? viewWidth : 1280;

  if (hasView && v < SPLIT_MEDIUM_MIN) {
    const maxSheet = Math.max(200, Math.round(v - 16));
    const cardWidth = Math.min(maxSheet, Math.max(240, Math.min(Math.round(v - 48), 460)));
    const conversationPadX = v >= 520 ? 20 : 16;
    return {
      tier: 'narrow',
      wide: false,
      isOverlay: true,
      layoutKind: 'overlay',
      panelOpen,
      mode,
      cardWidth,
      slotWidth: panelOpen ? cardWidth : 0,
      renderedWidth: panelOpen ? cardWidth : 0,
      mainWidth: v,
      conversationPadX,
    };
  }

  const wide = v >= SPLIT_WIDE_MIN;
  const tier: ViewportTier = wide ? 'wide' : 'medium';
  const maxPx = computePanelMaxCardWidth(v, opts?.minMainWidthPx ?? SPLIT_MAIN_MIN_PX);

  let cardWidth: number;
  if (mode === 'split') {
    const savedRatio =
      savedSizes && typeof savedSizes.splitRatio === 'number' && savedSizes.splitRatio > 0
        ? clamp(savedSizes.splitRatio, SPLIT_RATIO_MIN, SPLIT_RATIO_MAX)
        : null;
    if (savedRatio !== null) {
      const minPx = Math.min(360, maxPx);
      cardWidth = Math.round(clamp(Math.round(v * savedRatio), minPx, maxPx));
    } else if (wide) {
      const defaultWide = Math.min(760, Math.max(440, Math.min(Math.round(v * 0.47), Math.round(v - 520))));
      cardWidth = Math.round(clamp(defaultWide, Math.min(360, maxPx), maxPx));
    } else {
      cardWidth = Math.round(clamp(Math.round(v * 0.48), Math.min(380, maxPx), maxPx));
    }
  } else {
    const savedCompact =
      savedSizes && typeof savedSizes.compactPx === 'number' && savedSizes.compactPx > 0
        ? Math.round(savedSizes.compactPx)
        : null;
    if (savedCompact !== null) {
      cardWidth = Math.round(clamp(savedCompact, PANEL_MIN_PX, maxPx));
    } else if (wide) {
      cardWidth = Math.round(clamp(Math.round(v * 0.27), 320, Math.min(368, maxPx)));
    } else {
      cardWidth = Math.round(clamp(Math.round(v * 0.27), Math.min(280, maxPx), Math.min(340, maxPx)));
    }
  }

  const fullSlotWidth = cardWidth + SPLIT_CARD_MARGIN_R + SPLIT_GRIP_OVERHANG;
  const renderedWidth = panelOpen ? fullSlotWidth : 0;
  const mainWidth = Math.max(0, Math.round(v - renderedWidth));
  const conversationPadX = mainWidth >= 760 ? 28 : mainWidth >= 520 ? 20 : 16;

  return {
    tier,
    wide,
    isOverlay: false,
    layoutKind: 'inline',
    panelOpen,
    mode,
    cardWidth,
    slotWidth: fullSlotWidth,
    renderedWidth,
    mainWidth,
    conversationPadX,
  };
}

// ---- Multi-Tab Workbench State Machine (sidebar-multi-tabs.md) --------------

export function makeSideTabKey(kind: SideTabKind, id: string): string {
  const cleanId = String(id ?? '').trim();
  return cleanId ? `${kind}:${cleanId}` : '';
}

function makeEmptyLeaf(id: string = WORKBENCH_DEFAULT_PANE_ID): WorkbenchLeafPane {
  return { type: 'leaf', id, tabKeys: [], activeTabKey: null };
}

export function getWorkbenchLeaves(node: WorkbenchPaneNode | null | undefined): WorkbenchLeafPane[] {
  if (!node) return [];
  if (node.type === 'leaf') return [node];
  return [...getWorkbenchLeaves(node.first), ...getWorkbenchLeaves(node.second)];
}

export function findWorkbenchLeaf(
  node: WorkbenchPaneNode | null | undefined,
  paneId: string,
): WorkbenchLeafPane | null {
  if (!node || !paneId) return null;
  if (node.type === 'leaf') return node.id === paneId ? node : null;
  return findWorkbenchLeaf(node.first, paneId) ?? findWorkbenchLeaf(node.second, paneId);
}

export function findWorkbenchLeafByTabKey(
  node: WorkbenchPaneNode | null | undefined,
  tabKey: string,
): WorkbenchLeafPane | null {
  if (!node || !tabKey) return null;
  if (node.type === 'leaf') return node.tabKeys.includes(tabKey) ? node : null;
  return findWorkbenchLeafByTabKey(node.first, tabKey) ?? findWorkbenchLeafByTabKey(node.second, tabKey);
}

function collectNodeIds(node: WorkbenchPaneNode | null | undefined, out: Set<string>): void {
  if (!node) return;
  out.add(node.id);
  if (node.type === 'split') {
    collectNodeIds(node.first, out);
    collectNodeIds(node.second, out);
  }
}

function nextUniqueNodeId(node: WorkbenchPaneNode | null | undefined, prefix: 'pane' | 'split'): string {
  const used = new Set<string>();
  collectNodeIds(node, used);
  let idx = 1;
  while (used.has(`${prefix}-${idx}`)) idx += 1;
  return `${prefix}-${idx}`;
}

function mapPaneNode(
  node: WorkbenchPaneNode,
  fn: (n: WorkbenchPaneNode) => WorkbenchPaneNode,
): WorkbenchPaneNode {
  if (node.type === 'leaf') return fn(node);
  const nextFirst = mapPaneNode(node.first, fn);
  const nextSecond = mapPaneNode(node.second, fn);
  const updated: WorkbenchSplitNode =
    nextFirst === node.first && nextSecond === node.second
      ? node
      : { ...node, first: nextFirst, second: nextSecond };
  return fn(updated);
}

function sanitizePersistedPaneNode(
  raw: unknown,
  depth: number = 0,
): WorkbenchPaneNode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || depth > 8) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'leaf') {
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : WORKBENCH_DEFAULT_PANE_ID;
    const tabKeys = Array.isArray(obj.tabKeys)
      ? obj.tabKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : [];
    const activeTabKey =
      typeof obj.activeTabKey === 'string' && obj.activeTabKey.trim() ? obj.activeTabKey.trim() : null;
    return { type: 'leaf', id, tabKeys, activeTabKey };
  }
  if (obj.type === 'split') {
    const direction: WorkbenchSplitDirection = obj.direction === 'vertical' ? 'vertical' : 'horizontal';
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : 'split-1';
    const rawRatio = Number(obj.ratio);
    const ratio = Number.isFinite(rawRatio)
      ? Math.round(clamp(rawRatio, WORKBENCH_SPLIT_RATIO_MIN, WORKBENCH_SPLIT_RATIO_MAX) * 10_000) / 10_000
      : 0.5;
    const first = sanitizePersistedPaneNode(obj.first, depth + 1);
    const second = sanitizePersistedPaneNode(obj.second, depth + 1);
    if (first && second) return { type: 'split', id, direction, ratio, first, second };
    return first ?? second;
  }
  return null;
}

function pickBestTabKeyForLeaf(tabKeys: string[], tabsByKey: Map<string, SideTab>): string | null {
  if (!tabKeys.length) return null;
  let bestKey: string | null = null;
  let bestAt = -1;
  for (const key of tabKeys) {
    const tab = tabsByKey.get(key);
    if (!tab) continue;
    const at = Number(tab.lastActiveAt) || 0;
    if (at > bestAt) {
      bestAt = at;
      bestKey = key;
    }
  }
  return bestKey ?? tabKeys[tabKeys.length - 1] ?? null;
}

function pruneAndNormalizeTree(
  node: WorkbenchPaneNode,
  validKeySet: Set<string>,
  seenKeys: Set<string>,
  tabsByKey: Map<string, SideTab>,
  usedLeafIds: Set<string>,
): WorkbenchPaneNode | null {
  if (node.type === 'leaf') {
    const tabKeys: string[] = [];
    for (const k of node.tabKeys) {
      if (validKeySet.has(k) && !seenKeys.has(k)) {
        seenKeys.add(k);
        tabKeys.push(k);
      }
    }
    if (tabKeys.length === 0) return null;
    let id = node.id || WORKBENCH_DEFAULT_PANE_ID;
    if (usedLeafIds.has(id)) {
      let n = 1;
      while (usedLeafIds.has(`pane-${n}`)) n += 1;
      id = `pane-${n}`;
    }
    usedLeafIds.add(id);
    const activeTabKey =
      node.activeTabKey && tabKeys.includes(node.activeTabKey)
        ? node.activeTabKey
        : pickBestTabKeyForLeaf(tabKeys, tabsByKey);
    return { type: 'leaf', id, tabKeys, activeTabKey };
  }

  const first = pruneAndNormalizeTree(node.first, validKeySet, seenKeys, tabsByKey, usedLeafIds);
  const second = pruneAndNormalizeTree(node.second, validKeySet, seenKeys, tabsByKey, usedLeafIds);
  if (!first && !second) return null;
  if (!first) return second;
  if (!second) return first;
  const rawRatio = Number(node.ratio);
  const ratio = Number.isFinite(rawRatio)
    ? Math.round(clamp(rawRatio, WORKBENCH_SPLIT_RATIO_MIN, WORKBENCH_SPLIT_RATIO_MAX) * 10_000) / 10_000
    : 0.5;
  return {
    type: 'split',
    id: node.id || 'split-1',
    direction: node.direction === 'vertical' ? 'vertical' : 'horizontal',
    ratio,
    first,
    second,
  };
}

function enforceMaxWorkbenchLeaves(
  root: WorkbenchPaneNode,
  tabsByKey: Map<string, SideTab>,
): WorkbenchPaneNode {
  let current = root;
  let leaves = getWorkbenchLeaves(current);
  while (leaves.length > WORKBENCH_MAX_PANES) {
    const dropLeaf = leaves[leaves.length - 1];
    const absorbLeaf = leaves[leaves.length - 2];
    const mergedKeys = [...absorbLeaf.tabKeys, ...dropLeaf.tabKeys];
    const nextAbsorb: WorkbenchLeafPane = {
      ...absorbLeaf,
      tabKeys: mergedKeys,
      activeTabKey: absorbLeaf.activeTabKey ?? pickBestTabKeyForLeaf(mergedKeys, tabsByKey),
    };
    const withoutDrop = removeLeafById(current, dropLeaf.id);
    if (!withoutDrop) break;
    current = mapPaneNode(withoutDrop, (n) => (n.type === 'leaf' && n.id === absorbLeaf.id ? nextAbsorb : n));
    leaves = getWorkbenchLeaves(current);
  }
  return current;
}

function removeLeafById(node: WorkbenchPaneNode, leafId: string): WorkbenchPaneNode | null {
  if (node.type === 'leaf') {
    return node.id === leafId ? null : node;
  }
  const first = removeLeafById(node.first, leafId);
  const second = removeLeafById(node.second, leafId);
  if (!first && !second) return null;
  if (!first) return second;
  if (!second) return first;
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

function normalizePaneLayout(
  tabs: SideTab[],
  rawLayout: WorkbenchPaneNode | null | undefined,
  preferredFocusedPaneId: string | null | undefined,
  preferredActiveTabKey: string | null | undefined,
  showingIndex: boolean,
): { paneLayout: WorkbenchPaneNode; focusedPaneId: string; activeTabKey: string | null } {
  if (tabs.length === 0) {
    return {
      paneLayout: makeEmptyLeaf(WORKBENCH_DEFAULT_PANE_ID),
      focusedPaneId: WORKBENCH_DEFAULT_PANE_ID,
      activeTabKey: null,
    };
  }

  const tabsByKey = new Map<string, SideTab>();
  const validKeySet = new Set<string>();
  for (const tab of tabs) {
    tabsByKey.set(tab.key, tab);
    validKeySet.add(tab.key);
  }

  const seenKeys = new Set<string>();
  const usedLeafIds = new Set<string>();
  let root: WorkbenchPaneNode | null = rawLayout
    ? pruneAndNormalizeTree(rawLayout, validKeySet, seenKeys, tabsByKey, usedLeafIds)
    : null;

  const missingKeys = tabs.map((t) => t.key).filter((k) => !seenKeys.has(k));

  if (!root) {
    const active =
      preferredActiveTabKey && validKeySet.has(preferredActiveTabKey)
        ? preferredActiveTabKey
        : pickBestTabKeyForLeaf(tabs.map((t) => t.key), tabsByKey);
    root = {
      type: 'leaf',
      id: WORKBENCH_DEFAULT_PANE_ID,
      tabKeys: tabs.map((t) => t.key),
      activeTabKey: active,
    };
  } else if (missingKeys.length > 0) {
    const leaves = getWorkbenchLeaves(root);
    const targetLeaf =
      (preferredFocusedPaneId && leaves.find((l) => l.id === preferredFocusedPaneId)) ||
      leaves[0];
    root = mapPaneNode(root, (n) => {
      if (n.type === 'leaf' && n.id === targetLeaf.id) {
        const nextKeys = [...n.tabKeys, ...missingKeys];
        return {
          ...n,
          tabKeys: nextKeys,
          activeTabKey:
            n.activeTabKey && nextKeys.includes(n.activeTabKey)
              ? n.activeTabKey
              : pickBestTabKeyForLeaf(nextKeys, tabsByKey),
        };
      }
      return n;
    });
  }

  root = enforceMaxWorkbenchLeaves(root, tabsByKey);

  const leaves = getWorkbenchLeaves(root);
  let focusedLeaf: WorkbenchLeafPane =
    (preferredFocusedPaneId && leaves.find((l) => l.id === preferredFocusedPaneId)) ||
    (preferredActiveTabKey && leaves.find((l) => l.tabKeys.includes(preferredActiveTabKey))) ||
    leaves[0];

  if (!showingIndex && preferredActiveTabKey && validKeySet.has(preferredActiveTabKey)) {
    const owner = leaves.find((l) => l.tabKeys.includes(preferredActiveTabKey));
    if (owner) {
      focusedLeaf = owner;
      if (owner.activeTabKey !== preferredActiveTabKey) {
        root = mapPaneNode(root, (n) =>
          n.type === 'leaf' && n.id === owner.id
            ? { ...n, activeTabKey: preferredActiveTabKey }
            : n,
        );
        focusedLeaf = findWorkbenchLeaf(root, owner.id) ?? owner;
      }
    }
  }

  return {
    paneLayout: root,
    focusedPaneId: focusedLeaf.id,
    activeTabKey: showingIndex ? null : focusedLeaf.activeTabKey,
  };
}

export function getSidePanelPaneLayout(state: SidePanelState): WorkbenchPaneNode {
  return createSidePanelState(state).paneLayout!;
}

export function isWorkbenchSplit(state: SidePanelState): boolean {
  if (state.showingIndex) return false;
  return getWorkbenchLeaves(getSidePanelPaneLayout(state)).length > 1;
}

export function createSidePanelState(initial: Partial<SidePanelState> = {}): SidePanelState {
  const tabs = Array.isArray(initial.tabs) ? [...initial.tabs] : [];
  const showingIndex = initial.showingIndex ?? !initial.activeTabKey;
  const normalized = normalizePaneLayout(
    tabs,
    initial.paneLayout,
    initial.focusedPaneId,
    initial.activeTabKey ?? null,
    showingIndex,
  );
  return {
    panelOpen: initial.panelOpen ?? true,
    openedFromClosed: initial.openedFromClosed ?? false,
    indexTab: initial.indexTab ?? 'threads',
    showingIndex,
    tabs,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: initial.lastActiveTabKey ?? normalized.activeTabKey ?? (tabs[tabs.length - 1]?.key ?? null),
    confirmCloseTabKey: initial.confirmCloseTabKey ?? null,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
  };
}

function findTabIndex(tabs: SideTab[], keyOrId: string): number {
  return tabs.findIndex((t) => t.key === keyOrId || t.id === keyOrId);
}

function collectActivePaneTabKeys(
  node: WorkbenchPaneNode | null | undefined,
  extraKey?: string | null,
): Set<string> {
  const keys = new Set<string>();
  if (extraKey) keys.add(extraKey);
  for (const leaf of getWorkbenchLeaves(node)) {
    if (leaf.activeTabKey) keys.add(leaf.activeTabKey);
  }
  return keys;
}

/**
 * Evicts the oldest clean tab(s) until `tabs.length <= targetCount`, respecting:
 * 1. Never evict dirty tabs (unsaved edits) or `hardProtectedKeys`.
 * 2. Prefer evicting unpinned hidden tabs first, then pinned hidden tabs,
 *    and only fall back to visible active tabs when no hidden clean tab exists.
 * Returns `null` if capacity cannot be freed without dropping dirty/hard-protected tabs.
 */
function evictTabsToCapacity(
  tabs: SideTab[],
  targetCount: number,
  opts: {
    softProtectedKeys?: Set<string>;
    hardProtectedKeys?: Set<string>;
  } = {},
): SideTab[] | null {
  const limit = Math.max(0, targetCount);
  if (tabs.length <= limit) return [...tabs];

  const next = [...tabs];
  const soft = opts.softProtectedKeys ?? new Set<string>();
  const hard = opts.hardProtectedKeys ?? new Set<string>();

  while (next.length > limit) {
    let evictIdx = -1;
    let oldestAt = Infinity;

    for (let i = 0; i < next.length; i++) {
      const t = next[i];
      if (t.dirty || t.pinned || soft.has(t.key) || hard.has(t.key)) continue;
      if (t.lastActiveAt < oldestAt) {
        oldestAt = t.lastActiveAt;
        evictIdx = i;
      }
    }
    if (evictIdx < 0) {
      for (let i = 0; i < next.length; i++) {
        const t = next[i];
        if (t.dirty || soft.has(t.key) || hard.has(t.key)) continue;
        if (t.lastActiveAt < oldestAt) {
          oldestAt = t.lastActiveAt;
          evictIdx = i;
        }
      }
    }
    if (evictIdx < 0) {
      for (let i = 0; i < next.length; i++) {
        const t = next[i];
        if (t.dirty || hard.has(t.key)) continue;
        if (t.lastActiveAt < oldestAt) {
          oldestAt = t.lastActiveAt;
          evictIdx = i;
        }
      }
    }
    if (evictIdx < 0) {
      return null;
    }
    next.splice(evictIdx, 1);
  }
  return next;
}

function pickNextActiveTabKey(remaining: SideTab[], removedIdx: number): string | null {
  if (!remaining.length) return null;
  let best: SideTab | null = null;
  let bestAt = -1;
  for (const tab of remaining) {
    const at = Number(tab.lastActiveAt) || 0;
    if (at > bestAt) {
      bestAt = at;
      best = tab;
    }
  }
  if (best && bestAt > 0) return best.key;
  if (removedIdx < remaining.length) return remaining[removedIdx].key;
  return remaining[remaining.length - 1].key;
}

export interface OpenSideTabInput {
  kind: SideTabKind;
  id: string;
  key?: string;
  title?: string;
  pinned?: boolean;
  dirty?: boolean;
  payload?: Record<string, unknown>;
}

export function openSideTab(
  state: SidePanelState,
  input: OpenSideTabInput,
  opts: {
    now?: number;
    insertAdjacent?: boolean;
    maxTabs?: number;
    paneId?: string;
  } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const now = opts.now ?? Date.now();
  const key = input.key || makeSideTabKey(input.kind, input.id);
  if (!key) return base;

  const wasClosed = !base.panelOpen;
  const existingIdx = findTabIndex(base.tabs, key);

  if (existingIdx >= 0) {
    const existing = base.tabs[existingIdx];
    const updated: SideTab = {
      ...existing,
      ...(input.title ? { title: input.title } : {}),
      ...(input.pinned !== undefined ? { pinned: Boolean(input.pinned) } : {}),
      ...(input.dirty !== undefined ? { dirty: Boolean(input.dirty) } : {}),
      ...(input.payload ? { payload: { ...(existing.payload || {}), ...input.payload } } : {}),
      missing: false,
      lastActiveAt: now,
    };
    const nextTabs = [...base.tabs];
    nextTabs[existingIdx] = updated;
    const owner = findWorkbenchLeafByTabKey(base.paneLayout, updated.key);
    const nextLayout = owner
      ? mapPaneNode(base.paneLayout!, (n) =>
          n.type === 'leaf' && n.id === owner.id ? { ...n, activeTabKey: updated.key } : n,
        )
      : base.paneLayout;
    const normalized = normalizePaneLayout(
      nextTabs,
      nextLayout,
      owner?.id ?? base.focusedPaneId,
      updated.key,
      false,
    );
    return {
      ...base,
      panelOpen: true,
      openedFromClosed: wasClosed ? base.tabs.length === 0 : base.openedFromClosed,
      showingIndex: false,
      tabs: nextTabs,
      activeTabKey: normalized.activeTabKey,
      lastActiveTabKey: updated.key,
      confirmCloseTabKey: null,
      paneLayout: normalized.paneLayout,
      focusedPaneId: normalized.focusedPaneId,
    };
  }

  const maxTabs = Math.max(1, opts.maxTabs ?? SIDE_TABS_MAX);
  const trimmedTabs = evictTabsToCapacity(base.tabs, maxTabs - 1, {
    softProtectedKeys: collectActivePaneTabKeys(base.paneLayout, base.activeTabKey),
  });
  if (!trimmedTabs) {
    // All open tabs have unsaved edits: refuse to silently drop user drafts
    return base;
  }
  const nextTabs = trimmedTabs;

  const newTab: SideTab = {
    key,
    kind: input.kind,
    id: input.id,
    title: input.title || input.id.split('/').pop() || input.id,
    pinned: input.pinned ?? true,
    dirty: Boolean(input.dirty),
    missing: false,
    lastActiveAt: now,
    ...(input.payload ? { payload: { ...input.payload } } : {}),
  };

  if (opts.insertAdjacent && base.activeTabKey) {
    const activeIdx = findTabIndex(nextTabs, base.activeTabKey);
    if (activeIdx >= 0) nextTabs.splice(activeIdx + 1, 0, newTab);
    else nextTabs.push(newTab);
  } else {
    nextTabs.push(newTab);
  }

  const inferredIndexTab: IndexTab =
    input.kind === 'thread' || input.kind === 'diff' || input.kind === 'helper'
      ? 'threads'
      : input.kind === 'memory'
        ? base.indexTab === 'memory'
          ? 'memory'
          : base.indexTab
        : base.indexTab;

  const targetLeafId =
    (opts.paneId && findWorkbenchLeaf(base.paneLayout, opts.paneId)?.id) ||
    base.focusedPaneId ||
    WORKBENCH_DEFAULT_PANE_ID;

  const nextLayout = base.paneLayout
    ? mapPaneNode(base.paneLayout, (n) => {
        if (n.type !== 'leaf' || n.id !== targetLeafId) return n;
        const keys = [...n.tabKeys];
        if (opts.insertAdjacent && n.activeTabKey) {
          const curIdx = keys.indexOf(n.activeTabKey);
          if (curIdx >= 0) keys.splice(curIdx + 1, 0, newTab.key);
          else keys.push(newTab.key);
        } else {
          keys.push(newTab.key);
        }
        return { ...n, tabKeys: keys, activeTabKey: newTab.key };
      })
    : undefined;

  const normalized = normalizePaneLayout(nextTabs, nextLayout, targetLeafId, newTab.key, false);

  return {
    ...base,
    panelOpen: true,
    openedFromClosed: wasClosed && base.tabs.length === 0,
    indexTab: inferredIndexTab,
    showingIndex: false,
    tabs: nextTabs,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: newTab.key,
    confirmCloseTabKey: null,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
  };
}

export function activateSideTab(
  state: SidePanelState,
  tabKeyOrId: string,
  opts: { now?: number } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const idx = findTabIndex(base.tabs, tabKeyOrId);
  if (idx < 0) return base;

  const now = opts.now ?? Date.now();
  const updated: SideTab = { ...base.tabs[idx], lastActiveAt: now };
  const nextTabs = [...base.tabs];
  nextTabs[idx] = updated;

  const owner = findWorkbenchLeafByTabKey(base.paneLayout, updated.key);
  const nextLayout = owner
    ? mapPaneNode(base.paneLayout!, (n) =>
        n.type === 'leaf' && n.id === owner.id ? { ...n, activeTabKey: updated.key } : n,
      )
    : base.paneLayout;
  const normalized = normalizePaneLayout(
    nextTabs,
    nextLayout,
    owner?.id ?? base.focusedPaneId,
    updated.key,
    false,
  );

  return {
    ...base,
    panelOpen: true,
    showingIndex: false,
    tabs: nextTabs,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: updated.key,
    confirmCloseTabKey: null,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
  };
}

export function pinSideTab(
  state: SidePanelState,
  tabKeyOrId: string,
  pinned: boolean = true,
): SidePanelState {
  const base = createSidePanelState(state);
  const idx = findTabIndex(base.tabs, tabKeyOrId);
  if (idx < 0) return base;
  const nextTabs = [...base.tabs];
  nextTabs[idx] = { ...nextTabs[idx], pinned };
  return { ...base, tabs: nextTabs };
}

export function updateSideTab(
  state: SidePanelState,
  tabKeyOrId: string,
  patch: Partial<Omit<SideTab, 'key' | 'kind' | 'id'>>,
): SidePanelState {
  const base = createSidePanelState(state);
  const idx = findTabIndex(base.tabs, tabKeyOrId);
  if (idx < 0) return base;
  const prev = base.tabs[idx];
  const nextTabs = [...base.tabs];
  nextTabs[idx] = {
    ...prev,
    ...patch,
    ...(patch.payload ? { payload: { ...(prev.payload || {}), ...patch.payload } } : {}),
  };
  return { ...base, tabs: nextTabs };
}

export function closeSideTab(
  state: SidePanelState,
  tabKeyOrId: string,
  opts: { force?: boolean; now?: number } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const idx = findTabIndex(base.tabs, tabKeyOrId);
  if (idx < 0) return base;

  const target = base.tabs[idx];
  if (target.dirty && !opts.force) {
    const activated = activateSideTab(base, target.key, { now: opts.now });
    return {
      ...activated,
      confirmCloseTabKey: target.key,
    };
  }

  const nextTabs = [...base.tabs];
  nextTabs.splice(idx, 1);

  if (nextTabs.length === 0) {
    return {
      ...base,
      panelOpen: base.openedFromClosed ? false : base.panelOpen,
      openedFromClosed: false,
      showingIndex: true,
      tabs: [],
      activeTabKey: null,
      lastActiveTabKey: null,
      confirmCloseTabKey: null,
      paneLayout: makeEmptyLeaf(WORKBENCH_DEFAULT_PANE_ID),
      focusedPaneId: WORKBENCH_DEFAULT_PANE_ID,
    };
  }

  const tabsByKey = new Map(nextTabs.map((t) => [t.key, t]));
  const owner = findWorkbenchLeafByTabKey(base.paneLayout, target.key);
  const wasFocusedOwner = owner?.id === base.focusedPaneId;

  // Update the owning leaf's activeTabKey using its remaining tabs; if empty, normalization collapses the split!
  const updatedLayout = owner
    ? mapPaneNode(base.paneLayout!, (n) => {
        if (n.type !== 'leaf' || n.id !== owner.id) return n;
        const removedLocalIdx = n.tabKeys.indexOf(target.key);
        const remainingKeys = n.tabKeys.filter((k) => k !== target.key);
        const remainingTabs = remainingKeys
          .map((k) => tabsByKey.get(k))
          .filter((t): t is SideTab => Boolean(t));
        const nextLeafActive =
          n.activeTabKey === target.key
            ? pickNextActiveTabKey(remainingTabs, Math.max(0, removedLocalIdx))
            : n.activeTabKey;
        return { ...n, tabKeys: remainingKeys, activeTabKey: nextLeafActive };
      })
    : base.paneLayout;

  const preferredPane = wasFocusedOwner ? owner?.id : base.focusedPaneId;
  const preferredActive =
    !base.showingIndex && base.activeTabKey !== target.key
      ? base.activeTabKey
      : null;

  const normalized = normalizePaneLayout(
    nextTabs,
    updatedLayout,
    preferredPane,
    preferredActive,
    base.showingIndex,
  );

  const nextActiveKey = normalized.activeTabKey;
  const nextLastKey =
    base.lastActiveTabKey === target.key
      ? nextActiveKey || pickNextActiveTabKey(nextTabs, idx)
      : base.lastActiveTabKey;

  return {
    ...base,
    showingIndex: base.showingIndex ? true : nextActiveKey === null,
    tabs: nextTabs,
    activeTabKey: base.showingIndex ? null : nextActiveKey,
    lastActiveTabKey: nextLastKey,
    confirmCloseTabKey: base.confirmCloseTabKey === target.key ? null : base.confirmCloseTabKey,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
  };
}

export function closeOtherSideTabs(
  state: SidePanelState,
  keepTabKeyOrId: string,
  opts: { force?: boolean; paneOnly?: boolean } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const keepIdx = findTabIndex(base.tabs, keepTabKeyOrId);
  if (keepIdx < 0) return base;
  const keepKey = base.tabs[keepIdx].key;
  const owner = findWorkbenchLeafByTabKey(base.paneLayout, keepKey);
  const ownerKeySet = opts.paneOnly && owner ? new Set(owner.tabKeys) : null;

  const kept = base.tabs.filter((t) => {
    if (t.key === keepKey) return true;
    if (ownerKeySet && !ownerKeySet.has(t.key)) return true;
    return !opts.force && Boolean(t.dirty);
  });
  const normalized = normalizePaneLayout(kept, base.paneLayout, owner?.id ?? base.focusedPaneId, keepKey, false);
  return {
    ...base,
    showingIndex: false,
    tabs: kept,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: keepKey,
    confirmCloseTabKey: null,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
  };
}

export function closeRightSideTabs(
  state: SidePanelState,
  fromTabKeyOrId: string,
  opts: { force?: boolean; paneOnly?: boolean } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const fromIdx = findTabIndex(base.tabs, fromTabKeyOrId);
  if (fromIdx < 0) return base;
  const fromKey = base.tabs[fromIdx].key;
  const owner = findWorkbenchLeafByTabKey(base.paneLayout, fromKey);

  let kept: SideTab[];
  if (opts.paneOnly && owner) {
    const localIdx = owner.tabKeys.indexOf(fromKey);
    const toRemove = new Set(owner.tabKeys.slice(localIdx + 1));
    kept = base.tabs.filter((t) => !toRemove.has(t.key) || (!opts.force && t.dirty));
  } else {
    kept = base.tabs.filter((t, i) => i <= fromIdx || (!opts.force && t.dirty));
  }

  const activeStillPresent = kept.some((t) => t.key === base.activeTabKey);
  const nextActiveKey = activeStillPresent ? base.activeTabKey : fromKey;
  const normalized = normalizePaneLayout(
    kept,
    base.paneLayout,
    owner?.id ?? base.focusedPaneId,
    base.showingIndex ? null : nextActiveKey,
    base.showingIndex,
  );

  return {
    ...base,
    tabs: kept,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: nextActiveKey,
    confirmCloseTabKey: null,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
  };
}

export function closeAllSideTabs(
  state: SidePanelState,
  opts: { force?: boolean } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const kept = opts.force ? [] : base.tabs.filter((t) => t.dirty);
  if (kept.length === 0) {
    return {
      ...base,
      showingIndex: true,
      tabs: [],
      activeTabKey: null,
      lastActiveTabKey: null,
      confirmCloseTabKey: null,
      paneLayout: makeEmptyLeaf(WORKBENCH_DEFAULT_PANE_ID),
      focusedPaneId: WORKBENCH_DEFAULT_PANE_ID,
    };
  }
  const nextActive = pickNextActiveTabKey(kept, 0);
  const normalized = normalizePaneLayout(kept, base.paneLayout, base.focusedPaneId, nextActive, false);
  return {
    ...base,
    showingIndex: false,
    tabs: kept,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: normalized.activeTabKey,
    confirmCloseTabKey: kept[0].key,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
  };
}

export function cycleSideTab(
  state: SidePanelState,
  delta: number = 1,
  opts: { now?: number } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const len = base.tabs.length;
  if (!len) return base;
  const curIdx = base.activeTabKey ? findTabIndex(base.tabs, base.activeTabKey) : -1;
  const nextIdx =
    curIdx < 0 ? (delta >= 0 ? 0 : len - 1) : (((curIdx + delta) % len) + len) % len;
  return activateSideTab(base, base.tabs[nextIdx].key, opts);
}

// ---- Multi-Pane Internal Workbench Split Operations -------------------------

function nextUniqueLauncherId(tabs: SideTab[]): string {
  const used = new Set(tabs.filter((t) => t.kind === 'launcher').map((t) => t.id));
  if (!used.has(LAUNCHER_TAB_ID)) return LAUNCHER_TAB_ID;
  let idx = 2;
  while (used.has(`${LAUNCHER_TAB_ID}-${idx}`)) idx += 1;
  return `${LAUNCHER_TAB_ID}-${idx}`;
}

export interface WorkbenchDropZoneOptions {
  /** Horizontal (left/right) edge trigger ratio (default 0.36; or 0.44 when `preferSplit` is true). */
  horizontalEdgeRatio?: number;
  /** Vertical (top/bottom) edge trigger ratio (default 0.24; or 0.20 when `preferSplit` is true). */
  verticalEdgeRatio?: number;
  /**
   * When true (dragging a tab into its own pane where center drop is a no-op, e.g., single-pane
   * auto-split), widens left/right trigger bands to 44% each so dragging toward either half
   * immediately previews left/right split while keeping top/bottom crisp.
   */
  preferSplit?: boolean;
}

export function detectWorkbenchDropZone(
  localX: number,
  localY: number,
  width: number,
  height: number,
  edgeOrOpts: number | WorkbenchDropZoneOptions = 0.36,
): WorkbenchDropZone {
  if (width <= 0 || height <= 0) return 'center';
  const nx = clamp(localX / width, 0, 1);
  const ny = clamp(localY / height, 0, 1);

  let hEdge: number;
  let vEdge: number;
  if (typeof edgeOrOpts === 'number') {
    hEdge = clamp(edgeOrOpts, 0.05, 0.49);
    vEdge = Math.min(hEdge, 0.26);
  } else {
    const preferSplit = Boolean(edgeOrOpts.preferSplit);
    hEdge = clamp(edgeOrOpts.horizontalEdgeRatio ?? (preferSplit ? 0.44 : 0.36), 0.05, 0.49);
    vEdge = clamp(edgeOrOpts.verticalEdgeRatio ?? (preferSplit ? 0.20 : 0.24), 0.05, 0.49);
  }

  const dLeft = nx;
  const dRight = 1 - nx;
  const dTop = ny;
  const dBottom = 1 - ny;

  const inLeft = dLeft <= hEdge;
  const inRight = dRight <= hEdge;
  const inTop = dTop <= vEdge;
  const inBottom = dBottom <= vEdge;

  if (!inLeft && !inRight && !inTop && !inBottom) {
    return 'center';
  }

  const candidates: Array<{ zone: WorkbenchDropZone; score: number }> = [];
  if (inTop) candidates.push({ zone: 'top', score: dTop / vEdge });
  if (inBottom) candidates.push({ zone: 'bottom', score: dBottom / vEdge });
  if (inLeft) candidates.push({ zone: 'left', score: dLeft / hEdge });
  if (inRight) candidates.push({ zone: 'right', score: dRight / hEdge });

  candidates.sort((a, b) => a.score - b.score);
  return candidates[0].zone;
}

export function reorderSideTab(
  state: SidePanelState,
  params: {
    tabKey: string;
    targetPaneId: string;
    targetIndex: number;
    now?: number;
  },
): SidePanelState {
  const base = createSidePanelState(state);
  const root = base.paneLayout!;
  const tab = base.tabs.find((t) => t.key === params.tabKey);
  if (!tab) return base;
  const sourceLeaf = findWorkbenchLeafByTabKey(root, tab.key);
  const targetLeaf = findWorkbenchLeaf(root, params.targetPaneId);
  if (!sourceLeaf || !targetLeaf) return base;

  const now = params.now ?? Date.now();
  const clampedRawIndex = Math.max(0, Math.min(params.targetIndex, targetLeaf.tabKeys.length));

  if (sourceLeaf.id === targetLeaf.id) {
    const oldIdx = sourceLeaf.tabKeys.indexOf(tab.key);
    if (oldIdx < 0) return base;
    const without = sourceLeaf.tabKeys.filter((k) => k !== tab.key);
    const insertIdx = Math.max(
      0,
      Math.min(clampedRawIndex > oldIdx ? clampedRawIndex - 1 : clampedRawIndex, without.length),
    );
    if (insertIdx === oldIdx) return base;

    const nextPaneKeys = [...without];
    nextPaneKeys.splice(insertIdx, 0, tab.key);

    const paneKeySet = new Set(nextPaneKeys);
    const tabsByKey = new Map(
      base.tabs.map((t) => [t.key, t.key === tab.key ? { ...t, lastActiveAt: now } : t]),
    );
    const orderedPaneTabs = nextPaneKeys
      .map((k) => tabsByKey.get(k))
      .filter((t): t is SideTab => Boolean(t));
    let paneCursor = 0;
    const nextTabs = base.tabs.map((t) =>
      paneKeySet.has(t.key) ? orderedPaneTabs[paneCursor++] : t,
    );

    const nextLayout = mapPaneNode(root, (n) =>
      n.type === 'leaf' && n.id === sourceLeaf.id
        ? { ...n, tabKeys: nextPaneKeys, activeTabKey: tab.key }
        : n,
    );
    const normalized = normalizePaneLayout(nextTabs, nextLayout, sourceLeaf.id, tab.key, false);
    return {
      ...base,
      panelOpen: true,
      showingIndex: false,
      tabs: nextTabs,
      paneLayout: normalized.paneLayout,
      focusedPaneId: normalized.focusedPaneId,
      activeTabKey: normalized.activeTabKey,
      lastActiveTabKey: tab.key,
      confirmCloseTabKey: null,
    };
  }

  // Cross-pane tab bar insertion (auto-collapses source pane if empty via normalizePaneLayout)
  const touchedTabs = base.tabs.map((t) => (t.key === tab.key ? { ...t, lastActiveAt: now } : t));
  const tabsByKey = new Map(touchedTabs.map((t) => [t.key, t]));
  const movedTree = mapPaneNode(root, (n) => {
    if (n.type !== 'leaf') return n;
    if (n.id === sourceLeaf.id) {
      const remaining = n.tabKeys.filter((k) => k !== tab.key);
      return {
        ...n,
        tabKeys: remaining,
        activeTabKey:
          n.activeTabKey === tab.key ? pickBestTabKeyForLeaf(remaining, tabsByKey) : n.activeTabKey,
      };
    }
    if (n.id === targetLeaf.id) {
      const without = n.tabKeys.filter((k) => k !== tab.key);
      const insertIdx = Math.max(0, Math.min(clampedRawIndex, without.length));
      const nextKeys = [...without];
      nextKeys.splice(insertIdx, 0, tab.key);
      return { ...n, tabKeys: nextKeys, activeTabKey: tab.key };
    }
    return n;
  });

  const normalized = normalizePaneLayout(touchedTabs, movedTree, targetLeaf.id, tab.key, false);
  return {
    ...base,
    panelOpen: true,
    showingIndex: false,
    tabs: touchedTabs,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: tab.key,
    confirmCloseTabKey: null,
  };
}

export function focusWorkbenchPane(
  state: SidePanelState,
  paneId: string,
  opts: { now?: number } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const leaf = findWorkbenchLeaf(base.paneLayout, paneId);
  if (!leaf) return base;
  const activeKey = leaf.activeTabKey ?? leaf.tabKeys[leaf.tabKeys.length - 1] ?? null;
  if (!activeKey) return base;
  const now = opts.now ?? Date.now();
  const nextTabs = base.tabs.map((t) => (t.key === activeKey ? { ...t, lastActiveAt: now } : t));
  return {
    ...base,
    showingIndex: false,
    tabs: nextTabs,
    focusedPaneId: leaf.id,
    activeTabKey: activeKey,
    lastActiveTabKey: activeKey,
  };
}

export function activateTabInPane(
  state: SidePanelState,
  paneId: string,
  tabKey: string,
  opts: { now?: number } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const leaf = findWorkbenchLeaf(base.paneLayout, paneId);
  if (!leaf || !leaf.tabKeys.includes(tabKey)) {
    return activateSideTab(base, tabKey, opts);
  }
  const now = opts.now ?? Date.now();
  const nextTabs = base.tabs.map((t) => (t.key === tabKey ? { ...t, lastActiveAt: now } : t));
  const nextLayout = mapPaneNode(base.paneLayout!, (n) =>
    n.type === 'leaf' && n.id === paneId ? { ...n, activeTabKey: tabKey } : n,
  );
  return {
    ...base,
    panelOpen: true,
    showingIndex: false,
    tabs: nextTabs,
    paneLayout: nextLayout,
    focusedPaneId: paneId,
    activeTabKey: tabKey,
    lastActiveTabKey: tabKey,
    confirmCloseTabKey: null,
  };
}

export function resizeWorkbenchSplit(
  state: SidePanelState,
  splitId: string,
  ratio: number,
): SidePanelState {
  const base = createSidePanelState(state);
  if (!Number.isFinite(ratio) || !base.paneLayout) return base;
  const clamped =
    Math.round(clamp(ratio, WORKBENCH_SPLIT_RATIO_MIN, WORKBENCH_SPLIT_RATIO_MAX) * 10_000) / 10_000;
  let changed = false;
  const nextLayout = mapPaneNode(base.paneLayout, (n) => {
    if (n.type === 'split' && n.id === splitId && n.ratio !== clamped) {
      changed = true;
      return { ...n, ratio: clamped };
    }
    return n;
  });
  return changed ? { ...base, paneLayout: nextLayout } : base;
}

export function resetWorkbenchSplitRatio(state: SidePanelState, splitId: string): SidePanelState {
  return resizeWorkbenchSplit(state, splitId, 0.5);
}

export function mergeWorkbenchPanes(
  state: SidePanelState,
  keepPaneId?: string,
): SidePanelState {
  const base = createSidePanelState(state);
  if (!base.tabs.length) return base;
  const leaves = getWorkbenchLeaves(base.paneLayout);
  if (leaves.length <= 1) return base;

  const preferredLeaf =
    (keepPaneId && leaves.find((l) => l.id === keepPaneId)) ||
    leaves.find((l) => l.id === base.focusedPaneId) ||
    leaves[0];
  const mergedKeys: string[] = [];
  const seen = new Set<string>();
  for (const leaf of leaves) {
    for (const k of leaf.tabKeys) {
      if (!seen.has(k)) {
        seen.add(k);
        mergedKeys.push(k);
      }
    }
  }
  const activeKey =
    (preferredLeaf.activeTabKey && seen.has(preferredLeaf.activeTabKey)
      ? preferredLeaf.activeTabKey
      : base.activeTabKey && seen.has(base.activeTabKey)
        ? base.activeTabKey
        : mergedKeys[mergedKeys.length - 1]) ?? null;

  const singleLeaf: WorkbenchLeafPane = {
    type: 'leaf',
    id: WORKBENCH_DEFAULT_PANE_ID,
    tabKeys: mergedKeys,
    activeTabKey: activeKey,
  };
  return {
    ...base,
    showingIndex: false,
    paneLayout: singleLeaf,
    focusedPaneId: singleLeaf.id,
    activeTabKey: activeKey,
    lastActiveTabKey: activeKey ?? base.lastActiveTabKey,
  };
}

export function dropSideTab(
  state: SidePanelState,
  params: {
    tabKey: string;
    targetPaneId: string | 'root';
    zone: WorkbenchDropZone;
    now?: number;
    launcherTitle?: string;
  },
): SidePanelState {
  const base = createSidePanelState(state);
  const root = base.paneLayout!;
  const tab = base.tabs.find((t) => t.key === params.tabKey);
  if (!tab) return base;
  const sourceLeaf = findWorkbenchLeafByTabKey(root, tab.key);
  if (!sourceLeaf) return base;

  const now = params.now ?? Date.now();
  const touchedTabs = base.tabs.map((t) => (t.key === tab.key ? { ...t, lastActiveAt: now } : t));
  const tabsByKey = new Map(touchedTabs.map((t) => [t.key, t]));

  // Center drop: move tab into another existing pane without splitting
  if (params.zone === 'center') {
    if (params.targetPaneId === 'root' || params.targetPaneId === sourceLeaf.id) {
      return activateTabInPane(base, sourceLeaf.id, tab.key, { now });
    }
    const targetLeaf = findWorkbenchLeaf(root, params.targetPaneId);
    if (!targetLeaf) return base;

    const movedTree = mapPaneNode(root, (n) => {
      if (n.type !== 'leaf') return n;
      if (n.id === sourceLeaf.id) {
        const remaining = n.tabKeys.filter((k) => k !== tab.key);
        return {
          ...n,
          tabKeys: remaining,
          activeTabKey:
            n.activeTabKey === tab.key ? pickBestTabKeyForLeaf(remaining, tabsByKey) : n.activeTabKey,
        };
      }
      if (n.id === targetLeaf.id) {
        const nextKeys = [...n.tabKeys.filter((k) => k !== tab.key), tab.key];
        return { ...n, tabKeys: nextKeys, activeTabKey: tab.key };
      }
      return n;
    });

    const normalized = normalizePaneLayout(touchedTabs, movedTree, targetLeaf.id, tab.key, false);
    return {
      ...base,
      panelOpen: true,
      showingIndex: false,
      tabs: touchedTabs,
      paneLayout: normalized.paneLayout,
      focusedPaneId: normalized.focusedPaneId,
      activeTabKey: normalized.activeTabKey,
      lastActiveTabKey: tab.key,
      confirmCloseTabKey: null,
    };
  }

  // Edge drop: split left/right/top/bottom
  const direction: WorkbenchSplitDirection =
    params.zone === 'left' || params.zone === 'right' ? 'horizontal' : 'vertical';
  const placeFirst = params.zone === 'left' || params.zone === 'top';
  const leaves = getWorkbenchLeaves(root);

  // Special case: dragging the sole tab in a 1-pane workbench to an edge creates a companion launcher pane
  if (leaves.length === 1 && sourceLeaf.tabKeys.length === 1) {
    const trimmedTabs = evictTabsToCapacity(touchedTabs, SIDE_TABS_MAX - 1, {
      softProtectedKeys: collectActivePaneTabKeys(root, base.activeTabKey),
      hardProtectedKeys: new Set([tab.key]),
    });
    if (!trimmedTabs) return base;
    const launcherId = nextUniqueLauncherId(trimmedTabs);
    const launcherKey = makeSideTabKey('launcher', launcherId);
    const launcherTab: SideTab = {
      key: launcherKey,
      kind: 'launcher',
      id: launcherId,
      title: params.launcherTitle || 'New tab',
      pinned: true,
      dirty: false,
      missing: false,
      lastActiveAt: Math.max(1, now - 1),
    };
    const nextTabs = [...trimmedTabs, launcherTab];
    const draggedLeaf: WorkbenchLeafPane = {
      type: 'leaf',
      id: nextUniqueNodeId(root, 'pane'),
      tabKeys: [tab.key],
      activeTabKey: tab.key,
    };
    const companionLeaf: WorkbenchLeafPane = {
      type: 'leaf',
      id: sourceLeaf.id,
      tabKeys: [launcherKey],
      activeTabKey: launcherKey,
    };
    const splitNode: WorkbenchSplitNode = {
      type: 'split',
      id: nextUniqueNodeId(root, 'split'),
      direction,
      ratio: 0.5,
      first: placeFirst ? draggedLeaf : companionLeaf,
      second: placeFirst ? companionLeaf : draggedLeaf,
    };
    const normalized = normalizePaneLayout(nextTabs, splitNode, draggedLeaf.id, tab.key, false);
    return {
      ...base,
      panelOpen: true,
      showingIndex: false,
      tabs: nextTabs,
      paneLayout: normalized.paneLayout,
      focusedPaneId: normalized.focusedPaneId,
      activeTabKey: normalized.activeTabKey,
      lastActiveTabKey: tab.key,
      confirmCloseTabKey: null,
    };
  }

  // Will this split increase the total pane count?
  const willCollapseSource = sourceLeaf.tabKeys.length === 1 && params.targetPaneId !== sourceLeaf.id;
  const projectedLeaves = willCollapseSource ? leaves.length : leaves.length + 1;
  if (projectedLeaves > WORKBENCH_MAX_PANES) {
    // Gracefully degrade to moving into the target pane when max panes is reached
    if (params.targetPaneId !== 'root' && params.targetPaneId !== sourceLeaf.id) {
      return dropSideTab(base, { ...params, zone: 'center' });
    }
    return base;
  }

  // Remove tab from source leaf; collapse source leaf if it became empty
  const withoutTabRaw = mapPaneNode(root, (n) => {
    if (n.type !== 'leaf' || n.id !== sourceLeaf.id) return n;
    const remaining = n.tabKeys.filter((k) => k !== tab.key);
    return {
      ...n,
      tabKeys: remaining,
      activeTabKey:
        n.activeTabKey === tab.key ? pickBestTabKeyForLeaf(remaining, tabsByKey) : n.activeTabKey,
    };
  });

  // Self-edge split when source leaf has only 1 tab (in an already-split 2-pane workbench)
  if (params.targetPaneId === sourceLeaf.id && sourceLeaf.tabKeys.length === 1) {
    const trimmedTabs = evictTabsToCapacity(touchedTabs, SIDE_TABS_MAX - 1, {
      softProtectedKeys: collectActivePaneTabKeys(root, base.activeTabKey),
      hardProtectedKeys: new Set([tab.key]),
    });
    if (!trimmedTabs) return base;
    const launcherId = nextUniqueLauncherId(trimmedTabs);
    const launcherKey = makeSideTabKey('launcher', launcherId);
    const launcherTab: SideTab = {
      key: launcherKey,
      kind: 'launcher',
      id: launcherId,
      title: params.launcherTitle || 'New tab',
      pinned: true,
      dirty: false,
      missing: false,
      lastActiveAt: Math.max(1, now - 1),
    };
    const nextTabs = [...trimmedTabs, launcherTab];
    const draggedLeaf: WorkbenchLeafPane = {
      type: 'leaf',
      id: nextUniqueNodeId(root, 'pane'),
      tabKeys: [tab.key],
      activeTabKey: tab.key,
    };
    const companionLeaf: WorkbenchLeafPane = {
      type: 'leaf',
      id: sourceLeaf.id,
      tabKeys: [launcherKey],
      activeTabKey: launcherKey,
    };
    const splitId = nextUniqueNodeId(root, 'split');
    const replaced = mapPaneNode(root, (n) => {
      if (n.type !== 'leaf' || n.id !== sourceLeaf.id) return n;
      return {
        type: 'split',
        id: splitId,
        direction,
        ratio: 0.5,
        first: placeFirst ? draggedLeaf : companionLeaf,
        second: placeFirst ? companionLeaf : draggedLeaf,
      };
    });
    const normalized = normalizePaneLayout(nextTabs, replaced, draggedLeaf.id, tab.key, false);
    return {
      ...base,
      panelOpen: true,
      showingIndex: false,
      tabs: nextTabs,
      paneLayout: normalized.paneLayout,
      focusedPaneId: normalized.focusedPaneId,
      activeTabKey: normalized.activeTabKey,
      lastActiveTabKey: tab.key,
      confirmCloseTabKey: null,
    };
  }

  const remainingRoot =
    sourceLeaf.tabKeys.length === 1 ? removeLeafById(withoutTabRaw, sourceLeaf.id) : withoutTabRaw;
  if (!remainingRoot) return base;

  const newLeaf: WorkbenchLeafPane = {
    type: 'leaf',
    id: nextUniqueNodeId(remainingRoot, 'pane'),
    tabKeys: [tab.key],
    activeTabKey: tab.key,
  };
  const splitId = nextUniqueNodeId(remainingRoot, 'split');

  let nextRoot: WorkbenchPaneNode;
  if (params.targetPaneId === 'root') {
    nextRoot = {
      type: 'split',
      id: splitId,
      direction,
      ratio: 0.5,
      first: placeFirst ? newLeaf : remainingRoot,
      second: placeFirst ? remainingRoot : newLeaf,
    };
  } else {
    const targetExists = Boolean(findWorkbenchLeaf(remainingRoot, params.targetPaneId));
    if (!targetExists) {
      nextRoot = {
        type: 'split',
        id: splitId,
        direction,
        ratio: 0.5,
        first: placeFirst ? newLeaf : remainingRoot,
        second: placeFirst ? remainingRoot : newLeaf,
      };
    } else {
      nextRoot = mapPaneNode(remainingRoot, (n) => {
        if (n.type !== 'leaf' || n.id !== params.targetPaneId) return n;
        return {
          type: 'split',
          id: splitId,
          direction,
          ratio: 0.5,
          first: placeFirst ? newLeaf : n,
          second: placeFirst ? n : newLeaf,
        };
      });
    }
  }

  const normalized = normalizePaneLayout(touchedTabs, nextRoot, newLeaf.id, tab.key, false);
  return {
    ...base,
    panelOpen: true,
    showingIndex: false,
    tabs: touchedTabs,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: tab.key,
    confirmCloseTabKey: null,
  };
}

/**
 * Quick action: "Split right" (`horizontal`) or "Split down" (`vertical`).
 * - If the tab's pane has >= 2 tabs, splits `tabKey` out into the new right/bottom pane.
 * - If the tab's pane has 1 tab, keeps `tabKey` on the left/top and opens a fresh launcher in the new right/bottom pane.
 */
export function splitWorkbenchTab(
  state: SidePanelState,
  tabKey: string,
  direction: WorkbenchSplitDirection,
  opts: { now?: number; launcherTitle?: string } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const root = base.paneLayout!;
  const sourceLeaf = findWorkbenchLeafByTabKey(root, tabKey);
  if (!sourceLeaf) return base;
  const leaves = getWorkbenchLeaves(root);
  if (leaves.length >= WORKBENCH_MAX_PANES) return base;

  const now = opts.now ?? Date.now();
  if (sourceLeaf.tabKeys.length >= 2) {
    return dropSideTab(base, {
      tabKey,
      targetPaneId: sourceLeaf.id,
      zone: direction === 'horizontal' ? 'right' : 'bottom',
      now,
      launcherTitle: opts.launcherTitle,
    });
  }

  // 1-tab pane: keep existing tab in first slot, open a fresh launcher in the new second slot
  const trimmedTabs = evictTabsToCapacity(base.tabs, SIDE_TABS_MAX - 1, {
    softProtectedKeys: collectActivePaneTabKeys(root, base.activeTabKey),
    hardProtectedKeys: new Set([tabKey]),
  });
  if (!trimmedTabs) return base;
  const launcherId = nextUniqueLauncherId(trimmedTabs);
  const launcherKey = makeSideTabKey('launcher', launcherId);
  const launcherTab: SideTab = {
    key: launcherKey,
    kind: 'launcher',
    id: launcherId,
    title: opts.launcherTitle || 'New tab',
    pinned: true,
    dirty: false,
    missing: false,
    lastActiveAt: now,
  };
  const nextTabs = [...trimmedTabs, launcherTab];
  const newLeaf: WorkbenchLeafPane = {
    type: 'leaf',
    id: nextUniqueNodeId(root, 'pane'),
    tabKeys: [launcherKey],
    activeTabKey: launcherKey,
  };
  const splitId = nextUniqueNodeId(root, 'split');
  const nextRoot = mapPaneNode(root, (n) => {
    if (n.type !== 'leaf' || n.id !== sourceLeaf.id) return n;
    return {
      type: 'split',
      id: splitId,
      direction,
      ratio: 0.5,
      first: n,
      second: newLeaf,
    };
  });
  const normalized = normalizePaneLayout(nextTabs, nextRoot, newLeaf.id, launcherKey, false);
  return {
    ...base,
    panelOpen: true,
    showingIndex: false,
    tabs: nextTabs,
    paneLayout: normalized.paneLayout,
    focusedPaneId: normalized.focusedPaneId,
    activeTabKey: normalized.activeTabKey,
    lastActiveTabKey: launcherKey,
    confirmCloseTabKey: null,
  };
}

/**
 * `←` button action: steps back to the index view (`Threads | Library | Memory`)
 * while preserving all open tabs in memory, causing `resolvePanelMode` to smoothly shrink to `compact`.
 */
export function backToIndex(state: SidePanelState, indexTab?: IndexTab): SidePanelState {
  const base = createSidePanelState(state);
  const activeTab = base.activeTabKey ? base.tabs.find((t) => t.key === base.activeTabKey) : null;
  const nextIndexTab: IndexTab =
    indexTab ??
    (activeTab?.kind === 'memory'
      ? 'memory'
      : activeTab?.kind === 'doc' || activeTab?.kind === 'repo-file'
        ? 'library'
        : base.indexTab);

  return {
    ...base,
    indexTab: nextIndexTab,
    showingIndex: true,
    lastActiveTabKey: base.activeTabKey ?? base.lastActiveTabKey,
    activeTabKey: null,
    confirmCloseTabKey: null,
  };
}

export function readShowLibraryMemoryTabs(
  storage?: Pick<Storage, 'getItem'> | null,
): boolean {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return false;
  return store.getItem(SHOW_LIBRARY_MEMORY_TABS_KEY) === 'true';
}

export function saveShowLibraryMemoryTabs(
  show: boolean,
  storage?: Pick<Storage, 'setItem'> | null,
): boolean {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (store) {
    store.setItem(SHOW_LIBRARY_MEMORY_TABS_KEY, show ? 'true' : 'false');
  }
  return show;
}

export function openLauncherTab(
  state: SidePanelState,
  title: string = 'New tab',
  opts: { now?: number; paneId?: string } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const targetPaneId =
    (opts.paneId && findWorkbenchLeaf(base.paneLayout, opts.paneId)?.id) ||
    base.focusedPaneId ||
    WORKBENCH_DEFAULT_PANE_ID;
  const targetLeaf = findWorkbenchLeaf(base.paneLayout, targetPaneId);
  if (targetLeaf) {
    const existingLauncherKey = targetLeaf.tabKeys.find((k) => {
      const tb = base.tabs.find((x) => x.key === k);
      return tb?.kind === 'launcher';
    });
    if (existingLauncherKey) {
      return activateTabInPane(base, targetLeaf.id, existingLauncherKey, { now: opts.now });
    }
  }
  const launcherId = nextUniqueLauncherId(base.tabs);
  return openSideTab(
    { ...base, panelOpen: true, showingIndex: false },
    {
      kind: 'launcher',
      id: launcherId,
      title,
      pinned: true,
    },
    { now: opts.now, paneId: targetPaneId },
  );
}

const DEFAULT_TOOL_TAB_IDS: Record<WorkbenchToolKind | 'library-index' | 'memory-index', string> = {
  files: 'workspace',
  browser: 'main',
  'side-chat': 'main',
  terminal: 'project',
  'library-index': 'library',
  'memory-index': 'memory',
};

const DEFAULT_TOOL_TAB_TITLES: Record<WorkbenchToolKind | 'library-index' | 'memory-index', string> = {
  files: 'Files',
  browser: 'Browser',
  'side-chat': 'Side chat',
  terminal: 'Terminal',
  'library-index': 'Library',
  'memory-index': 'Memory',
};

export function openWorkbenchToolTab(
  state: SidePanelState,
  kind: WorkbenchToolKind | 'library-index' | 'memory-index',
  opts: {
    id?: string;
    title?: string;
    payload?: Record<string, unknown>;
    replaceLauncher?: boolean;
    now?: number;
    paneId?: string;
  } = {},
): SidePanelState {
  const base = createSidePanelState(state);
  const id = opts.id || DEFAULT_TOOL_TAB_IDS[kind];
  const title = opts.title || DEFAULT_TOOL_TAB_TITLES[kind];
  const targetKey = makeSideTabKey(kind, id);
  const shouldReplaceLauncher = opts.replaceLauncher !== false;
  const targetPaneId =
    (opts.paneId && findWorkbenchLeaf(base.paneLayout, opts.paneId)?.id) ||
    base.focusedPaneId ||
    WORKBENCH_DEFAULT_PANE_ID;

  if (shouldReplaceLauncher) {
    const targetLeaf = findWorkbenchLeaf(base.paneLayout, targetPaneId);
    const paneLauncherKey = targetLeaf?.tabKeys.find((k) => {
      const tb = base.tabs.find((x) => x.key === k);
      return tb?.kind === 'launcher';
    });
    const fallbackLauncherKey =
      !opts.paneId
        ? base.tabs.find((t) => t.key === makeSideTabKey('launcher', LAUNCHER_TAB_ID))?.key ??
          base.tabs.find((t) => t.kind === 'launcher')?.key
        : undefined;
    const launcherKey = paneLauncherKey ?? fallbackLauncherKey;
    const launcherIdx = launcherKey ? base.tabs.findIndex((t) => t.key === launcherKey) : -1;

    if (launcherKey && launcherIdx >= 0) {
      const launcherOwner = findWorkbenchLeafByTabKey(base.paneLayout, launcherKey);
      const withoutLauncher = base.tabs.filter((t) => t.key !== launcherKey);
      const existingTargetIdx = withoutLauncher.findIndex((t) => t.key === targetKey);
      if (existingTargetIdx >= 0) {
        const cleanedLayout = launcherOwner
          ? mapPaneNode(base.paneLayout!, (n) => {
              if (n.type !== 'leaf' || n.id !== launcherOwner.id) return n;
              return {
                ...n,
                tabKeys: n.tabKeys.filter((k) => k !== launcherKey),
                activeTabKey: n.activeTabKey === launcherKey ? null : n.activeTabKey,
              };
            })
          : base.paneLayout;
        return openSideTab(
          createSidePanelState({
            ...base,
            panelOpen: true,
            showingIndex: false,
            tabs: withoutLauncher,
            paneLayout: cleanedLayout,
            activeTabKey: base.activeTabKey === launcherKey ? targetKey : base.activeTabKey,
          }),
          { kind, id, title, pinned: true, payload: opts.payload },
          { now: opts.now },
        );
      }
      const now = opts.now ?? Date.now();
      const newTab: SideTab = {
        key: targetKey,
        kind,
        id,
        title,
        pinned: true,
        dirty: false,
        missing: false,
        lastActiveAt: now,
        ...(opts.payload ? { payload: { ...opts.payload } } : {}),
      };
      const replacedTabs = [...base.tabs];
      replacedTabs[launcherIdx] = newTab;
      const replacedLayout = launcherOwner
        ? mapPaneNode(base.paneLayout!, (n) => {
            if (n.type !== 'leaf' || n.id !== launcherOwner.id) return n;
            return {
              ...n,
              tabKeys: n.tabKeys.map((k) => (k === launcherKey ? newTab.key : k)),
              activeTabKey: newTab.key,
            };
          })
        : base.paneLayout;
      const normalized = normalizePaneLayout(
        replacedTabs,
        replacedLayout,
        launcherOwner?.id ?? targetPaneId,
        newTab.key,
        false,
      );
      return {
        ...base,
        panelOpen: true,
        showingIndex: false,
        tabs: replacedTabs,
        activeTabKey: normalized.activeTabKey,
        lastActiveTabKey: newTab.key,
        confirmCloseTabKey: null,
        paneLayout: normalized.paneLayout,
        focusedPaneId: normalized.focusedPaneId,
      };
    }
  }

  return openSideTab(
    { ...base, panelOpen: true, showingIndex: false },
    { kind, id, title, pinned: true, payload: opts.payload },
    { now: opts.now, paneId: targetPaneId },
  );
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    closest?: (selector: string) => unknown;
    getAttribute?: (name: string) => string | null;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true') {
    return true;
  }
  if (typeof el.closest === 'function') {
    if (el.closest('input, textarea, select, [contenteditable="true"]')) return true;
  }
  return false;
}

export function matchWorkbenchShortcut(
  e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key' | 'code' | 'target'> & {
    isComposing?: boolean;
  },
): WorkbenchToolKind | null {
  if (e.isComposing || e.altKey || !(e.metaKey || e.ctrlKey)) return null;
  if (isEditableKeyboardTarget(e.target)) return null;
  const key = String(e.key ?? '').toLowerCase();
  const code = String(e.code ?? '');

  if (e.shiftKey && (key === 'f' || code === 'KeyF')) return 'files';
  if (e.shiftKey && (key === 'b' || code === 'KeyB')) return 'browser';
  if (!e.shiftKey && (key === ';' || code === 'Semicolon')) return 'side-chat';
  if (!e.shiftKey && (key === 'j' || code === 'KeyJ')) return 'terminal';
  return null;
}

export function formatWorkbenchShortcut(kind: WorkbenchToolKind, isMac: boolean): string {
  if (isMac) {
    switch (kind) {
      case 'files':
        return '⇧ ⌘ F';
      case 'browser':
        return '⇧ ⌘ B';
      case 'side-chat':
        return '⌘ ;';
      case 'terminal':
        return '⌘ J';
    }
  }
  switch (kind) {
    case 'files':
      return 'Ctrl+Shift+F';
    case 'browser':
      return 'Ctrl+Shift+B';
    case 'side-chat':
      return 'Ctrl+;';
    case 'terminal':
      return 'Ctrl+J';
  }
}

/**
 * `✕` button action: collapses the entire right split panel (`panelOpen = false`)
 * without destroying open tabs or unsaved drafts.
 */
export function closeSidePanel(state: SidePanelState): SidePanelState {
  const base = createSidePanelState(state);
  return {
    ...base,
    panelOpen: false,
    openedFromClosed: false,
    confirmCloseTabKey: null,
  };
}

export function toggleSidePanel(state: SidePanelState): SidePanelState {
  const base = createSidePanelState(state);
  if (base.panelOpen) {
    return closeSidePanel(base);
  }
  const resumeKey =
    base.activeTabKey ||
    (base.lastActiveTabKey && base.tabs.some((t) => t.key === base.lastActiveTabKey)
      ? base.lastActiveTabKey
      : null);
  const resumeOwner = resumeKey ? findWorkbenchLeafByTabKey(base.paneLayout, resumeKey) : null;
  return {
    ...base,
    panelOpen: true,
    openedFromClosed: false,
    showingIndex: resumeKey === null,
    activeTabKey: resumeKey,
    focusedPaneId: resumeOwner?.id ?? base.focusedPaneId,
  };
}

export function setIndexTab(state: SidePanelState, indexTab: IndexTab): SidePanelState {
  const base = createSidePanelState(state);
  return {
    ...base,
    panelOpen: true,
    indexTab,
    showingIndex: true,
    lastActiveTabKey: base.activeTabKey ?? base.lastActiveTabKey,
    activeTabKey: null,
    confirmCloseTabKey: null,
  };
}

export type SidePanelEscapeAction =
  | 'cancel_dirty_confirm'
  | 'step_back_diff'
  | 'exit_doc_submode'
  | 'back_to_index'
  | 'close_panel'
  | 'none';

/**
 * Handles `Esc` key one layer at a time inside the right side panel (`esc-goes-back-one-level`):
 * 1. Dismisses dirty-close confirmation banner.
 * 2. Steps back inside nested Diff (`diff -> files -> commits -> thread`) or Doc (`edit/history -> read`) sub-modes.
 * 3. Returns from active tab to index (or closes the panel if it was temporarily opened from closed state for 1 tab).
 * 4. Closes the index drawer/panel on Medium/Narrow viewports (`!isWide`).
 */
export function escapeSidePanel(
  state: SidePanelState,
  opts: { isWide?: boolean } = {},
): { state: SidePanelState; action: SidePanelEscapeAction } {
  const base = createSidePanelState(state);
  if (!base.panelOpen) return { state: base, action: 'none' };

  if (base.confirmCloseTabKey) {
    return {
      state: { ...base, confirmCloseTabKey: null },
      action: 'cancel_dirty_confirm',
    };
  }

  if (!base.showingIndex && base.activeTabKey) {
    const idx = findTabIndex(base.tabs, base.activeTabKey);
    const activeTab = idx >= 0 ? base.tabs[idx] : null;

    if (activeTab?.payload) {
      // Nested diff state inside a thread or diff tab
      const changeState = activeTab.payload.changeState as ChangeViewState | undefined;
      if (changeState?.open) {
        const stepped = stepBackChangeView(changeState);
        if (stepped.handled) {
          const nextTabs = [...base.tabs];
          nextTabs[idx] = {
            ...activeTab,
            payload: { ...activeTab.payload, changeState: stepped.state },
          };
          return { state: { ...base, tabs: nextTabs }, action: 'step_back_diff' };
        }
      }

      // Nested edit/history mode inside a doc/memory tab
      const docMode = activeTab.payload.mode;
      if (docMode === 'edit' || docMode === 'history') {
        const nextTabs = [...base.tabs];
        nextTabs[idx] = {
          ...activeTab,
          payload: { ...activeTab.payload, mode: 'read' },
        };
        return { state: { ...base, tabs: nextTabs }, action: 'exit_doc_submode' };
      }
    }

    if (base.openedFromClosed && base.tabs.length === 1 && !activeTab?.dirty) {
      return {
        state: {
          ...base,
          panelOpen: false,
          openedFromClosed: false,
          showingIndex: true,
          tabs: [],
          activeTabKey: null,
          lastActiveTabKey: null,
          paneLayout: makeEmptyLeaf(WORKBENCH_DEFAULT_PANE_ID),
          focusedPaneId: WORKBENCH_DEFAULT_PANE_ID,
        },
        action: 'close_panel',
      };
    }

    return {
      state: backToIndex(base),
      action: 'back_to_index',
    };
  }

  if (!opts.isWide) {
    return {
      state: closeSidePanel(base),
      action: 'close_panel',
    };
  }

  return { state: base, action: 'none' };
}

// ---- Per-Project Side Tabs Persistence in localStorage ----------------------

interface PersistedTabsStore {
  v: 1;
  projects: Record<
    string,
    {
      indexTab: IndexTab;
      showingIndex: boolean;
      activeTabKey: string | null;
      updatedAt: number;
      tabs: Array<Omit<SideTab, 'dirty'>>;
      paneLayout?: WorkbenchPaneNode;
      focusedPaneId?: string;
    }
  >;
}

export function readSidePanelTabs(
  projectKey: string,
  storageOrJson?: Pick<Storage, 'getItem'> | string | null,
): Partial<SidePanelState> | null {
  if (!projectKey) return null;
  let rawJson = '';
  if (typeof storageOrJson === 'string') {
    rawJson = storageOrJson;
  } else {
    const store = storageOrJson === undefined ? getDefaultStorage() : storageOrJson;
    if (!store) return null;
    rawJson = store.getItem(SIDE_TABS_STORAGE_KEY) || '';
  }
  if (!rawJson.trim()) return null;

  try {
    const parsed = JSON.parse(rawJson) as PersistedTabsStore;
    const proj = parsed?.projects?.[projectKey];
    if (!proj || !Array.isArray(proj.tabs)) return null;
    const tabs: SideTab[] = proj.tabs
      .filter((t) => t && t.key && t.kind && t.id && !t.missing)
      .slice(0, SIDE_TABS_MAX)
      .map((t, idx) => ({
        key: String(t.key),
        kind: t.kind,
        id: String(t.id),
        title: String(t.title || t.id),
        pinned: t.pinned !== false,
        dirty: false,
        missing: false,
        lastActiveAt: Number(t.lastActiveAt) || Date.now() - (proj.tabs.length - idx),
        ...(t.payload ? { payload: t.payload } : {}),
      }));
    const rawActiveTabKey =
      proj.activeTabKey && tabs.some((t) => t.key === proj.activeTabKey) ? proj.activeTabKey : null;
    const showingIndex = proj.showingIndex ?? rawActiveTabKey === null;
    const sanitizedLayout = sanitizePersistedPaneNode(proj.paneLayout);
    const normalized = normalizePaneLayout(
      tabs,
      sanitizedLayout,
      typeof proj.focusedPaneId === 'string' ? proj.focusedPaneId : undefined,
      showingIndex ? null : rawActiveTabKey,
      showingIndex,
    );
    return {
      indexTab: proj.indexTab || 'threads',
      showingIndex,
      tabs,
      activeTabKey: normalized.activeTabKey,
      lastActiveTabKey: rawActiveTabKey || normalized.activeTabKey || (tabs[tabs.length - 1]?.key ?? null),
      paneLayout: normalized.paneLayout,
      focusedPaneId: normalized.focusedPaneId,
    };
  } catch {
    return null;
  }
}

export function saveSidePanelTabs(
  projectKey: string,
  state: SidePanelState,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
  now: number = Date.now(),
): string {
  const normalizedState = createSidePanelState(state);
  const store = storage === undefined ? getDefaultStorage() : storage;
  let existingProjects: PersistedTabsStore['projects'] = {};
  if (store) {
    try {
      const raw = store.getItem(SIDE_TABS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as PersistedTabsStore;
        if (parsed?.projects && typeof parsed.projects === 'object') {
          existingProjects = { ...parsed.projects };
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (projectKey) {
    let persistTabs = normalizedState.tabs;
    if (persistTabs.length > SIDE_TABS_MAX) {
      const evicted = evictTabsToCapacity(persistTabs, SIDE_TABS_MAX, {
        softProtectedKeys: collectActivePaneTabKeys(
          normalizedState.paneLayout,
          normalizedState.activeTabKey,
        ),
      });
      if (evicted) {
        persistTabs = evicted;
      } else {
        // Fallback if a manually constructed state had > SIDE_TABS_MAX dirty tabs:
        // keep the most recently active tabs while preserving relative order.
        const keepKeys = new Set(
          [...persistTabs]
            .sort((a, b) => (Number(b.lastActiveAt) || 0) - (Number(a.lastActiveAt) || 0))
            .slice(0, SIDE_TABS_MAX)
            .map((t) => t.key),
        );
        persistTabs = persistTabs.filter((t) => keepKeys.has(t.key));
      }
    }
    const persistedState =
      persistTabs === normalizedState.tabs
        ? normalizedState
        : createSidePanelState({ ...normalizedState, tabs: persistTabs });
    const cleanTabs = persistedState.tabs.map(({ dirty: _, ...rest }) => rest);
    if (!cleanTabs.length && persistedState.indexTab === 'threads') {
      delete existingProjects[projectKey];
    } else {
      const hasSplit = getWorkbenchLeaves(persistedState.paneLayout).length > 1;
      existingProjects[projectKey] = {
        indexTab: persistedState.indexTab,
        showingIndex: persistedState.showingIndex,
        activeTabKey: persistedState.activeTabKey,
        updatedAt: now,
        tabs: cleanTabs,
        ...(hasSplit
          ? {
              paneLayout: persistedState.paneLayout,
              focusedPaneId: persistedState.focusedPaneId,
            }
          : {}),
      };
    }
  }

  const entries = Object.entries(existingProjects);
  if (entries.length > SIDE_TABS_MAX_PROJECTS) {
    entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
    existingProjects = Object.fromEntries(entries.slice(0, SIDE_TABS_MAX_PROJECTS));
  }

  const serialized = JSON.stringify({ v: 1, projects: existingProjects });
  if (store) {
    store.setItem(SIDE_TABS_STORAGE_KEY, serialized);
  }
  return serialized;
}

export interface WorkbenchSidePanelEventInput {
  op: string;
  sessionId: string;
  tabId?: string | null;
  url?: string | null;
  localPath?: string | null;
  previewUrl?: string | null;
  title?: string | null;
  epoch?: number;
  reloadNonce?: number;
  session?: {
    id?: string;
    tabId?: string;
    url?: string;
    localPath?: string | null;
    previewUrl?: string | null;
    title?: string | null;
    epoch?: number;
    reloadNonce?: number;
  } | null;
}

export function deriveWorkbenchTabTitle(
  explicitTitle?: string | null,
  url?: string | null,
  localPath?: string | null,
): string {
  const cleanTitle = String(explicitTitle ?? '').trim();
  if (cleanTitle) return cleanTitle;
  const cleanLocal = String(localPath ?? '').trim();
  if (cleanLocal) {
    const leaf = cleanLocal.split(/[\\/]/).filter(Boolean).pop();
    if (leaf) return leaf;
  }
  const cleanUrl = String(url ?? '').trim();
  if (cleanUrl) {
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.protocol === 'file:') {
        const leaf = decodeURIComponent(parsed.pathname).split('/').filter(Boolean).pop();
        if (leaf) return leaf;
      }
      if (parsed.host) {
        return parsed.host;
      }
    } catch {
      /* ignore */
    }
    return cleanUrl;
  }
  return DEFAULT_TOOL_TAB_TITLES.browser;
}

function findWorkbenchBrowserTab(
  tabs: SideTab[],
  sessionId: string,
  tabId: string,
): SideTab | null {
  const targetKey = makeSideTabKey('browser', tabId);
  return (
    tabs.find((tb) => tb.key === targetKey) ??
    tabs.find((tb) => tb.kind === 'browser' && tb.payload?.sessionId === sessionId) ??
    null
  );
}

function mergeBrowserTabPayload(
  prevPayload: Record<string, unknown> | undefined,
  opts: {
    sessionId: string;
    url?: string;
    localPath?: string | null;
    previewUrl?: string | null;
    epoch?: number;
    reloadNonce?: number;
    bumpReload?: boolean;
  },
): Record<string, unknown> {
  const base = prevPayload || {};
  const prevHistory = Array.isArray(base.history)
    ? base.history.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
    : typeof base.url === 'string' && base.url.trim()
      ? [base.url.trim()]
      : [];
  const prevIdx =
    typeof base.historyIdx === 'number' && base.historyIdx >= 0
      ? Math.min(prevHistory.length - 1, base.historyIdx)
      : prevHistory.length - 1;

  let nextHistory = prevHistory;
  let nextIdx = prevIdx;
  let nextUrl = typeof base.url === 'string' ? base.url : '';

  const incomingUrl = String(opts.url ?? '').trim();
  if (incomingUrl) {
    nextUrl = incomingUrl;
    const sliced = prevIdx >= 0 ? prevHistory.slice(0, prevIdx + 1) : [];
    if (sliced[sliced.length - 1] === incomingUrl) {
      nextHistory = sliced;
      nextIdx = sliced.length - 1;
    } else {
      nextHistory = [...sliced, incomingUrl];
      nextIdx = nextHistory.length - 1;
    }
  }

  const prevEpoch = typeof base.epoch === 'number' ? base.epoch : 0;
  const nextEpoch =
    typeof opts.epoch === 'number' && opts.epoch > 0
      ? Math.max(prevEpoch, opts.epoch)
      : prevEpoch + 1;

  const prevNonce = typeof base.reloadNonce === 'number' ? base.reloadNonce : 0;
  let nextNonce =
    typeof opts.reloadNonce === 'number' ? Math.max(prevNonce, opts.reloadNonce) : prevNonce;
  if (opts.bumpReload && nextNonce <= prevNonce) {
    nextNonce = prevNonce + 1;
  }

  return {
    ...base,
    sessionId: opts.sessionId,
    url: nextUrl,
    history: nextHistory,
    historyIdx: nextIdx,
    epoch: nextEpoch,
    reloadNonce: nextNonce,
    managedBy: 'workbench',
    ...(opts.localPath !== undefined ? { localPath: opts.localPath } : {}),
    ...(opts.previewUrl !== undefined ? { previewUrl: opts.previewUrl } : {}),
  };
}

/**
 * Pure reducer applying a Layer 1 WPP intent (`open`/`navigate`/`reload`/`show`/`close`)
 * to a project's `SidePanelState`.
 *
 * When `expandPanel` is true (foreground project or explicit `focus: true`), the panel
 * expands (`panelOpen: true`) and activates the target browser tab. When `expandPanel`
 * is false (background project without focus), the tab state is updated in that project's
 * panel so it is ready when visited, while keeping `panelOpen` ready for that project
 * without disturbing any other project.
 */
export function applyWorkbenchEventToSidePanel(
  state: SidePanelState,
  event: WorkbenchSidePanelEventInput,
  opts: { expandPanel?: boolean; now?: number } = {},
): { state: SidePanelState; tabKey: string | null; changed: boolean } {
  const base = createSidePanelState(state);
  const now = opts.now ?? Date.now();
  const op = String(event.op ?? '').trim().toLowerCase();
  const sessionId = String(event.sessionId ?? event.session?.id ?? '').trim();
  if (!op || !sessionId) {
    return { state: base, tabKey: null, changed: false };
  }

  const tabId = String(event.tabId ?? event.session?.tabId ?? sessionId).trim() || sessionId;
  const url = String(event.url ?? event.session?.url ?? '').trim();
  const localPath = event.localPath !== undefined ? event.localPath : event.session?.localPath;
  const previewUrl =
    event.previewUrl !== undefined
      ? event.previewUrl
      : event.session?.previewUrl !== undefined
        ? event.session.previewUrl
        : url && !/^file:/i.test(url)
          ? null
          : undefined;
  const explicitTitle = event.title ?? event.session?.title ?? undefined;
  const epoch = event.epoch ?? event.session?.epoch;
  const reloadNonce = event.reloadNonce ?? event.session?.reloadNonce;
  const existing = findWorkbenchBrowserTab(base.tabs, sessionId, tabId);
  const shouldActivate = opts.expandPanel !== false;

  if (op === 'close') {
    if (!existing) {
      return { state: base, tabKey: null, changed: false };
    }
    return {
      state: closeSideTab(base, existing.key, { force: true, now }),
      tabKey: existing.key,
      changed: true,
    };
  }

  if (op === 'show') {
    if (existing) {
      const next = shouldActivate
        ? activateSideTab(base, existing.key, { now })
        : {
            ...base,
            panelOpen: true,
            showingIndex: false,
            activeTabKey: existing.key,
            lastActiveTabKey: existing.key,
          };
      return { state: next, tabKey: existing.key, changed: true };
    }
    if (!url) {
      return { state: base, tabKey: null, changed: false };
    }
    const title = deriveWorkbenchTabTitle(explicitTitle, url, localPath);
    const payload = mergeBrowserTabPayload(undefined, {
      sessionId,
      url,
      localPath,
      previewUrl,
      epoch,
      reloadNonce,
    });
    const next = openWorkbenchToolTab(base, 'browser', { id: tabId, title, payload, now });
    return { state: next, tabKey: makeSideTabKey('browser', tabId), changed: true };
  }

  if (op === 'reload') {
    if (existing) {
      const payload = mergeBrowserTabPayload(existing.payload, {
        sessionId,
        url: url || undefined,
        localPath,
        previewUrl,
        epoch,
        reloadNonce,
        bumpReload: true,
      });
      const updated = updateSideTab(base, existing.key, {
        ...(explicitTitle?.trim() ? { title: explicitTitle.trim() } : {}),
        lastActiveAt: now,
        payload,
      });
      const next = shouldActivate
        ? activateSideTab(updated, existing.key, { now })
        : updated;
      return { state: next, tabKey: existing.key, changed: true };
    }
    if (!url) {
      return { state: base, tabKey: null, changed: false };
    }
    const title = deriveWorkbenchTabTitle(explicitTitle, url, localPath);
    const payload = mergeBrowserTabPayload(undefined, {
      sessionId,
      url,
      localPath,
      previewUrl,
      epoch,
      reloadNonce,
      bumpReload: true,
    });
    const next = openWorkbenchToolTab(base, 'browser', { id: tabId, title, payload, now });
    return { state: next, tabKey: makeSideTabKey('browser', tabId), changed: true };
  }

  if (op === 'open' || op === 'navigate') {
    const title = existing
      ? explicitTitle?.trim() || (op === 'navigate' && url ? deriveWorkbenchTabTitle(null, url, localPath) : existing.title)
      : deriveWorkbenchTabTitle(explicitTitle, url, localPath);
    const payload = mergeBrowserTabPayload(existing?.payload, {
      sessionId,
      url: url || undefined,
      localPath,
      previewUrl,
      epoch,
      reloadNonce,
      bumpReload: op === 'open' && Boolean(existing),
    });

    if (existing) {
      const updated = updateSideTab(base, existing.key, {
        title,
        lastActiveAt: now,
        payload,
      });
      const next = shouldActivate
        ? activateSideTab(updated, existing.key, { now })
        : {
            ...updated,
            panelOpen: true,
            showingIndex: false,
            activeTabKey: existing.key,
            lastActiveTabKey: existing.key,
          };
      return { state: next, tabKey: existing.key, changed: true };
    }

    const next = openWorkbenchToolTab(base, 'browser', {
      id: tabId,
      title,
      payload,
      now,
    });
    return { state: next, tabKey: makeSideTabKey('browser', tabId), changed: true };
  }

  return { state: base, tabKey: null, changed: false };
}
