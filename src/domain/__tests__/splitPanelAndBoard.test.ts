import { beforeEach, describe, expect, it } from 'vitest';
import type { HcTerminal, PmStatePayload } from '../../bridge/types';
import {
  activateTabInPane,
  age,
  allPmRows,
  arcHops,
  backToIndex,
  buildMemoryMarkdown,
  classifyPmDialog,
  clock,
  closeOtherSideTabs,
  closeSidePanel,
  closeSideTab,
  computeBoardSummary,
  computeLightboxLayout,
  computePanelMaxCardWidth,
  contextLabel,
  contextShort,
  createChangeState,
  createImageLightboxState,
  createSidePanelState,
  cycleSideTab,
  dayLabel,
  detectWorkbenchDropZone,
  dropSideTab,
  engineChip,
  engineLabel,
  enterChangeFileDiff,
  enterChangeFiles,
  escapeSidePanel,
  extractAutoOpenDocRefs,
  focusWorkbenchPane,
  getSidePanelPaneLayout,
  getWorkbenchLeaves,
  groupLibraryDocs,
  groupMemories,
  groupProjectRows,
  isWorkbenchSplit,
  layoutTopologyGraph,
  mergeMachineStates,
  mergeWorkbenchPanes,
  openChangeView,
  openLauncherTab,
  openSideTab,
  openWorkbenchToolTab,
  reorderSideTab,
  parseFrontmatter,
  pmContextLevel,
  pmContextTip,
  pmLiveStatus,
  pmRecoveryState,
  projectRowGroup,
  readPanelSizes,
  readSidePanelTabs,
  resetPanelModeSize,
  resetWorkbenchSplitRatio,
  resizeWorkbenchSplit,
  resolvePanelMode,
  resolveSplitLayout,
  sampleWire,
  savePanelSizes,
  saveSidePanelTabs,
  searchProject,
  setupState,
  SIDE_TABS_MAX,
  SIDE_TABS_STORAGE_KEY,
  SPLIT_MAIN_MIN_PX,
  SPLIT_RATIO_MAX,
  splitWorkbenchTab,
  stepLightboxZoom,
  t,
  terminalFor,
  terminalTargetFor,
  updatePanelSizes,
  updateSideTab,
  WORKBENCH_MAX_PANES,
  type WorkbenchSplitNode,
} from '../index';

describe('splitPanel dual-mode layout, multi-tab workbench, terminals, documents, board & search', () => {
  beforeEach(() => {
    if (typeof localStorage !== 'undefined' && typeof localStorage?.clear === 'function') {
      localStorage.clear();
    }
  });

  it('computes Claude Desktop dual-mode split sizing across Wide, Medium, and Narrow viewports', () => {
    let panel = createSidePanelState();
    expect(resolvePanelMode(panel)).toBe('compact');

    panel = openSideTab(panel, { kind: 'doc', id: 'docs/spec.md', title: 'spec.md' });
    expect(resolvePanelMode(panel)).toBe('split');

    // Wide (>=1080px): compact ~346px, split ~602px
    const wideCompact = resolveSplitLayout(1280, true, 'compact');
    const wideSplit = resolveSplitLayout(1280, true, 'split');
    expect(wideCompact.tier).toBe('wide');
    expect(wideCompact.isOverlay).toBe(false);
    expect(wideCompact.cardWidth).toBeGreaterThanOrEqual(320);
    expect(wideCompact.cardWidth).toBeLessThanOrEqual(368);
    expect(wideSplit.cardWidth).toBeGreaterThan(wideCompact.cardWidth + 150);

    // Medium (700..1079px): inline split
    const mediumSplit = resolveSplitLayout(900, true, 'split');
    expect(mediumSplit.tier).toBe('medium');
    expect(mediumSplit.isOverlay).toBe(false);
    expect(mediumSplit.mainWidth).toBeGreaterThanOrEqual(365);

    // Narrow (<700px): overlay drawer keeping mainWidth = viewWidth
    const narrow = resolveSplitLayout(620, true, 'split');
    expect(narrow.tier).toBe('narrow');
    expect(narrow.isOverlay).toBe(true);
    expect(narrow.mainWidth).toBe(620);

    // Drag resizing updates only the active mode's saved size, and resetPanelModeSize resets only that mode
    let sizes = readPanelSizes(null, '350'); // legacy compact width migration
    expect(sizes).toEqual({ compactPx: 350, splitRatio: null });
    sizes = updatePanelSizes(sizes, 'split', 600, 1200);
    expect(sizes).toEqual({ compactPx: 350, splitRatio: 0.5 });
    sizes = resetPanelModeSize(sizes, 'compact');
    expect(sizes).toEqual({ compactPx: null, splitRatio: 0.5 });
  });

  it('removes 500px/880px pixel caps in favor of elastic main-pane min width and 80% max ratio', () => {
    expect(SPLIT_RATIO_MAX).toBe(0.8);
    expect(SPLIT_MAIN_MIN_PX).toBeGreaterThanOrEqual(340);
    expect(SPLIT_MAIN_MIN_PX).toBeLessThanOrEqual(360);

    // Wide monitor (1920px): compact can expand well past 500px, split well past 880px up to 80% (1536px)
    const max1920 = computePanelMaxCardWidth(1920);
    expect(max1920).toBe(Math.round(1920 * 0.8));

    let sizes = updatePanelSizes({ compactPx: null, splitRatio: null }, 'compact', 920, 1920);
    expect(sizes.compactPx).toBe(920);
    const wideCompactCustom = resolveSplitLayout(1920, true, 'compact', sizes);
    expect(wideCompactCustom.cardWidth).toBe(920);
    expect(wideCompactCustom.mainWidth).toBeGreaterThanOrEqual(SPLIT_MAIN_MIN_PX);

    // Reloading persisted compactPx > 500 and splitRatio = 0.80 must not truncate back to 500 / 0.66
    sizes = updatePanelSizes(sizes, 'split', 1700, 1920);
    expect(sizes.splitRatio).toBe(0.8);
    const serialized = JSON.stringify(savePanelSizes(sizes, null));
    const reloaded = readPanelSizes(serialized);
    expect(reloaded.compactPx).toBe(920);
    expect(reloaded.splitRatio).toBe(0.8);

    const wideSplitMax = resolveSplitLayout(1920, true, 'split', reloaded);
    expect(wideSplitMax.cardWidth).toBe(1536);
    expect(wideSplitMax.mainWidth).toBeGreaterThanOrEqual(SPLIT_MAIN_MIN_PX);

    // Standard laptop wide (1280px): dragging far left preserves >= 360px for main conversation
    const drag1280 = updatePanelSizes(null, 'compact', 1200, 1280);
    const layout1280 = resolveSplitLayout(1280, true, 'compact', drag1280);
    expect(layout1280.cardWidth).toBeGreaterThan(500);
    expect(layout1280.mainWidth).toBe(SPLIT_MAIN_MIN_PX);

    // Medium viewport (700px..900px): elastic main-pane guard prevents crushing conversation
    const drag700 = updatePanelSizes(null, 'split', 650, 700);
    const layout700 = resolveSplitLayout(700, true, 'split', drag700);
    expect(layout700.tier).toBe('medium');
    expect(layout700.isOverlay).toBe(false);
    expect(layout700.mainWidth).toBe(SPLIT_MAIN_MIN_PX);
  });

  it('supports multi-pane workbench split tree, drop zones, auto-merge, max-pane cap, and legacy persistence migration', () => {
    // Drop zone geometry (default 36% horizontal / 24% vertical + preferSplit 44% horizontal)
    expect(detectWorkbenchDropZone(10, 200, 400, 400)).toBe('left');
    expect(detectWorkbenchDropZone(390, 200, 400, 400)).toBe('right');
    expect(detectWorkbenchDropZone(200, 20, 400, 400)).toBe('top');
    expect(detectWorkbenchDropZone(200, 385, 400, 400)).toBe('bottom');
    expect(detectWorkbenchDropZone(200, 200, 400, 400)).toBe('center');
    // Generous left/right trigger zones (35%~45%) when dragging over same pane (`preferSplit`)
    expect(detectWorkbenchDropZone(160, 200, 400, 400, { preferSplit: true })).toBe('left');
    expect(detectWorkbenchDropZone(240, 200, 400, 400, { preferSplit: true })).toBe('right');
    expect(detectWorkbenchDropZone(200, 200, 400, 400, { preferSplit: true })).toBe('center');
    // Entering from top header toward right half prefers right split instead of hijacking to top
    expect(detectWorkbenchDropZone(300, 75, 400, 400, { preferSplit: true })).toBe('right');

    // Tab bar reordering within same pane and across panes (with auto-collapse)
    let reorderState = createSidePanelState();
    reorderState = openWorkbenchToolTab(reorderState, 'browser', { now: 10 });
    reorderState = openWorkbenchToolTab(reorderState, 'files', { now: 20 });
    reorderState = openSideTab(reorderState, { kind: 'doc', id: 'docs/r.md', title: 'r.md' }, { now: 30 });
    const reorderPaneId = reorderState.focusedPaneId!;
    // Move browser (index 0) after doc (targetIndex 3)
    reorderState = reorderSideTab(reorderState, {
      tabKey: 'browser:main',
      targetPaneId: reorderPaneId,
      targetIndex: 3,
      now: 40,
    });
    expect(reorderState.tabs.map((tb) => tb.key)).toEqual([
      'files:workspace',
      'doc:docs/r.md',
      'browser:main',
    ]);
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(reorderState))[0].tabKeys).toEqual([
      'files:workspace',
      'doc:docs/r.md',
      'browser:main',
    ]);
    // Split browser out, then drag browser back into pane-1 at slot 0 -> auto-collapses pane-2
    reorderState = dropSideTab(reorderState, {
      tabKey: 'browser:main',
      targetPaneId: reorderPaneId,
      zone: 'right',
      now: 50,
    });
    expect(isWorkbenchSplit(reorderState)).toBe(true);
    reorderState = reorderSideTab(reorderState, {
      tabKey: 'browser:main',
      targetPaneId: reorderPaneId,
      targetIndex: 0,
      now: 60,
    });
    expect(isWorkbenchSplit(reorderState)).toBe(false);
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(reorderState))[0].tabKeys).toEqual([
      'browser:main',
      'files:workspace',
      'doc:docs/r.md',
    ]);

    // Open two tabs in single pane -> drag Files to right edge -> horizontal 2-pane split
    let st = createSidePanelState();
    st = openWorkbenchToolTab(st, 'browser', { now: 100 });
    st = openWorkbenchToolTab(st, 'files', { now: 200 });
    expect(isWorkbenchSplit(st)).toBe(false);
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(st))).toHaveLength(1);

    const initialPaneId = st.focusedPaneId!;
    st = dropSideTab(st, {
      tabKey: 'files:workspace',
      targetPaneId: initialPaneId,
      zone: 'right',
      now: 300,
    });
    expect(isWorkbenchSplit(st)).toBe(true);
    let root = getSidePanelPaneLayout(st) as WorkbenchSplitNode;
    expect(root.type).toBe('split');
    expect(root.direction).toBe('horizontal');
    let leaves = getWorkbenchLeaves(root);
    expect(leaves).toHaveLength(2);
    expect(leaves[0].tabKeys).toEqual(['browser:main']);
    expect(leaves[1].tabKeys).toEqual(['files:workspace']);
    expect(st.focusedPaneId).toBe(leaves[1].id);
    expect(st.activeTabKey).toBe('files:workspace');

    // Dragging sole tab of right pane to root top edge (Claude Desktop flow) collapses old right pane & puts it on top
    st = dropSideTab(st, {
      tabKey: 'files:workspace',
      targetPaneId: 'root',
      zone: 'top',
      now: 400,
    });
    root = getSidePanelPaneLayout(st) as WorkbenchSplitNode;
    expect(root.type).toBe('split');
    expect(root.direction).toBe('vertical');
    leaves = getWorkbenchLeaves(root);
    expect(leaves).toHaveLength(2);
    expect(leaves[0].tabKeys).toEqual(['files:workspace']);
    expect(leaves[1].tabKeys).toEqual(['browser:main']);

    // Resize & reset split divider ratio
    st = resizeWorkbenchSplit(st, root.id, 0.95);
    expect((getSidePanelPaneLayout(st) as WorkbenchSplitNode).ratio).toBe(0.8);
    st = resetWorkbenchSplitRatio(st, root.id);
    expect((getSidePanelPaneLayout(st) as WorkbenchSplitNode).ratio).toBe(0.5);

    // Split bottom pane into 3rd pane (nested tree), then verify WORKBENCH_MAX_PANES=3 cap
    st = openSideTab(st, { kind: 'doc', id: 'docs/a.md', title: 'a.md' }, { now: 500, paneId: leaves[1].id });
    st = splitWorkbenchTab(st, 'doc:docs/a.md', 'horizontal', { now: 550 });
    leaves = getWorkbenchLeaves(getSidePanelPaneLayout(st));
    expect(leaves).toHaveLength(WORKBENCH_MAX_PANES);

    // Adding a 4th split degrades gracefully to center move when target is another pane
    st = openSideTab(st, { kind: 'thread', id: 't-1', title: '#1' }, { now: 600, paneId: leaves[0].id });
    st = dropSideTab(st, {
      tabKey: 'thread:t-1',
      targetPaneId: leaves[1].id,
      zone: 'bottom',
      now: 650,
    });
    leaves = getWorkbenchLeaves(getSidePanelPaneLayout(st));
    expect(leaves).toHaveLength(WORKBENCH_MAX_PANES);
    expect(leaves.find((l) => l.tabKeys.includes('thread:t-1'))?.id).toBe(leaves[1].id);

    // Focus switching & per-pane activation
    st = focusWorkbenchPane(st, leaves[0].id, { now: 700 });
    expect(st.focusedPaneId).toBe(leaves[0].id);
    expect(st.activeTabKey).toBe('files:workspace');
    st = activateTabInPane(st, leaves[1].id, 'browser:main', { now: 710 });
    expect(st.focusedPaneId).toBe(leaves[1].id);
    expect(st.activeTabKey).toBe('browser:main');

    // Persistence round-trip preserves split layout + focused pane per project
    const savedRaw = saveSidePanelTabs('proj-split', st, null, 800);
    const restored = readSidePanelTabs('proj-split', savedRaw);
    expect(restored?.paneLayout?.type).toBe('split');
    expect(getWorkbenchLeaves(restored?.paneLayout)).toHaveLength(3);
    expect(restored?.focusedPaneId).toBe(leaves[1].id);

    // Auto-collapse when closing last tab of a pane; closing a tab in an unfocused pane preserves focus
    const thirdLeaf = leaves[2];
    expect(thirdLeaf.tabKeys).toEqual(['doc:docs/a.md']);
    st = closeSideTab(st, 'doc:docs/a.md');
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(st))).toHaveLength(2);
    expect(st.focusedPaneId).toBe(leaves[1].id);

    // Dragging sole tab of top pane into center of bottom pane auto-merges to 1 pane
    st = dropSideTab(st, {
      tabKey: 'files:workspace',
      targetPaneId: leaves[1].id,
      zone: 'center',
      now: 900,
    });
    expect(isWorkbenchSplit(st)).toBe(false);
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(st))).toHaveLength(1);

    // Quick split on a 1-tab pane opens a fresh launcher in the companion pane, then mergeWorkbenchPanes flattens back
    let single = openWorkbenchToolTab(createSidePanelState(), 'files', { now: 100 });
    single = splitWorkbenchTab(single, 'files:workspace', 'horizontal', { now: 110, launcherTitle: 'New tab' });
    expect(isWorkbenchSplit(single)).toBe(true);
    const twoLeaves = getWorkbenchLeaves(getSidePanelPaneLayout(single));
    expect(twoLeaves[0].tabKeys).toEqual(['files:workspace']);
    expect(twoLeaves[1].tabKeys[0]).toMatch(/^launcher:/);
    // Picking Browser in the 2nd pane's launcher replaces THAT launcher in place
    single = openWorkbenchToolTab(single, 'browser', { paneId: twoLeaves[1].id, now: 120 });
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(single))[1].tabKeys).toEqual(['browser:main']);
    // Opening a launcher in pane 1 creates a distinct launcher tab without disturbing pane 2
    single = openLauncherTab(single, 'New tab', { paneId: twoLeaves[0].id, now: 130 });
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(single))[0].tabKeys).toHaveLength(2);
    single = mergeWorkbenchPanes(single, twoLeaves[1].id);
    expect(isWorkbenchSplit(single)).toBe(false);
    expect(single.activeTabKey).toBe('browser:main');

    // Legacy single-pane localStorage data (no paneLayout / focusedPaneId) migrates with zero errors
    const legacyJson = JSON.stringify({
      v: 1,
      projects: {
        'legacy-proj': {
          indexTab: 'threads',
          showingIndex: false,
          activeTabKey: 'doc:docs/old.md',
          updatedAt: 100,
          tabs: [
            { key: 'doc:docs/old.md', kind: 'doc', id: 'docs/old.md', title: 'old.md', pinned: true, lastActiveAt: 100 },
            { key: 'files:workspace', kind: 'files', id: 'workspace', title: 'Files', pinned: true, lastActiveAt: 90 },
          ],
        },
        'corrupt-proj': {
          indexTab: 'threads',
          showingIndex: false,
          activeTabKey: 'doc:docs/a.md',
          updatedAt: 100,
          tabs: [
            { key: 'doc:docs/a.md', kind: 'doc', id: 'docs/a.md', title: 'a.md', pinned: true, lastActiveAt: 100 },
          ],
          paneLayout: {
            type: 'split',
            id: 's-bad',
            direction: 'horizontal',
            ratio: 99,
            first: { type: 'leaf', id: 'p-dead', tabKeys: ['ghost:missing'], activeTabKey: 'ghost:missing' },
            second: { type: 'leaf', id: 'p-ok', tabKeys: ['doc:docs/a.md'], activeTabKey: 'ghost:bad' },
          },
          focusedPaneId: 'p-nonexistent',
        },
      },
    });
    const migrated = readSidePanelTabs('legacy-proj', legacyJson);
    expect(migrated?.tabs).toHaveLength(2);
    expect(migrated?.activeTabKey).toBe('doc:docs/old.md');
    expect(getWorkbenchLeaves(migrated?.paneLayout)).toHaveLength(1);
    expect(getWorkbenchLeaves(migrated?.paneLayout)[0].tabKeys).toEqual(['doc:docs/old.md', 'files:workspace']);

    const repaired = readSidePanelTabs('corrupt-proj', legacyJson);
    expect(repaired?.tabs).toHaveLength(1);
    expect(getWorkbenchLeaves(repaired?.paneLayout)).toHaveLength(1);
    expect(repaired?.activeTabKey).toBe('doc:docs/a.md');
    expect(SIDE_TABS_STORAGE_KEY).toBe('dudu.sideTabs');
  });

  it('enforces SIDE_TABS_MAX (12) across split/launcher creation and preserves all panes across persistence round-trip', () => {
    // Open 12 tabs in pane-1 (t-0 oldest .. t-11 newest)
    let st = createSidePanelState();
    for (let i = 0; i < SIDE_TABS_MAX; i++) {
      st = openSideTab(st, { kind: 'doc', id: `docs/d-${i}.md`, title: `d-${i}.md` }, { now: 100 + i * 10 });
    }
    expect(st.tabs).toHaveLength(SIDE_TABS_MAX);

    // Split d-11 out into pane-2 (pane-1 has 11 tabs, pane-2 has 1 tab, total 12)
    st = splitWorkbenchTab(st, 'doc:docs/d-11.md', 'horizontal', { now: 500 });
    expect(st.tabs).toHaveLength(SIDE_TABS_MAX);
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(st))).toHaveLength(2);

    // Split 1-tab pane-2 again -> creates 3rd pane launcher while evicting oldest clean hidden tab (d-0), keeping total == 12
    st = splitWorkbenchTab(st, 'doc:docs/d-11.md', 'vertical', { now: 600, launcherTitle: 'New tab' });
    expect(st.tabs).toHaveLength(SIDE_TABS_MAX);
    expect(st.tabs.some((tb) => tb.key === 'doc:docs/d-0.md')).toBe(false);
    let leaves = getWorkbenchLeaves(getSidePanelPaneLayout(st));
    expect(leaves).toHaveLength(3);

    // Open Browser in the 3rd pane's launcher -> replaces launcher in place, total remains 12
    const pane3 = leaves[2];
    st = openWorkbenchToolTab(st, 'browser', { paneId: pane3.id, now: 700 });
    expect(st.tabs).toHaveLength(SIDE_TABS_MAX);
    expect(st.tabs.some((tb) => tb.key === 'browser:main')).toBe(true);

    // Persistence round-trip must NOT truncate Browser or drop the 3rd pane
    const saved = saveSidePanelTabs('proj-cap-12', st, null, 800);
    const restored = readSidePanelTabs('proj-cap-12', saved);
    expect(restored?.tabs).toHaveLength(SIDE_TABS_MAX);
    expect(restored?.tabs?.some((tb) => tb.key === 'browser:main')).toBe(true);
    const restoredLeaves = getWorkbenchLeaves(restored?.paneLayout);
    expect(restoredLeaves).toHaveLength(3);
    expect(restoredLeaves.some((l) => l.tabKeys.includes('browser:main'))).toBe(true);

    // Self-edge drop split on a 1-tab pane at 12-tab capacity also evicts oldest clean tab instead of exceeding 12
    let stDrop = createSidePanelState();
    for (let i = 0; i < SIDE_TABS_MAX; i++) {
      stDrop = openSideTab(stDrop, { kind: 'doc', id: `docs/x-${i}.md`, title: `x-${i}.md` }, { now: 100 + i * 10 });
    }
    stDrop = splitWorkbenchTab(stDrop, 'doc:docs/x-11.md', 'horizontal', { now: 500 });
    const pane2Id = getWorkbenchLeaves(getSidePanelPaneLayout(stDrop))[1].id;
    stDrop = dropSideTab(stDrop, {
      tabKey: 'doc:docs/x-11.md',
      targetPaneId: pane2Id,
      zone: 'bottom',
      now: 600,
    });
    expect(stDrop.tabs).toHaveLength(SIDE_TABS_MAX);
    expect(stDrop.tabs.some((tb) => tb.key === 'doc:docs/x-0.md')).toBe(false);
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(stDrop))).toHaveLength(3);

    // When ALL 12 tabs are dirty (unsaved drafts), splitting a 1-tab pane refuses to drop drafts or exceed 12
    let allDirty = createSidePanelState();
    for (let i = 0; i < SIDE_TABS_MAX; i++) {
      allDirty = openSideTab(
        allDirty,
        { kind: 'doc', id: `docs/dirty-${i}.md`, title: `dirty-${i}.md`, dirty: true },
        { now: 100 + i * 10 },
      );
    }
    allDirty = splitWorkbenchTab(allDirty, 'doc:docs/dirty-11.md', 'horizontal', { now: 500 });
    const blockedSplit = splitWorkbenchTab(allDirty, 'doc:docs/dirty-11.md', 'vertical', { now: 600 });
    expect(blockedSplit.tabs).toHaveLength(SIDE_TABS_MAX);
    expect(getWorkbenchLeaves(getSidePanelPaneLayout(blockedSplit))).toHaveLength(2);
  });

  it('handles multi-tab open/dedupe/LRU eviction and ← / ✕ / Esc transitions cleanly', () => {
    let st = createSidePanelState();
    st = openSideTab(st, { kind: 'thread', id: 't-1', title: 'Auth' }, { now: 100 });
    st = openSideTab(st, { kind: 'doc', id: 'docs/a.md', title: 'Doc A', dirty: true }, { now: 200 });
    st = openSideTab(st, { kind: 'memory', id: 'memory/m1.md', title: 'Mem 1' }, { now: 300 });
    // Re-opening t-1 deduplicates and activates existing tab
    st = openSideTab(st, { kind: 'thread', id: 't-1', title: 'Auth Updated' }, { now: 400 });
    expect(st.tabs).toHaveLength(3);
    expect(st.activeTabKey).toBe('thread:t-1');
    expect(st.tabs[0].title).toBe('Auth Updated');

    // Cycle tabs forward & backward
    st = cycleSideTab(st, 1, { now: 410 });
    expect(st.activeTabKey).toBe('doc:docs/a.md');

    // Closing a dirty tab without force prompts confirmation instead of dropping edits
    const closeAttempt = closeSideTab(st, 'doc:docs/a.md');
    expect(closeAttempt.confirmCloseTabKey).toBe('doc:docs/a.md');
    expect(closeAttempt.tabs).toHaveLength(3);

    // Esc #1 cancels the dirty confirmation banner
    const esc1 = escapeSidePanel(closeAttempt, { isWide: true });
    expect(esc1.action).toBe('cancel_dirty_confirm');
    expect(esc1.state.confirmCloseTabKey).toBeNull();

    // Put Doc A into edit mode, then Esc #2 exits edit mode back to read mode
    let withEdit = updateSideTab(esc1.state, 'doc:docs/a.md', { payload: { mode: 'edit' } });
    const esc2 = escapeSidePanel(withEdit, { isWide: true });
    expect(esc2.action).toBe('exit_doc_submode');
    expect(esc2.state.tabs.find((x) => x.key === 'doc:docs/a.md')?.payload?.mode).toBe('read');

    // Put nested ChangeViewState at `diff` level on thread tab -> Esc steps diff -> files -> commits -> closed -> index
    let onThread = openSideTab(esc2.state, { kind: 'thread', id: 't-1' }, { now: 500 });
    let ch = openChangeView(createChangeState('t-1'), 't-1');
    ch = enterChangeFiles(ch);
    ch = enterChangeFileDiff(ch, { path: 'src/a.ts', status: 'M', insertions: 3, deletions: 1 });
    onThread = updateSideTab(onThread, 'thread:t-1', { payload: { changeState: ch } });

    const d1 = escapeSidePanel(onThread, { isWide: true });
    expect(d1.action).toBe('step_back_diff');
    const d2 = escapeSidePanel(d1.state, { isWide: true });
    expect(d2.action).toBe('step_back_diff');
    const d3 = escapeSidePanel(d2.state, { isWide: true });
    expect(d3.action).toBe('step_back_diff');
    const d4 = escapeSidePanel(d3.state, { isWide: true });
    expect(d4.action).toBe('back_to_index');
    expect(d4.state.showingIndex).toBe(true);
    expect(resolvePanelMode(d4.state)).toBe('compact');
    expect(d4.state.tabs).toHaveLength(3);

    // `←` (backToIndex) from memory tab switches indexTab to 'memory' and shrinks to compact
    const memActive = openSideTab(d4.state, { kind: 'memory', id: 'memory/m1.md' }, { now: 600 });
    const back = backToIndex(memActive);
    expect(back.showingIndex).toBe(true);
    expect(back.indexTab).toBe('memory');
    expect(resolvePanelMode(back)).toBe('compact');

    // `✕` (closeSidePanel) hides panel without losing open tabs
    const closedPanel = closeSidePanel(memActive);
    expect(closedPanel.panelOpen).toBe(false);
    expect(closedPanel.tabs).toHaveLength(3);

    // Persistence strips transient `dirty` flag
    saveSidePanelTabs('dudu', memActive);
    const restored = readSidePanelTabs('dudu');
    expect(restored?.tabs).toHaveLength(3);
    expect(restored?.tabs?.every((x) => !x.dirty)).toBe(true);

    // Close others preserves dirty tabs unless forced; LRU cap never evicts dirty tabs
    const kept = closeOtherSideTabs(memActive, 'memory:memory/m1.md');
    expect(kept.tabs.map((x) => x.key)).toEqual(['doc:docs/a.md', 'memory:memory/m1.md']);

    let many = createSidePanelState();
    many = openSideTab(many, { kind: 'doc', id: 'docs/dirty.md', dirty: true }, { now: 1 });
    for (let i = 0; i < SIDE_TABS_MAX + 3; i++) {
      many = openSideTab(many, { kind: 'thread', id: `th-${i}` }, { now: 10 + i });
    }
    expect(many.tabs).toHaveLength(SIDE_TABS_MAX);
    expect(many.tabs.some((x) => x.id === 'docs/dirty.md')).toBe(true);
  });

  it('matches terminals, classifies blocked PM CLI dialogs, and formats context & engine chips', () => {
    const terminals: HcTerminal[] = [
      {
        address: 's1:0.0',
        state: 'live',
        cwd: '/repo/dudu',
        argv: ['claude'],
        created_ms: 1000,
        labels: { pm: 'dudu' },
        status: { state: 'working', msg: '2 background shells still running' },
      },
      {
        address: 'gpu-box/s2:0.1',
        state: 'live',
        cwd: '/remote/dudu',
        argv: ['claude'],
        created_ms: 1000,
        labels: { task: 'train-1' },
        status: { state: 'working' },
      },
    ];

    const pm = { name: 'pm-dudu', project: 'dudu', repo: '/repo/dudu', status: 'working' };
    expect(terminalFor(pm, terminals)?.address).toBe('s1:0.0');
    // Background-shell-only `working` message resolves to `idle`!
    expect(pmLiveStatus(pm, terminals)).toBe('idle');

    // Fallback cwd match when label is absent
    const unlabelledPm = { name: 'pm-other', project: 'other', repo: '/repo/dudu' };
    expect(terminalTargetFor(unlabelledPm, terminals)).toMatchObject({ exact: false });

    // Remote machine namespace isolation
    expect(terminalFor({ id: 'train-1', type: 'task' }, terminals, '')).toBeUndefined();
    expect(terminalFor({ id: 'gpu-box/train-1', sourceId: 'train-1', machine: 'gpu-box', type: 'task' }, terminals)?.address).toBe(
      'gpu-box/s2:0.1',
    );

    // CLI dialog classification with numbered quick actions
    const dialog = classifyPmDialog(
      {
        address: 's1:0.0',
        state: 'live',
        cwd: '/repo/dudu',
        argv: ['claude'],
        created_ms: 1000,
        labels: { pm: 'dudu' },
        status: { state: 'blocked', kind: 'permission' },
      },
      'Do you want to allow this bash command?\n❯ 1. Yes, allow once\n  2. No, cancel (Esc)',
    );
    expect(dialog?.kind).toBe('permission');
    expect(dialog?.quickActions[0]).toMatchObject({ action: 'send_keys', keys: '1\r', primary: true });

    expect(contextShort(168_400)).toBe('168k');
    expect(contextLabel(168_400, 'zh')).toBe('上下文 168k');
    expect(pmContextLevel(170_000, 200_000)).toBe('near');
    expect(pmContextLevel(210_000, 200_000)).toBe('over');
    expect(pmContextTip(170_000, 'en', 200_000)).toContain('approaching 200k');

    const taskWithEngine = {
      id: 't-eng',
      pm: 'pm-dudu',
      title: 'Optimize',
      status: 'in_progress',
      rounds: 2,
      engine: { kind: 'claude', profile: 'hard', model: 'claude-opus-4-6', effort: 'high', advisor: 'claude-opus-4-6', escalated: 1 },
    };
    expect(engineLabel(taskWithEngine)).toBe('Opus 4.6·high+Opus');
    expect(engineChip(taskWithEngine, 'en')).toMatchObject({
      name: 'Opus 4.6',
      advisor: 'Opus',
      escalated: true,
    });
  });

  it('groups library docs & memories, round-trips memory frontmatter, computes lightbox zoom, and extracts auto-open refs', () => {
    const sections = groupLibraryDocs([
      { root: 'docs', path: 'decisions.md', kind: 'md', size: 1200, modified: '2026-11-28' },
      { root: 'repo_docs', path: 'docs/design/split.md', kind: 'md', size: 3400, modified: '2026-11-27' },
    ]);
    expect(sections.map((s) => s.id)).toEqual(['docs', 'repo_docs']);
    expect(sections[0].writable).toBe(true);
    expect(sections[1].readOnly).toBe(true);

    const md = buildMemoryMarkdown({
      name: 'Split Panel Ratios!',
      description: 'Keep reader split between 30% and 66%',
      type: 'project',
      topic: 'ui',
      body: 'Dual-mode sizing avoids jarring layout jumps.',
    });
    const fm = parseFrontmatter(md);
    expect(fm.hasFrontmatter).toBe(true);
    expect(fm.fields.name).toBe('split-panel-ratios');
    expect(fm.fields.topic).toBe('ui');
    expect(fm.body).toBe('Dual-mode sizing avoids jarring layout jumps.');

    const memGroups = groupMemories([
      { root: 'memory', path: 'split.md', name: 'split', type: 'project', topic: 'ui', modified: '2026-11-28' },
      { root: 'memory', path: 'trap.md', name: 'trap', type: 'pitfall', topic: 'pitfalls', modified: '2026-11-27' },
      { root: 'personal', path: 'style.md', name: 'style', layer: 'personal', modified: '2026-11-28' },
    ]);
    expect(memGroups.project.primaryTopics[0].id).toBe('ui');
    expect(memGroups.project.foldedTopics[0].id).toBe('pitfalls');
    expect(memGroups.personal.count).toBe(1);

    const lb = computeLightboxLayout({ naturalW: 2000, naturalH: 1000, viewportW: 1000, viewportH: 700, mode: 'fit' });
    expect(lb.isFit).toBe(true);
    expect(lb.fitScale).toBeLessThan(0.5);
    const zoomed = stepLightboxZoom(createImageLightboxState(), 1, lb.fitScale);
    expect(zoomed.mode).toBe('scale');
    expect(zoomed.scale).toBeGreaterThan(lb.fitScale);

    const autoRefs = extractAutoOpenDocRefs(
      'Updated [Architecture](library:docs/arch.md) and ![Mockup](library:docs/mock.png) (`[ignore](library:docs/no.md)`).',
    );
    expect(autoRefs.map((r) => ({ key: r.key, kind: r.kind }))).toEqual([
      { key: 'docs/arch.md', kind: 'doc' },
      { key: 'docs/mock.png', kind: 'image' },
    ]);
  });

  it('merges multi-machine board state, lays out topology graph with cubic Bezier wires, and searches project', () => {
    expect(t('zh', 'waitingCount', 2)).toBe('2 件事等你');
    expect(age(5 * 60_000, 'en')).toBe('5m');
    expect(age(30_000, 'zh')).toBe('刚刚');
    expect(dayLabel('zh', '2026-11-28', '2026-11-28')).toBe('今天');
    expect(clock('2026-11-28 09:45:12', '2026-11-28')).toBe('09:45');

    expect(setupState({ summary: { installed: ['claude'], ready: ['claude'], outdated: [] } })).toBe('ready');
    expect(setupState({ summary: { installed: ['claude'], ready: [], outdated: ['claude'] } })).toBe('outdated');

    const local: PmStatePayload = {
      lang: 'en',
      home: '/Users/user',
      pms: [{ name: 'pm-dudu', project: 'dudu', repo: '/Users/user/project/repos/dudu', status: 'working' }],
      tasks: [
        { id: 't-1', number: 1, pm: 'pm-dudu', title: 'Theme CSS', status: 'in_progress', updated: '2026-11-28 10:00:00' },
        { id: 't-2', number: 2, pm: 'pm-dudu', title: 'Domain tests', status: 'in_progress', updated: '2026-11-28 10:05:00' },
        { id: 't-3', number: 3, pm: 'pm-dudu', title: 'API choice', status: 'blocked', updated: '2026-11-28 10:06:00' },
        { id: 't-4', number: 4, pm: 'pm-dudu', title: 'Init repo', status: 'merged', updated: '2026-11-28 08:00:00' },
      ],
      events: [{ type: 'pm', pm: 'pm-dudu', at: '2026-11-28 10:06:00', text: 'Theme tokens ready.' }],
    };
    const remote: Record<string, PmStatePayload> = {
      'gpu-1': {
        lang: 'en',
        home: '/home/ubuntu',
        pms: [{ name: 'pm-ml', project: 'ml', repo: '/srv/ml', status: 'idle' }],
        tasks: [{ id: 'r-1', number: 1, pm: 'pm-ml', title: 'Eval run', status: 'in_progress' }],
        events: [],
      },
    };

    const terminals: HcTerminal[] = [
      {
        address: 's1:0.0',
        state: 'live',
        cwd: '/Users/user/project/repos/dudu',
        argv: ['claude'],
        created_ms: 1000,
        labels: { pm: 'dudu' },
        status: { state: 'working' },
      },
      {
        address: 's1:0.1',
        state: 'live',
        cwd: '/Users/user/project/repos/dudu',
        argv: ['claude'],
        created_ms: 1000,
        labels: { task: 't-1' },
        status: { state: 'working' },
      },
    ];

    const merged = mergeMachineStates(local, remote);
    expect(merged.pms.map((p) => p.name)).toEqual(['pm-dudu', 'gpu-1/pm-ml']);

    const rows = allPmRows(merged, terminals);
    expect(rows).toHaveLength(2);
    const summary = computeBoardSummary(merged, terminals);
    expect(summary).toMatchObject({ projects: 2, waiting: 1, working: 3 });

    const graph = layoutTopologyGraph(merged, terminals, 1360, 760, { open: ['pm-dudu'], today: '2026-11-28' });
    expect(graph.hub).not.toBeNull();
    expect(graph.hub?.waiting).toBe(1);
    expect(graph.pmNodes).toHaveLength(2);
    expect(graph.taskNodes.length).toBeGreaterThanOrEqual(5);
    expect(graph.wires.length).toBeGreaterThan(0);
    for (const w of graph.wires) {
      expect(w.d).toMatch(/^M [\d.-]+ [\d.-]+ C [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+$/);
    }
    // Active PM & t-1 have live active wires, and sampleWire/arcHops produce smooth packet hops
    const activeWire = graph.wires.find((w) => w.id === 'task:t-1')!;
    expect(activeWire.active).toBe(true);
    const samples = sampleWire(activeWire.points);
    expect(arcHops(samples).length).toBeGreaterThan(0);

    // Unified project search across threads, messages, decisions, and library
    const searchRes = searchProject('Theme', 'all', {
      threads: local.tasks,
      events: local.events,
      libraryDocs: [{ root: 'docs', path: 'theme-guide.md', title: 'Theme Craft Guide', modified: '2026-11-28' }],
      memories: [{ root: 'memory', path: 'theme.md', name: 'theme', description: '4 Herdr themes', modified: '2026-11-28' }],
      pm: local.pms[0],
      today: '2026-11-28',
    });
    expect(searchRes.counts.threads).toBe(1);
    expect(searchRes.counts.messages).toBe(1);
    expect(searchRes.counts.decisions).toBe(1);
    expect(searchRes.counts.library).toBe(1);
    expect(searchRes.counts.all).toBe(4);
  });

  it('keeps shell-hosted PMs online/idle via turn.phase without misclassifying bare shells, exited terminals, or recovery state', () => {
    const devShellClaudeTerm: HcTerminal = {
      address: 'dev/t3',
      state: 'live',
      cwd: '/srv/dudu',
      argv: ['/bin/zsh', '-l'],
      created_ms: 1000,
      labels: { pm: 'shell-pm' },
      status: null,
      foreground: {
        pid: 4210,
        name: 'claude',
        argv: ['claude', '--model', 'opus'],
        cwd: '/srv/dudu',
      },
    };
    const versionedBinaryTerm: HcTerminal = {
      ...devShellClaudeTerm,
      address: 'dev/t4',
      labels: { pm: 'ver-pm' },
      foreground: {
        pid: 4211,
        name: '2.1.112',
        argv: ['/home/dev/.local/bin/claude', '--model', 'opus'],
        cwd: '/srv/dudu',
      },
    };
    const nodeWrappedAgentTerm: HcTerminal = {
      ...devShellClaudeTerm,
      address: 'dev/t5',
      labels: { pm: 'node-pm' },
      foreground: {
        pid: 4212,
        name: 'node',
        argv: ['node', '/usr/local/bin/codex', '--full-auto'],
        cwd: '/srv/dudu',
      },
    };
    const supervisedNoFgTerm: HcTerminal = {
      address: 'dev/t6',
      state: 'live',
      cwd: '/srv/sup',
      argv: ['/bin/zsh'],
      created_ms: 1000,
      labels: { pm: 'sup-pm' },
      status: null,
      foreground: null,
    };
    const bareShellTerm: HcTerminal = {
      address: 'dev/t7',
      state: 'live',
      cwd: '/srv/bare',
      argv: ['/bin/zsh'],
      created_ms: 1000,
      labels: { pm: 'bare-pm' },
      status: null,
      foreground: {
        pid: 4213,
        name: 'zsh',
        argv: ['-zsh'],
        cwd: '/srv/bare',
      },
    };
    const exitedTerm: HcTerminal = {
      address: 'dev/t8',
      state: 'finished',
      cwd: '/srv/exited',
      argv: ['/bin/zsh'],
      created_ms: 1000,
      finished_ms: 2000,
      exit_code: 0,
      labels: { pm: 'exited-pm' },
      status: null,
      foreground: {
        pid: 4214,
        name: 'claude',
        argv: ['claude'],
        cwd: '/srv/exited',
      },
    };
    const terminals: HcTerminal[] = [
      devShellClaudeTerm,
      versionedBinaryTerm,
      nodeWrappedAgentTerm,
      supervisedNoFgTerm,
      bareShellTerm,
      exitedTerm,
    ];

    const baseShellPm = {
      name: 'dev/pm-shell-pm',
      sourceName: 'pm-shell-pm',
      project: 'shell-pm',
      slug: 'shell-pm',
      machine: 'dev',
      repo: '/srv/dudu',
      pane: 'hc:t3',
      terminal: 't3',
      status: '',
    };

    // 1. Shell-hosted PM with hc status=null & pm.status='': working -> idle -> null
    const workingPm = { ...baseShellPm, turn: { phase: 'working', health: 'ok' }, supervised: true };
    expect(pmLiveStatus(workingPm, terminals)).toBe('working');
    expect(pmRecoveryState(workingPm, devShellClaudeTerm)).toBeNull();

    const idlePmWithFg = { ...baseShellPm, turn: { phase: 'idle', health: 'unknown' }, supervised: false };
    expect(pmLiveStatus(idlePmWithFg, terminals)).toBe('idle');
    expect(pmRecoveryState(idlePmWithFg, devShellClaudeTerm)).toBeNull();

    const nullPhasePm = { ...baseShellPm, turn: { phase: null }, supervised: true };
    expect(pmLiveStatus(nullPhasePm, terminals)).toBe('unknown');
    expect(pmRecoveryState(nullPhasePm, devShellClaudeTerm)).toBe('starting');

    // 2. Versioned binary & node-wrapped agent foreground detection
    const verPm = { ...baseShellPm, name: 'dev/pm-ver-pm', project: 'ver-pm', pane: 'hc:t4', terminal: 't4', turn: { phase: 'idle' } };
    expect(pmLiveStatus(verPm, terminals)).toBe('idle');
    expect(pmRecoveryState(verPm, versionedBinaryTerm)).toBeNull();

    const nodePm = { ...baseShellPm, name: 'dev/pm-node-pm', project: 'node-pm', pane: 'hc:t5', terminal: 't5', turn: { phase: 'idle' } };
    expect(pmLiveStatus(nodePm, terminals)).toBe('idle');
    expect(pmRecoveryState(nodePm, nodeWrappedAgentTerm)).toBeNull();

    // 3. Supervised PM without foreground vs unsupervised without foreground
    const supPmV1 = { ...baseShellPm, name: 'dev/pm-sup-pm', project: 'sup-pm', pane: 'hc:t6', terminal: 't6', supervised: true, turn: { phase: 'idle' } };
    expect(pmLiveStatus(supPmV1, terminals)).toBe('idle');
    expect(pmRecoveryState(supPmV1, supervisedNoFgTerm)).toBeNull();

    const supPmV2 = {
      ...baseShellPm,
      name: 'dev/pm-sup-pm',
      project: 'sup-pm',
      pane: 'hc:t6',
      terminal: 't6',
      turn2: { supervised: true, turn: { phase: 'idle', health: 'ok' } },
    };
    expect(pmLiveStatus(supPmV2, terminals)).toBe('idle');
    expect(pmRecoveryState(supPmV2, supervisedNoFgTerm)).toBeNull();

    const unsupNoFgPm = {
      ...baseShellPm,
      name: 'dev/pm-sup-pm',
      project: 'sup-pm',
      pane: 'hc:t6',
      terminal: 't6',
      supervised: false,
      turn: { phase: 'idle', health: 'unknown' },
    };
    expect(pmLiveStatus(unsupNoFgPm, terminals)).toBe('unknown');
    expect(pmRecoveryState(unsupNoFgPm, supervisedNoFgTerm)).toBe('starting');

    // 4. Bare shell (zsh in foreground) stays unknown/starting even if turn.phase='idle' or stale supervised=true
    const barePm = {
      ...baseShellPm,
      name: 'dev/pm-bare-pm',
      project: 'bare-pm',
      pane: 'hc:t7',
      terminal: 't7',
      supervised: false,
      turn: { phase: 'idle' },
    };
    expect(pmLiveStatus(barePm, terminals)).toBe('unknown');
    expect(pmRecoveryState(barePm, bareShellTerm)).toBe('starting');

    const barePmStaleSup = { ...barePm, supervised: true };
    expect(pmLiveStatus(barePmStaleSup, terminals)).toBe('unknown');
    expect(pmRecoveryState(barePmStaleSup, bareShellTerm)).toBe('starting');

    // 5. Exited terminal always resolves to offline
    const exitedPm = {
      ...baseShellPm,
      name: 'dev/pm-exited-pm',
      project: 'exited-pm',
      pane: 'hc:t8',
      terminal: 't8',
      supervised: true,
      turn: { phase: 'idle' },
    };
    expect(pmLiveStatus(exitedPm, terminals)).toBe('offline');
    expect(pmRecoveryState(exitedPm, exitedTerm)).toBe('offline');

    // 6. Explicit offline / starting / blocked states do not regress
    const offlineRestartPm = { ...baseShellPm, status: 'offline', supervised: false, turn: { phase: 'idle', health: 'unknown' } };
    expect(pmLiveStatus(offlineRestartPm, terminals)).toBe('unknown');
    expect(pmRecoveryState(offlineRestartPm, devShellClaudeTerm)).toBe('starting');

    const startingPm = { ...baseShellPm, supervised: true, turn: { phase: 'starting' } };
    expect(pmLiveStatus(startingPm, terminals)).toBe('unknown');
    expect(pmRecoveryState(startingPm, devShellClaudeTerm)).toBe('starting');

    const blockedHealthPm = { ...baseShellPm, supervised: true, turn: { phase: 'idle', health: 'blocked' } };
    expect(pmLiveStatus(blockedHealthPm, terminals)).toBe('unknown');
    expect(pmRecoveryState(blockedHealthPm, devShellClaudeTerm)).toBe('blocked');

    // 7. Board grouping: idle shell-hosted PMs (foreground agent or supervised) stay in online
    // (never drop to inactive/休眠离线), while bare shell, null-phase, and exited terminal stay in inactive.
    const remoteState: PmStatePayload = {
      home: '/srv/ledger',
      lang: 'zh',
      pms: [
        { name: 'pm-shell-pm', project: 'shell-pm', slug: 'shell-pm', repo: '/srv/dudu', pane: 'hc:t3', terminal: 't3', status: '', supervised: true, turn: { phase: 'idle', health: 'ok' } },
        { name: 'pm-ver-pm', project: 'ver-pm', slug: 'ver-pm', repo: '/srv/dudu', pane: 'hc:t4', terminal: 't4', status: '', turn: { phase: 'working', health: 'ok' } },
        { name: 'pm-node-pm', project: 'node-pm', slug: 'node-pm', repo: '/srv/dudu', pane: 'hc:t5', terminal: 't5', status: '', turn: { phase: null } },
        { name: 'pm-sup-pm', project: 'sup-pm', slug: 'sup-pm', repo: '/srv/sup', pane: 'hc:t6', terminal: 't6', status: '', supervised: true, turn: { phase: 'idle' } },
        { name: 'pm-bare-pm', project: 'bare-pm', slug: 'bare-pm', repo: '/srv/bare', pane: 'hc:t7', terminal: 't7', status: '', supervised: false, turn: { phase: 'idle' } },
        { name: 'pm-exited-pm', project: 'exited-pm', slug: 'exited-pm', repo: '/srv/exited', pane: 'hc:t8', terminal: 't8', status: '', supervised: true, turn: { phase: 'idle' } },
      ],
      tasks: [],
      events: [],
    };
    const merged = mergeMachineStates({ home: '/local/ledger', lang: 'zh', pms: [], tasks: [], events: [] }, { dev: remoteState });
    const rows = allPmRows(merged, terminals);
    const byKey = new Map(rows.map((r) => [r.key, r]));

    expect(byKey.get('dev/pm-shell-pm')?.status).toBe('idle');
    expect(projectRowGroup(byKey.get('dev/pm-shell-pm')!)).toBe('online');
    expect(byKey.get('dev/pm-ver-pm')?.status).toBe('working');
    expect(projectRowGroup(byKey.get('dev/pm-ver-pm')!)).toBe('online');
    expect(byKey.get('dev/pm-sup-pm')?.status).toBe('idle');
    expect(projectRowGroup(byKey.get('dev/pm-sup-pm')!)).toBe('online');
    expect(byKey.get('dev/pm-node-pm')?.status).toBe('unknown');
    expect(byKey.get('dev/pm-bare-pm')?.status).toBe('unknown');
    expect(byKey.get('dev/pm-exited-pm')?.status).toBe('offline');

    const groups = groupProjectRows(rows);
    expect(groups.attention).toHaveLength(0);
    expect(groups.online.map((r) => r.key)).toEqual(['dev/pm-shell-pm', 'dev/pm-sup-pm', 'dev/pm-ver-pm']);
    expect(groups.inactive.map((r) => r.key)).toEqual(['dev/pm-bare-pm', 'dev/pm-exited-pm', 'dev/pm-node-pm']);
  });

  it('derives sidebar waiting count from live tasks rather than stale pm.counts.waiting once a task transitions to paused', () => {
    const local: PmStatePayload = {
      home: '/tmp/ledger',
      lang: 'en',
      pms: [
        {
          name: 'pm-orbit',
          project: 'orbit',
          slug: 'orbit',
          repo: '/workspace/orbit',
          pane: 'hc:t1',
          terminal: 't1',
          status: 'done',
          counts: { working: 0, waiting: 2, review: 1, proposed: 0, merged_today: 0 },
        },
      ],
      tasks: [
        { id: 't-open-blocked', pm: 'pm-orbit', title: 'Decision A', status: 'blocked' },
        { id: 't-now-paused', pm: 'pm-orbit', title: 'Task B', status: 'paused' },
        { id: 't-cleanup', pm: 'pm-orbit', title: 'Cleanup C', status: 'blocked', cleanup: true },
      ],
      events: [],
    };
    const merged = mergeMachineStates(local, {});
    const rows = allPmRows(merged, [
      {
        address: 't1',
        state: 'live',
        cwd: '/workspace/orbit',
        created_ms: 1,
        argv: ['claude'],
        labels: { pm: 'orbit' },
        status: { state: 'done', app: 'claude' },
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].waiting).toBe(1);
    expect(rows[0].attention?.blockedTasks).toBe(1);
    expect(rows[0].attention?.total).toBe(1);
  });
});
