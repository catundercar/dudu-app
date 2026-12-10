// @vitest-environment jsdom
import React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import { SIDE_TABS_STORAGE_KEY } from '../../../domain';
import { AppProvider, useApp } from '../../../state/AppContext';
import { ContextMenuProvider } from '../../ui';
import { resetOverlayRegistryForTests } from '../../ui/OverlayRegistry';
import { clearAllDocEditorDrafts, makeDocDraftCacheKey } from '../DocTabView';
import { SplitWorkbench } from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function createPointerEvent(
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: {
    button?: number;
    clientX?: number;
    clientY?: number;
    pointerId?: number;
    bubbles?: boolean;
  } = {},
): Event {
  const Ctor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
  const ev = new Ctor(type, {
    bubbles: init.bubbles ?? true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  if (typeof init.pointerId === 'number' && !('pointerId' in ev)) {
    Object.defineProperty(ev, 'pointerId', { value: init.pointerId, configurable: true });
  }
  return ev;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    key(i: number) {
      return [...map.keys()][i] ?? null;
    },
    removeItem(k: string) {
      map.delete(k);
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
  };
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function setupMockBridge(lang: 'en' | 'zh' = 'en') {
  let pmStateCalls = 0;
  vi.spyOn(tauriBridge, 'pmState').mockImplementation(() => {
    pmStateCalls += 1;
    const payload = {
      home: '/tmp/dudu-split-test',
      lang,
      pms: [
        {
          name: 'pm-orbit',
          project: 'orbit',
          slug: 'orbit',
          repo: '/workspace/orbit',
          folders: [{ path: '/workspace/orbit', alias: 'orbit', git: true, exists: true }],
          status: 'working',
        },
      ],
      tasks: [
        {
          id: 't-1',
          number: 12,
          pm: 'pm-orbit',
          title: 'Split workbench drag test',
          status: 'in_progress',
          branch: 'feat/split-drag',
          updated: '2026-12-06 02:00:00',
        },
      ],
      helpers: [
        {
          key: 'h-1',
          pm: 'pm-orbit',
          name: 'helper-1',
          kind: 'claude',
          status: 'idle',
          cwd: '/workspace/orbit',
          terminal: 't99',
        },
      ],
      quick_sessions: [],
      events: [],
    };
    if (pmStateCalls === 1) return Promise.resolve(payload);
    return new Promise((resolve) => setTimeout(() => resolve(payload), 10_000));
  });

  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
    agents: {},
    summary: { detected: [], installed: [], ready: [], outdated: [] },
  });
  vi.spyOn(tauriBridge, 'listDirEntries').mockResolvedValue({
    current: '/workspace/orbit',
    truncated: false,
    entries: [
      { name: 'README.md', path: '/workspace/orbit/README.md', isDir: false, size: 32, isSymlink: false },
    ],
  });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
    if (sub === 'file') {
      const pathArg = String(args[args.length - 1] ?? 'spec.md');
      if (pathArg === 'left.md') {
        return { root: 'docs', path: 'left.md', text: '# Left\n\nInitial left.', size: 22, version: 'v-left' };
      }
      if (pathArg === 'right.md') {
        return { root: 'docs', path: 'right.md', text: '# Right\n\nInitial right.', size: 24, version: 'v-right' };
      }
      return { root: 'docs', path: pathArg, text: '# Spec\n\nSplit pane doc body.', size: 30, version: 'v42' };
    }
    if (sub === 'log') {
      return { entries: [{ n: 0, at: '2026-12-06 02:00:00', by: 'worker', text: 'working' }], earlier: 0, total: 1 };
    }
    if (sub === 'session') {
      return { items: [{ type: 'text', at: '2026-12-06 02:00:10', text: 'Thread split body' }], from: 0, earlier: false };
    }
    return {};
  });
  vi.spyOn(tauriBridge, 'hcSpawnWorkbenchShell').mockResolvedValue({
    address: 'sh-split-1',
    name: 'shell-1',
    labels: { dudu_workbench_shell: '1' },
    argv: ['zsh'],
    cwd: '/workspace/orbit',
    state: 'live',
    created_ms: 1000,
  });
  vi.spyOn(tauriBridge, 'hcCloseWorkbenchShell').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
  vi.spyOn(tauriBridge, 'openWorkbenchPty').mockResolvedValue({
    write: vi.fn(),
    resize: vi.fn(),
    close: vi.fn(),
  });
}

function WorkbenchTestHarness() {
  const { openWorkbenchTool, openThreadInPanel, openDocInPanel, openHelperInPanel, setLang, refreshAll } = useApp();
  return (
    <div>
      <button type="button" data-testid="btn-refresh-all" onClick={() => void refreshAll()}>
        Refresh
      </button>
      <button type="button" data-testid="btn-open-browser" onClick={() => openWorkbenchTool('browser')}>
        Browser
      </button>
      <button type="button" data-testid="btn-open-files" onClick={() => openWorkbenchTool('files')}>
        Files
      </button>
      <button
        type="button"
        data-testid="btn-open-thread"
        onClick={() => openThreadInPanel('t-1', { title: '#12 Split workbench drag test' })}
      >
        Thread
      </button>
      <button
        type="button"
        data-testid="btn-open-doc"
        onClick={() =>
          openDocInPanel({
            kind: 'doc',
            id: 'docs/spec.md',
            title: 'spec.md',
            payload: { root: 'docs', path: 'spec.md', writable: true },
          })
        }
      >
        Doc
      </button>
      <button
        type="button"
        data-testid="btn-open-doc-left"
        onClick={() =>
          openDocInPanel({
            kind: 'doc',
            id: 'docs/left.md',
            title: 'left.md',
            payload: { root: 'docs', path: 'left.md', writable: true },
          })
        }
      >
        Left Doc
      </button>
      <button
        type="button"
        data-testid="btn-open-doc-right"
        onClick={() =>
          openDocInPanel({
            kind: 'doc',
            id: 'docs/right.md',
            title: 'right.md',
            payload: { root: 'docs', path: 'right.md', writable: true },
          })
        }
      >
        Right Doc
      </button>
      <button
        type="button"
        data-testid="btn-open-new-doc"
        onClick={() =>
          openDocInPanel({
            kind: 'doc',
            id: 'docs/__new_1',
            title: 'new-doc.md',
            payload: { root: 'docs', path: 'new-doc.md', isNew: true, mode: 'edit', writable: true },
          })
        }
      >
        New Doc
      </button>
      <button
        type="button"
        data-testid="btn-open-helper"
        onClick={() => openHelperInPanel('h-1', { title: 'helper-1' })}
      >
        Helper
      </button>
      <button type="button" data-testid="btn-lang-zh" onClick={() => setLang('zh')}>
        ZH
      </button>
    </div>
  );
}

describe('SplitWorkbench elastic width resize & internal drag-and-drop split panes', () => {
  let container: HTMLDivElement | null = null;
  let memStorage: Storage;

  beforeEach(() => {
    vi.useFakeTimers();
    resetOverlayRegistryForTests();
    memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: memStorage, writable: true, configurable: true });
    Object.defineProperty(window, 'localStorage', { value: memStorage, writable: true, configurable: true });
    Object.defineProperty(window, 'innerWidth', { value: 1920, writable: true, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetOverlayRegistryForTests();
    memStorage.clear();
    clearAllDocEditorDrafts();
    if (container) {
      container.remove();
      container = null;
    }
  });

  it('allows dragging compact Threads panel past 500px and dragging tabs into horizontal/vertical splits with ghost pill, blue overlay, divider resize, and auto-merge', async () => {
    setupMockBridge('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1920} />
          </ContextMenuProvider>
        </AppProvider>,
      );
    });

    // 1. Drag outer resize grip in compact mode past old 500px limit -> expands smoothly to ~868px
    const grip = container.querySelector<HTMLElement>('.panel-grip')!;
    expect(grip).toBeTruthy();
    await act(async () => {
      grip.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 1200, pointerId: 1 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 700, pointerId: 1 }));
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 700, pointerId: 1 }));
    });
    const aside = container.querySelector<HTMLElement>('aside')!;
    const expandedCompactWidth = parseInt(aside.style.width, 10);
    expect(expandedCompactWidth).toBeGreaterThan(700);

    // 2. Open Browser & Files tabs in single pane
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-browser"]')!.click();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-files"]')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="files-tab-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="browser-tab-view"]')).toBeNull();

    // Mock bounding rects on body & single pane for deterministic drag-and-drop geometry
    const bodyEl = container.querySelector<HTMLElement>('[data-testid="split-workbench-body"]')!;
    const pane1El = container.querySelector<HTMLElement>('[data-workbench-pane-id="pane-1"]')!;
    vi.spyOn(bodyEl, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));
    vi.spyOn(pane1El, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));

    // 3. Drag 'Files' tab to the right side of pane-1 -> shows ghost card + translucent blue overlay with 'Split right'
    const filesTab = container.querySelector<HTMLElement>('[data-testid="workbench-tab-files:workspace"]')!;
    await act(async () => {
      filesTab.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 220, clientY: 24, pointerId: 2 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 620, clientY: 320, pointerId: 2 }));
    });

    const ghost = container.querySelector('[data-testid="workbench-drag-ghost"]');
    expect(ghost?.textContent).toBe('Files');
    const overlay = container.querySelector('[data-testid="workbench-drop-overlay"]');
    expect(overlay?.getAttribute('data-drop-target')).toBe('pane-1');
    expect(overlay?.getAttribute('data-drop-zone')).toBe('right');
    expect(container.querySelector('[data-testid="workbench-drop-overlay-pill"]')?.textContent).toBe('Split right');

    // Drop -> creates horizontal 2-pane split rendering BOTH Browser & Files simultaneously
    await act(async () => {
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 620, clientY: 320, pointerId: 2 }));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="workbench-drag-ghost"]')).toBeNull();
    expect(container.querySelector('[data-testid="workbench-split-split-1"]')?.getAttribute('data-direction')).toBe(
      'horizontal',
    );
    expect(container.querySelector('[data-testid="browser-tab-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="files-tab-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="workbench-pane-header-pane-1"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="workbench-pane-header-pane-2"]')).toBeTruthy();

    // 4. Switch to Chinese -> drag Files to outer TOP edge of workbench -> shows '向上分屏' + full-span root top drop
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-lang-zh"]')!.click();
    });
    const bodyElAfterSplit = container.querySelector<HTMLElement>('[data-testid="split-workbench-body"]')!;
    vi.spyOn(bodyElAfterSplit, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));
    const filesTabInPane2 = container.querySelector<HTMLElement>('[data-testid="workbench-tab-files:workspace"]')!;
    await act(async () => {
      filesTabInPane2.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 600, clientY: 64, pointerId: 3 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 500, clientY: 56, pointerId: 3 }));
    });
    const zhOverlay = container.querySelector('[data-testid="workbench-drop-overlay"]');
    expect(zhOverlay?.getAttribute('data-drop-target')).toBe('root');
    expect(zhOverlay?.getAttribute('data-drop-zone')).toBe('top');
    expect(container.querySelector('[data-testid="workbench-drop-overlay-pill"]')?.textContent).toBe('向上分屏');

    await act(async () => {
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 500, clientY: 56, pointerId: 3 }));
    });
    const verticalSplit = container.querySelector<HTMLElement>('[data-testid^="workbench-split-"]')!;
    expect(verticalSplit.getAttribute('data-direction')).toBe('vertical');

    // 5. Drag internal split divider to resize ratio via Pointer Events, then double-click to reset
    vi.spyOn(verticalSplit, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));
    const divider = container.querySelector<HTMLElement>('[data-testid^="workbench-divider-"]')!;
    await act(async () => {
      divider.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 400, clientY: 348, pointerId: 4 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 400, clientY: 468, pointerId: 4 }));
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 400, clientY: 468, pointerId: 4 }));
    });
    const firstChild = verticalSplit.children[0] as HTMLElement;
    expect(firstChild.style.flex).toContain('0.7');
    await act(async () => {
      divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(firstChild.style.flex).toContain('0.5');

    // 6. Clicking bottom pane switches focus cleanly; per-pane '+' opens launcher in that pane
    const pane1 = container.querySelector<HTMLElement>('[data-testid="workbench-pane-pane-1"]')!;
    await act(async () => {
      pane1.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(pane1.getAttribute('data-focused')).toBe('true');

    const pane1Plus = pane1.querySelector<HTMLButtonElement>('[data-pane-new-tab="pane-1"]')!;
    await act(async () => {
      pane1Plus.click();
    });
    expect(pane1.querySelector('[data-testid="workbench-launcher-view"]')).toBeTruthy();
    // Click Terminal inside pane-1 launcher -> replaces pane-1 launcher without disturbing top Files pane!
    await act(async () => {
      pane1.querySelector<HTMLButtonElement>('[data-testid="launcher-item-terminal"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pane1.querySelector('[data-testid="terminal-tab-view"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="files-tab-view"]')).toBeTruthy();

    // 7. Closing the sole tab in the top pane auto-merges cleanly back into single pane
    const closeFilesBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="workbench-tab-close-files:workspace"]',
    )!;
    await act(async () => {
      closeFilesBtn.click();
    });
    expect(container.querySelector('[data-testid^="workbench-split-"]')).toBeNull();
    expect(container.querySelector('[data-testid="split-merge-panes-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="split-quick-right-btn"]')).toBeTruthy();

    await act(async () => root.unmount());
  });

  it('supports context menu Split right / Split down / Merge panes, renders Thread/Doc/Helper in split panes, and migrates legacy localStorage with zero errors', async () => {
    // Seed legacy single-pane localStorage data (no paneLayout / focusedPaneId)
    memStorage.setItem(
      SIDE_TABS_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        projects: {
          'pm-orbit': {
            indexTab: 'threads',
            showingIndex: false,
            activeTabKey: 'doc:docs/spec.md',
            updatedAt: 1000,
            tabs: [
              {
                key: 'doc:docs/spec.md',
                kind: 'doc',
                id: 'docs/spec.md',
                title: 'spec.md',
                pinned: true,
                lastActiveAt: 1000,
                payload: { root: 'docs', path: 'spec.md', writable: true },
              },
            ],
          },
        },
      }),
    );

    setupMockBridge('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Legacy doc tab restored cleanly without error
    expect(container.textContent).toContain('Split pane doc body.');

    // Open Thread tab, then right-click Thread tab -> choose "Split down"
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-thread"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const threadTab = container.querySelector<HTMLElement>('[data-testid="workbench-tab-thread:t-1"]')!;
    await act(async () => {
      threadTab.dispatchEvent(new MouseEvent('contextmenu', { clientX: 200, clientY: 20, bubbles: true, cancelable: true }));
    });
    const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const splitDownItem = menuItems.find((el) => el.textContent?.includes('Split down'))!;
    expect(splitDownItem).toBeTruthy();
    await act(async () => {
      splitDownItem.click();
      await Promise.resolve();
    });

    // Both DocTabView and ThreadDetailTab render simultaneously in a vertical split
    expect(container.querySelector('[data-testid^="workbench-split-"]')?.getAttribute('data-direction')).toBe(
      'vertical',
    );
    expect(container.textContent).toContain('Split pane doc body.');
    expect(container.textContent).toContain('Thread split body');

    // Open Helper in focused pane -> renders cleanly alongside Doc
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-helper"]')!.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Split pane doc body.');
    expect(container.textContent).toContain('helper-1');

    // Click header Merge panes button -> smoothly collapses back to single pane
    const mergeBtn = container.querySelector<HTMLButtonElement>('[data-testid="split-merge-panes-btn"]')!;
    expect(mergeBtn).toBeTruthy();
    await act(async () => {
      mergeBtn.click();
    });
    expect(container.querySelector('[data-testid^="workbench-split-"]')).toBeNull();

    await act(async () => root.unmount());
  });

  it('preserves unsaved DocTabView draft body and --if-version across splitting and merging', async () => {
    setupMockBridge('en');
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: JSON.stringify({ version: 'v43' }), stderr: '' });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open spec.md (version v42), enter edit mode, type unsaved edits
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    expect(editBtn).toBeTruthy();
    await act(async () => {
      editBtn.click();
    });
    const textareaBefore = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textareaBefore.value).toContain('Split pane doc body.');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textareaBefore, '# Spec\n\nUnsaved edits preserved across split.');
      textareaBefore.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Click quick "Split right" -> remounts pane-1 inside split tree
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="split-quick-right-btn"]')!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid^="workbench-split-"]')).toBeTruthy();

    // Original pane's DocTabView must keep the exact unsaved draft text (NOT blank!)
    const pane1 = container.querySelector<HTMLElement>('[data-testid="workbench-pane-pane-1"]')!;
    const textareaAfterSplit = pane1.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(textareaAfterSplit.value).toBe('# Spec\n\nUnsaved edits preserved across split.');

    // Saving after split must send both the unsaved draft AND --if-version=v42
    const saveBtn = Array.from(pane1.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Save'),
    )!;
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const saveArgs = pmExecSpy.mock.calls[0][0] as string[];
    expect(saveArgs).toContain('--text=# Spec\n\nUnsaved edits preserved across split.');
    expect(saveArgs).toContain('--if-version=v42');

    await act(async () => root.unmount());
  });

  it('scopes Cmd+S to only the focused pane/editor when two DocTabViews are editing side-by-side', async () => {
    setupMockBridge('en');
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: JSON.stringify({ version: 'v-saved' }), stderr: '' });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open left.md and right.md, then split right.md to the right pane
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc-left"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc-right"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="split-quick-right-btn"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const leftPane = container.querySelector<HTMLElement>('[data-testid="workbench-pane-pane-1"]')!;
    const rightPane = container.querySelector<HTMLElement>('[data-testid="workbench-pane-pane-2"]')!;

    // Enter edit mode in BOTH left and right docs and modify both
    const leftEditBtn = Array.from(leftPane.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    await act(async () => {
      leftEditBtn.click();
    });
    const leftTextarea = leftPane.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(leftTextarea, '# Left\n\nUnsaved left draft.');
      leftTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const rightEditBtn = Array.from(rightPane.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    await act(async () => {
      rightEditBtn.click();
    });
    const rightTextarea = rightPane.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(rightTextarea, '# Right\n\nUnsaved right draft.');
      rightTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Focus right pane & press Cmd+S once on right textarea -> MUST save ONLY right.md
    await act(async () => {
      rightPane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      rightTextarea.focus();
      rightTextarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const savedArgs = pmExecSpy.mock.calls[0][0] as string[];
    expect(savedArgs).toContain('right.md');
    expect(savedArgs).toContain('--if-version=v-right');
    expect(savedArgs).toContain('--text=# Right\n\nUnsaved right draft.');
    // Left pane remains in edit mode with its unsaved draft untouched
    expect(leftPane.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe('# Left\n\nUnsaved left draft.');

    await act(async () => root.unmount());
  });

  it('shows blue drop overlay and splits cleanly when dragging a header tab while on the Threads index view', async () => {
    setupMockBridge('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open spec.md, then click Threads in skyline header to return to Threads index list
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const threadsBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-testid="split-skyline-header"] [role="tab"]'),
    ).find((b) => b.textContent?.includes('Threads'))!;
    expect(threadsBtn).toBeTruthy();
    await act(async () => {
      threadsBtn.click();
    });
    // Confirm we are on Threads index view (showing thread task title) and header still has spec.md tab pill
    expect(container.textContent).toContain('Split workbench drag test');
    const docTabInHeader = container.querySelector<HTMLElement>('[data-testid="workbench-tab-doc:docs/spec.md"]')!;
    expect(docTabInHeader).toBeTruthy();

    const bodyEl = container.querySelector<HTMLElement>('[data-testid="split-workbench-body"]')!;
    vi.spyOn(bodyEl, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));

    // Drag spec.md from skyline header to right edge of Threads index body via Pointer Events
    await act(async () => {
      docTabInHeader.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 240, clientY: 24, pointerId: 5 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 840, clientY: 320, pointerId: 5 }));
    });

    expect(container.querySelector('[data-testid="workbench-drag-ghost"]')?.textContent).toBe('spec.md');
    const overlay = container.querySelector('[data-testid="workbench-drop-overlay"]');
    expect(overlay).toBeTruthy();
    expect(overlay?.getAttribute('data-drop-target')).toBe('root');
    expect(overlay?.getAttribute('data-drop-zone')).toBe('right');
    expect(container.querySelector('[data-testid="workbench-drop-overlay-pill"]')?.textContent).toBe('Split right');

    // Drop -> exits Threads index and splits horizontally with spec.md in the right pane
    await act(async () => {
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 840, clientY: 320, pointerId: 5 }));
      await Promise.resolve();
    });
    const splitEl = container.querySelector<HTMLElement>('[data-testid^="workbench-split-"]');
    expect(splitEl).toBeTruthy();
    expect(splitEl?.getAttribute('data-direction')).toBe('horizontal');
    const panes = container.querySelectorAll('[data-workbench-pane-id]');
    expect(panes).toHaveLength(2);
    expect(panes[1].textContent).toContain('Split pane doc body.');

    await act(async () => root.unmount());
  });

  it('isolates DocTabView drafts across gateways/hosts for same-named projects and paths', async () => {
    expect(makeDocDraftCacheKey('pm-orbit', 'doc:docs/spec.md', 'gw-a')).not.toBe(
      makeDocDraftCacheKey('pm-orbit', 'doc:docs/spec.md', 'gw-b'),
    );

    let currentHost = 'gw-a';
    let hostEpoch = 1;
    let hostChangeCb: ((hostId: string, epoch: number) => void) | null = null;

    vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => currentHost);
    vi.spyOn(tauriBridge, 'getActiveHostEpoch').mockImplementation(() => hostEpoch);
    vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation((cb) => {
      hostChangeCb = cb;
      return () => {
        hostChangeCb = null;
      };
    });

    vi.spyOn(tauriBridge, 'pmState').mockImplementation(async () => ({
      home: `/tmp/${currentHost}`,
      lang: 'en',
      pms: [
        {
          name: 'pm-orbit',
          project: 'orbit',
          slug: 'orbit',
          repo: `/workspace/${currentHost}/orbit`,
          status: 'working',
        },
      ],
      tasks: [],
      quick_sessions: [],
      events: [],
    }));
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub) => {
      if (sub === 'file') {
        return {
          root: 'docs',
          path: 'spec.md',
          text: `# Spec (${currentHost})\n\nDisk body from ${currentHost}.`,
          size: 40,
          version: `v-${currentHost}`,
        };
      }
      return {};
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // On gw-a: open spec.md, enter edit mode, type gw-a draft
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const editBtnA = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    await act(async () => {
      editBtnA.click();
    });
    const taA = container.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(taA, 'SECRET DRAFT FOR GW-A ONLY');
      taA.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(taA.value).toBe('SECRET DRAFT FOR GW-A ONLY');

    // Switch gateway host to gw-b (same project name pm-orbit, same doc path docs/spec.md)
    currentHost = 'gw-b';
    hostEpoch += 1;
    await act(async () => {
      hostChangeCb?.('gw-b', hostEpoch);
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-refresh-all"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open spec.md on gw-b -> MUST show gw-b disk content, NEVER gw-a's draft!
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Disk body from gw-b.');
    expect(container.textContent).not.toContain('SECRET DRAFT FOR GW-A ONLY');

    // Edit spec.md on gw-b with gw-b draft
    const editBtnB = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    await act(async () => {
      editBtnB.click();
    });
    const taB = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(taB.value).toContain('Disk body from gw-b.');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(taB, 'DRAFT FOR GW-B ONLY');
      taB.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Switch back to gw-a -> MUST restore gw-a's own draft, NEVER gw-b's draft!
    currentHost = 'gw-a';
    hostEpoch += 1;
    await act(async () => {
      hostChangeCb?.('gw-a', hostEpoch);
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-refresh-all"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const taABack = container.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(taABack).toBeTruthy();
    expect(taABack.value).toBe('SECRET DRAFT FOR GW-A ONLY');

    await act(async () => root.unmount());
  });

  it('preserves v2 edits and updates loadedVersion when an in-flight v1 save finishes after splitting', async () => {
    setupMockBridge('en');
    let resolveFirstSave!: (res: { code: number; stdout: string; stderr: string }) => void;
    let callNum = 0;
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(() => {
      callNum += 1;
      if (callNum === 1) {
        return new Promise((resolve) => {
          resolveFirstSave = resolve;
        });
      }
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ version: 'v44' }), stderr: '' });
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open spec.md (v42), enter edit mode, type v1 edit
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    await act(async () => {
      editBtn.click();
    });
    const ta1 = container.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(ta1, '# Spec\n\nEdit v1');
      ta1.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Start saving v1 (stays in-flight!)
    const saveBtn1 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Save'),
    )!;
    await act(async () => {
      saveBtn1.click();
    });
    expect(pmExecSpy).toHaveBeenCalledTimes(1);

    // While v1 save is STILL in-flight, split right and continue typing v2 in the remounted pane-1
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="split-quick-right-btn"]')!.click();
      await Promise.resolve();
    });
    const pane1 = container.querySelector<HTMLElement>('[data-testid="workbench-pane-pane-1"]')!;
    const ta2 = pane1.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(ta2.value).toBe('# Spec\n\nEdit v1');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(ta2, '# Spec\n\nEdit v2 continued during save');
      ta2.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // NOW resolve the stale in-flight v1 save response (returning version v43)
    await act(async () => {
      resolveFirstSave({ code: 0, stdout: JSON.stringify({ version: 'v43' }), stderr: '' });
      await Promise.resolve();
      await Promise.resolve();
    });

    // MUST stay in edit mode with v2 text completely intact!
    const taAfterResolve = pane1.querySelector<HTMLTextAreaElement>('textarea');
    expect(taAfterResolve).toBeTruthy();
    expect(taAfterResolve?.value).toBe('# Spec\n\nEdit v2 continued during save');

    // Saving v2 now MUST send --text=...v2 AND --if-version=v43 (the updated baseline version!)
    const saveBtn2 = Array.from(pane1.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Save'),
    )!;
    await act(async () => {
      saveBtn2.click();
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledTimes(2);
    const secondSaveArgs = pmExecSpy.mock.calls[1][0] as string[];
    expect(secondSaveArgs).toContain('--text=# Spec\n\nEdit v2 continued during save');
    expect(secondSaveArgs).toContain('--if-version=v43');

    await act(async () => root.unmount());
  });

  it('never intercepts Cmd+S when workbench is hidden/collapsed or when focus is in the main conversation composer', async () => {
    setupMockBridge('en');
    const pmExecSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValue({ code: 0, stdout: JSON.stringify({ version: 'v43' }), stderr: '' });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <textarea data-testid="main-composer-input" defaultValue="hello main chat" />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open spec.md and enter edit mode with unsaved edits
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    await act(async () => {
      editBtn.click();
    });
    const docTa = container.querySelector<HTMLTextAreaElement>('[data-doc-tab-root="true"] textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(docTa, '# Spec\n\nHidden draft should not auto-save.');
      docTa.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // 1. Even while workbench is OPEN, pressing Cmd+S inside main conversation composer MUST NOT save DocTabView
    const mainComposer = container.querySelector<HTMLTextAreaElement>('[data-testid="main-composer-input"]')!;
    await act(async () => {
      mainComposer.focus();
      mainComposer.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(pmExecSpy).not.toHaveBeenCalled();

    // 2. Collapse/hide the right workbench (panelOpen = false while DocTabView remains mounted to preserve drafts)
    const hideBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close side panel"]')!;
    expect(hideBtn).toBeTruthy();
    await act(async () => {
      hideBtn.click();
    });
    expect(container.querySelector('aside')?.getAttribute('aria-hidden')).toBe('true');

    // Pressing Cmd+S in main composer OR on document.body while workbench is hidden MUST NOT trigger save
    await act(async () => {
      mainComposer.focus();
      mainComposer.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
      );
      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(pmExecSpy).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });

  it('syncs saved body, final path, version, and isNew=false to the remounted pane when a new-doc save completes after splitting', async () => {
    setupMockBridge('en');
    const savedDiskDocs = new Map<string, { text: string; version: string }>();
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub, args = []) => {
      if (sub === 'file') {
        const pathArg = String(args[args.length - 1] ?? '');
        const stored = savedDiskDocs.get(pathArg);
        if (stored) {
          return { root: 'docs', path: pathArg, text: stored.text, size: stored.text.length, version: stored.version };
        }
        return { root: 'docs', path: pathArg, text: '', size: 0, version: '' };
      }
      return {};
    });

    let resolveFirstSave!: (res: { code: number; stdout: string; stderr: string }) => void;
    let callNum = 0;
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation((args) => {
      callNum += 1;
      const textArg = (args as string[]).find((a) => a.startsWith('--text='))?.slice('--text='.length) ?? '';
      const pathArg = String((args as string[])[(args as string[]).length - 1] ?? '');
      if (callNum === 1) {
        return new Promise((resolve) => {
          resolveFirstSave = (res) => {
            savedDiskDocs.set(pathArg, { text: textArg, version: 'v-init-1' });
            resolve(res);
          };
        });
      }
      savedDiskDocs.set(pathArg, { text: textArg, version: 'v-init-2' });
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ version: 'v-init-2' }), stderr: '' });
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open brand-new doc (isNew=true, mode='edit'), rename path & enter body
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-new-doc"]')!.click();
      await Promise.resolve();
    });
    const pathInput = container.querySelector<HTMLInputElement>('[data-doc-tab-root="true"] input[type="text"]')!;
    const ta1 = container.querySelector<HTMLTextAreaElement>('[data-doc-tab-root="true"] textarea')!;
    await act(async () => {
      const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      inputSetter.call(pathInput, 'fresh-note.md');
      pathInput.dispatchEvent(new Event('input', { bubbles: true }));
      const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      taSetter.call(ta1, '# Fresh Note\n\nSaved during split.');
      ta1.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Click Save -> in-flight save #1 with --if-version=new
    const saveBtn1 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Save'),
    )!;
    await act(async () => {
      saveBtn1.click();
    });
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    expect(pmExecSpy.mock.calls[0][0]).toContain('--if-version=new');
    expect(pmExecSpy.mock.calls[0][0]).toContain('fresh-note.md');

    // Split right while save #1 is STILL in-flight (do NOT type anything further)
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="split-quick-right-btn"]')!.click();
      await Promise.resolve();
    });

    // Resolve save #1 (v-init-1)
    await act(async () => {
      resolveFirstSave({ code: 0, stdout: JSON.stringify({ version: 'v-init-1' }), stderr: '' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Remounted pane-1 MUST exit to read mode showing saved body & final path (NOT blank!)
    const pane1 = container.querySelector<HTMLElement>('[data-testid="workbench-pane-pane-1"]')!;
    expect(pane1.textContent).toContain('docs/fresh-note.md');
    expect(pane1.textContent).toContain('Saved during split.');

    // Re-enter edit mode in pane-1 -> textarea MUST have saved content and next save MUST send --if-version=v-init-1 (NOT new!)
    const editAgainBtn = Array.from(pane1.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    expect(editAgainBtn).toBeTruthy();
    await act(async () => {
      editAgainBtn.click();
    });
    const ta2 = pane1.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(ta2.value).toBe('# Fresh Note\n\nSaved during split.');
    await act(async () => {
      const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      taSetter.call(ta2, '# Fresh Note\n\nSecond edit after split.');
      ta2.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn2 = Array.from(pane1.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Save'),
    )!;
    await act(async () => {
      saveBtn2.click();
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledTimes(2);
    const secondArgs = pmExecSpy.mock.calls[1][0] as string[];
    expect(secondArgs).toContain('--if-version=v-init-1');
    expect(secondArgs).not.toContain('--if-version=new');
    expect(secondArgs).toContain('fresh-note.md');

    await act(async () => root.unmount());
  });

  it('broadcasts version conflict and save errors to the remounted pane when an in-flight save fails after splitting', async () => {
    setupMockBridge('en');
    let resolveConflictSave!: (res: { code: number; stdout: string; stderr: string }) => void;
    let callNum = 0;
    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockImplementation(() => {
      callNum += 1;
      if (callNum === 1) {
        return new Promise((resolve) => {
          resolveConflictSave = resolve;
        });
      }
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ version: 'v44' }), stderr: '' });
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open spec.md (v42), edit, start save #1 (in-flight)
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-doc"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const editBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === 'Edit',
    )!;
    await act(async () => {
      editBtn.click();
    });
    const ta1 = container.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(ta1, '# Spec\n\nEdit hitting version conflict.');
      ta1.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn1 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Save'),
    )!;
    await act(async () => {
      saveBtn1.click();
    });

    // Split right while save #1 is STILL in-flight
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="split-quick-right-btn"]')!.click();
      await Promise.resolve();
    });

    // Gateway returns version conflict (exit code 4)
    await act(async () => {
      resolveConflictSave({ code: 4, stdout: JSON.stringify({ error: 'conflict' }), stderr: '' });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Remounted pane-1 MUST immediately display conflict error + Reload & Force overwrite controls
    const pane1 = container.querySelector<HTMLElement>('[data-testid="workbench-pane-pane-1"]')!;
    expect(pane1.textContent).toContain('File changed on disk since you started editing.');
    const reloadBtn = Array.from(pane1.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Reload'),
    );
    const overwriteBtn = Array.from(pane1.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('Overwrite') || b.textContent?.includes('Force'),
    );
    expect(reloadBtn).toBeTruthy();
    expect(overwriteBtn).toBeTruthy();

    // Clicking Force overwrite saves without --if-version
    await act(async () => {
      overwriteBtn!.click();
      await Promise.resolve();
    });
    expect(pmExecSpy).toHaveBeenCalledTimes(2);
    const forceArgs = pmExecSpy.mock.calls[1][0] as string[];
    expect(forceArgs.some((a) => a.startsWith('--if-version='))).toBe(false);
    expect(forceArgs).toContain('--text=# Spec\n\nEdit hitting version conflict.');

    await act(async () => root.unmount());
  });

  it('supports pointer left/right auto-split, cross-pane center move, tab bar reorder, 6px click guard, and ESC/pointercancel abort', async () => {
    setupMockBridge('zh');
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <AppProvider>
          <ContextMenuProvider>
            <WorkbenchTestHarness />
            <SplitWorkbench viewWidth={1600} />
          </ContextMenuProvider>
        </AppProvider>,
      );
      await Promise.resolve();
    });

    // Open Browser & Files tabs in single pane
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-browser"]')!.click();
    });
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="btn-open-files"]')!.click();
      await Promise.resolve();
    });

    const browserTab = container.querySelector<HTMLElement>('[data-testid="workbench-tab-browser:main"]')!;
    const filesTab = container.querySelector<HTMLElement>('[data-testid="workbench-tab-files:workspace"]')!;

    // 1. Sub-threshold movement (< 6px) MUST NOT activate drag and clicking tab switches cleanly
    await act(async () => {
      browserTab.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 200, clientY: 24, pointerId: 10 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 203, clientY: 26, pointerId: 10 }));
    });
    expect(container.querySelector('[data-testid="workbench-drag-ghost"]')).toBeNull();
    await act(async () => {
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 203, clientY: 26, pointerId: 10 }));
      browserTab.click();
    });
    expect(container.querySelector('[data-testid="browser-tab-view"]')).toBeTruthy();

    // 2. Tab bar drag-to-reorder: drag Browser past Files midpoint -> shows insertion line & swaps order
    const panelRoot = container.querySelector<HTMLElement>('[data-testid="split-skyline-header"]')!.parentElement!;
    const tabStrip = container.querySelector<HTMLElement>('[data-workbench-tab-strip]')!;
    vi.spyOn(panelRoot, 'getBoundingClientRect').mockReturnValue(makeRect(100, 0, 800, 648));
    vi.spyOn(tabStrip, 'getBoundingClientRect').mockReturnValue(makeRect(180, 8, 300, 32));
    vi.spyOn(browserTab, 'getBoundingClientRect').mockReturnValue(makeRect(180, 11, 90, 26));
    vi.spyOn(filesTab, 'getBoundingClientRect').mockReturnValue(makeRect(274, 11, 90, 26));

    await act(async () => {
      browserTab.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 210, clientY: 24, pointerId: 11 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 350, clientY: 24, pointerId: 11 }));
    });
    const reorderIndicator = container.querySelector('[data-testid="workbench-tab-reorder-indicator"]');
    expect(reorderIndicator).toBeTruthy();
    expect(reorderIndicator?.getAttribute('data-insert-index')).toBe('2');
    expect(container.querySelector('[data-testid="workbench-drop-overlay"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 350, clientY: 24, pointerId: 11 }));
    });
    const orderedKeys = Array.from(
      container.querySelectorAll<HTMLElement>('[data-workbench-tab-strip] [data-workbench-tab-key]'),
    ).map((el) => el.dataset.workbenchTabKey);
    expect(orderedKeys).toEqual(['files:workspace', 'browser:main']);

    // 3. Pressing ESC during drag cancels cleanly without splitting
    const bodyEl = container.querySelector<HTMLElement>('[data-testid="split-workbench-body"]')!;
    const pane1El = container.querySelector<HTMLElement>('[data-workbench-pane-id="pane-1"]')!;
    vi.spyOn(bodyEl, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));
    vi.spyOn(pane1El, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));

    const filesTabAfterReorder = container.querySelector<HTMLElement>('[data-testid="workbench-tab-files:workspace"]')!;
    await act(async () => {
      filesTabAfterReorder.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 210, clientY: 24, pointerId: 12 }));
      // Drag into generous left 44% zone (localX = 300 / 800 = 0.375)
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 400, clientY: 320, pointerId: 12 }));
    });
    expect(container.querySelector('[data-testid="workbench-drop-overlay"]')?.getAttribute('data-drop-zone')).toBe('left');
    expect(container.querySelector('[data-testid="workbench-drop-overlay-pill"]')?.textContent).toBe('向左分屏');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="workbench-drag-ghost"]')).toBeNull();
    expect(container.querySelector('[data-testid="workbench-drop-overlay"]')).toBeNull();
    expect(container.querySelector('[data-testid^="workbench-split-"]')).toBeNull();

    // 4. Drag Files to left 38% zone & drop -> auto-splits left with Files on left, Browser on right
    await act(async () => {
      filesTabAfterReorder.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 210, clientY: 24, pointerId: 13 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 400, clientY: 320, pointerId: 13 }));
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 400, clientY: 320, pointerId: 13 }));
      await Promise.resolve();
    });
    const panesAfterLeftSplit = Array.from(container.querySelectorAll<HTMLElement>('[data-workbench-pane-id]'));
    expect(panesAfterLeftSplit).toHaveLength(2);
    expect(panesAfterLeftSplit[0].querySelector('[data-testid="files-tab-view"]')).toBeTruthy();
    expect(panesAfterLeftSplit[1].querySelector('[data-testid="browser-tab-view"]')).toBeTruthy();

    // 5. Drag Files from left pane to CENTER of right pane -> highlights whole right pane ('移入此面板') & auto-collapses empty left pane on drop
    const bodyAfterSplit = container.querySelector<HTMLElement>('[data-testid="split-workbench-body"]')!;
    vi.spyOn(bodyAfterSplit, 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 800, 600));
    vi.spyOn(panesAfterLeftSplit[0], 'getBoundingClientRect').mockReturnValue(makeRect(100, 48, 400, 600));
    vi.spyOn(panesAfterLeftSplit[1], 'getBoundingClientRect').mockReturnValue(makeRect(500, 48, 400, 600));

    const filesInLeftPane = panesAfterLeftSplit[0].querySelector<HTMLElement>('[data-testid="workbench-tab-files:workspace"]')!;
    await act(async () => {
      filesInLeftPane.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 160, clientY: 64, pointerId: 14 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 700, clientY: 348, pointerId: 14 }));
    });
    const centerOverlay = container.querySelector('[data-testid="workbench-drop-overlay"]');
    expect(centerOverlay?.getAttribute('data-drop-zone')).toBe('center');
    expect(centerOverlay?.getAttribute('data-drop-target')).toBe(panesAfterLeftSplit[1].dataset.workbenchPaneId);
    expect(container.querySelector('[data-testid="workbench-drop-overlay-pill"]')?.textContent).toBe('移入此面板');

    await act(async () => {
      window.dispatchEvent(createPointerEvent('pointerup', { clientX: 700, clientY: 348, pointerId: 14 }));
      await Promise.resolve();
    });
    // Left pane became empty and automatically collapsed back to single-pane mode
    expect(container.querySelector('[data-testid^="workbench-split-"]')).toBeNull();
    expect(container.querySelectorAll('[data-workbench-pane-id]')).toHaveLength(1);

    // 6. Clicking close button on tab does not start drag and closes tab directly
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-testid="workbench-tab-close-files:workspace"]')!;
    await act(async () => {
      closeBtn.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 280, clientY: 24, pointerId: 15 }));
      window.dispatchEvent(createPointerEvent('pointermove', { clientX: 400, clientY: 200, pointerId: 15 }));
      closeBtn.click();
    });
    expect(container.querySelector('[data-testid="workbench-drag-ghost"]')).toBeNull();
    expect(container.querySelector('[data-testid="workbench-tab-files:workspace"]')).toBeNull();

    await act(async () => root.unmount());
  });

  it('synchronously hides native child WKWebView via OverlayRegistry during tab drag & restores immediately on drop or ESC', async () => {
    vi.useRealTimers();
    setupMockBridge('zh');
    vi.spyOn(tauriBridge, 'isTauri').mockReturnValue(true);
    vi.spyOn(tauriBridge, 'isRemoteModeActive').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(false);
    vi.spyOn(tauriBridge, 'workbenchNativeCapabilities').mockResolvedValue({
      supported: true,
      platform: 'macos',
      engine: 'wkwebview',
      isolatedWorld: true,
    });
    const syncSpy = vi.spyOn(tauriBridge, 'workbenchNativeSync').mockImplementation(async (args) => ({
      sessionId: args.sessionId || 'wb_drag_native',
      url: args.url,
      previewUrl: args.previewUrl ?? null,
      lease: { holder: 'none', updatedAtMs: Date.now() },
    }));
    const hideSpy = vi.spyOn(tauriBridge, 'workbenchNativeHide').mockResolvedValue(undefined);
    vi.spyOn(tauriBridge, 'workbenchNativeHideAll').mockResolvedValue(undefined);

    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      const testId = this.getAttribute?.('data-testid');
      if (testId === 'browser-native-viewport') {
        return makeRect(500, 120, 600, 500);
      }
      if (testId === 'split-workbench-body' || this.hasAttribute?.('data-workbench-pane-id')) {
        return makeRect(480, 48, 640, 600);
      }
      return origRect.call(this);
    };

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      function NativeBrowserDragHarness() {
        const { dispatchSidePanel } = useApp();
        return (
          <div>
            <button
              type="button"
              data-testid="open-native-browser-and-files"
              onClick={() =>
                dispatchSidePanel((prev) => ({
                  ...prev,
                  panelOpen: true,
                  showingIndex: false,
                  activeTabKey: 'browser:nat-drag',
                  tabs: [
                    {
                      key: 'browser:nat-drag',
                      id: 'nat-drag',
                      kind: 'browser',
                      title: 'App',
                      pinned: true,
                      lastActiveAt: 100,
                      payload: {
                        sessionId: 'wb_drag_native',
                        url: 'http://localhost:5173/',
                        history: ['http://localhost:5173/'],
                        historyIdx: 0,
                      },
                    },
                    {
                      key: 'files:workspace',
                      id: 'workspace',
                      kind: 'files',
                      title: 'Files',
                      pinned: true,
                      lastActiveAt: 90,
                    },
                  ],
                  paneLayout: {
                    type: 'leaf',
                    id: 'pane-1',
                    tabKeys: ['browser:nat-drag', 'files:workspace'],
                    activeTabKey: 'browser:nat-drag',
                  },
                  focusedPaneId: 'pane-1',
                }))
              }
            >
              Open Native
            </button>
            <SplitWorkbench viewWidth={1600} />
          </div>
        );
      }

      await act(async () => {
        root.render(
          <AppProvider>
            <ContextMenuProvider>
              <NativeBrowserDragHarness />
            </ContextMenuProvider>
          </AppProvider>,
        );
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      await act(async () => {
        container!.querySelector<HTMLButtonElement>('[data-testid="open-native-browser-and-files"]')!.click();
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      const nativeViewport = container.querySelector<HTMLElement>('[data-testid="browser-native-viewport"]')!;
      expect(nativeViewport).toBeTruthy();
      expect(nativeViewport.dataset.nativeHidden).toBe('false');
      expect(syncSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'wb_drag_native', visible: true }),
      );

      // Start dragging Files tab past 6px threshold into right half -> native WKWebView MUST hide immediately!
      hideSpy.mockClear();
      const filesTab = container.querySelector<HTMLElement>('[data-testid="workbench-tab-files:workspace"]')!;
      await act(async () => {
        filesTab.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 620, clientY: 24, pointerId: 20 }));
        window.dispatchEvent(createPointerEvent('pointermove', { clientX: 980, clientY: 320, pointerId: 20 }));
      });
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(nativeViewport.dataset.nativeHidden).toBe('true');
      expect(hideSpy).toHaveBeenCalledWith('wb_drag_native', expect.any(Number));
      expect(container.querySelector('[data-testid="workbench-drop-overlay"]')?.getAttribute('data-drop-zone')).toBe('right');

      // Press ESC to cancel drag -> native WKWebView MUST immediately restore!
      syncSpy.mockClear();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(nativeViewport.dataset.nativeHidden).toBe('false');
      expect(syncSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'wb_drag_native', visible: true }),
      );

      // Drag Files tab to right half and DROP -> native hides during drag, splits, then restores cleanly!
      hideSpy.mockClear();
      syncSpy.mockClear();
      await act(async () => {
        filesTab.dispatchEvent(createPointerEvent('pointerdown', { button: 0, clientX: 620, clientY: 24, pointerId: 21 }));
        window.dispatchEvent(createPointerEvent('pointermove', { clientX: 980, clientY: 320, pointerId: 21 }));
      });
      expect(hideSpy).toHaveBeenCalledWith('wb_drag_native', expect.any(Number));
      await act(async () => {
        window.dispatchEvent(createPointerEvent('pointerup', { clientX: 980, clientY: 320, pointerId: 21 }));
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(container.querySelector('[data-testid^="workbench-split-"]')).toBeTruthy();
      const restoredViewport = container.querySelector<HTMLElement>('[data-testid="browser-native-viewport"]')!;
      expect(restoredViewport.dataset.nativeHidden).toBe('false');
      expect(syncSpy).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'wb_drag_native', visible: true }),
      );

      await act(async () => root.unmount());
    } finally {
      Element.prototype.getBoundingClientRect = origRect;
    }
  });
});
