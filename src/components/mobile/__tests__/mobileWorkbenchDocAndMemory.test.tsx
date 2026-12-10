// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord } from '../../../bridge/types';
import { normalizeDocLocation } from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { ImageLightboxModal } from '../../modals/ImageLightboxModal';
import {
  clearMobileWorkbenchCache,
  MobileWorkbenchSheet,
  type WorkbenchInitialTarget,
} from '../MobileWorkbenchSheet';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function flushMicrotasks(rounds = 6): Promise<void> {
  return act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

function toBase64Utf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function makePm(overrides: Partial<PmRecord> = {}): PmRecord {
  return {
    name: 'pm-dudu',
    slug: 'dudu',
    project: 'dudu',
    display_name: 'dudu',
    repo: '/Users/user/project/repos/dudu',
    status: 'idle',
    kind: 'claude',
    model: 'opus',
    ...overrides,
  };
}

describe('MobileWorkbenchSheet Memory docs (MEMORY.md / project / personal) & Library image preview', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    if (typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear();
    }
    clearMobileWorkbenchCache();
    vi.restoreAllMocks();

    vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
    vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    });
    vi.spyOn(tauriBridge, 'pmTokens').mockResolvedValue({
      ok: true,
      scope: '__all__',
      projects: {},
    });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [],
      machines: [],
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
  });

  it('normalizes legacy project/MEMORY.md and project/memory/* paths cleanly', () => {
    expect(normalizeDocLocation('project', 'MEMORY.md')).toEqual({
      root: 'memory',
      path: 'MEMORY.md',
    });
    expect(normalizeDocLocation('docs', 'MEMORY.md')).toEqual({
      root: 'memory',
      path: 'MEMORY.md',
    });
    expect(normalizeDocLocation('project', 'memory/foo.md')).toEqual({
      root: 'memory',
      path: 'foo.md',
    });
    expect(normalizeDocLocation('user', 'reply-in-chinese.md')).toEqual({
      root: 'personal',
      path: 'reply-in-chinese.md',
    });
    expect(normalizeDocLocation('docs', 'no-workspace-agent-mock.png')).toEqual({
      root: 'docs',
      path: 'no-workspace-agent-mock.png',
    });
  });

  it('opens MEMORY.md, project memories, and personal memories without hitting no such document: project/MEMORY.md', async () => {
    const pm = makePm();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      events: [],
    });

    const querySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (cmd, rawArgs) => {
      const args = rawArgs ?? [];
      if (cmd === 'memory') {
        return {
          project: 'dudu',
          files: [
            {
              layer: 'project',
              root: 'memory',
              path: 'no-workspace-quick-sessions.md',
              name: 'no-workspace-quick-sessions',
              type: 'project',
              topic: 'architecture',
              description: '无工作区直开 Agent 方案',
            },
            {
              layer: 'personal',
              root: 'personal',
              path: 'reply-in-chinese.md',
              name: 'reply-in-chinese',
              type: 'feedback',
              description: 'Always reply in Chinese',
            },
          ],
        };
      }
      if (cmd === 'file') {
        const rootIdx = args.indexOf('--root');
        const rootArg = rootIdx >= 0 ? args[rootIdx + 1] : '';
        const docPath = args[args.length - 1];
        if (rootArg === 'memory' && docPath === 'no-workspace-quick-sessions.md') {
          return {
            text: '---\nname: no-workspace-quick-sessions\ndescription: 无工作区直开 Agent 方案\n---\nQuickSession 正文内容',
          };
        }
        if (rootArg === 'personal' && docPath === 'reply-in-chinese.md') {
          return {
            text: '---\nname: reply-in-chinese\ndescription: Always reply in Chinese\n---\n个人偏好正文内容',
          };
        }
        throw new Error(`no such document: ${rootArg}/${docPath}`);
      }
      return {};
    });

    const readBase64Spy = vi
      .spyOn(tauriBridge, 'readLocalFileBase64')
      .mockImplementation(async (path) => {
        if (path === '/Users/user/.dudu/projects/dudu/memory/MEMORY.md') {
          return {
            mime: 'text/markdown',
            dataBase64: toBase64Utf8('### Product & architecture\n- [no-workspace-quick-sessions](no-workspace-quick-sessions.md)'),
            bytes: 96,
          };
        }
        throw new Error(`unexpected readLocalFileBase64 path: ${path}`);
      });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileWorkbenchSheet open onClose={() => {}} initialTab="memory" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Tap MEMORY.md card -> loads via memory/MEMORY.md disk path without `project/MEMORY.md` error
    const memoryCard = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('MEMORY.md'),
    ) as HTMLButtonElement;
    expect(memoryCard).toBeTruthy();

    await act(async () => {
      memoryCard.click();
    });
    await flushMicrotasks();

    const reader = container.querySelector('[data-testid="mobile-doc-reader"]') as HTMLElement;
    expect(reader).toBeTruthy();
    expect(reader.textContent).toContain('memory/MEMORY.md');
    expect(reader.textContent).not.toContain('project/MEMORY.md');
    expect(reader.textContent).not.toContain('no such document');
    expect(reader.textContent).toContain('Product & architecture');
    expect(readBase64Spy).toHaveBeenCalledWith(
      '/Users/user/.dudu/projects/dudu/memory/MEMORY.md',
      null,
      expect.any(Number),
    );

    // Go back to Memory index
    const backBtn = container.querySelector('[data-testid="workbench-back-btn"]') as HTMLButtonElement;
    await act(async () => {
      backBtn.click();
    });
    await flushMicrotasks();

    // 2. Tap project memory row -> calls `pmProjectQuery('file', ['--root', 'memory', '--', 'dudu', ...])`
    const projectMemBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('no-workspace-quick-sessions'),
    ) as HTMLButtonElement;
    expect(projectMemBtn).toBeTruthy();
    await act(async () => {
      projectMemBtn.click();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="mobile-doc-reader"]')?.textContent).toContain(
      'QuickSession 正文内容',
    );
    expect(querySpy).toHaveBeenCalledWith(
      'file',
      ['--root', 'memory', '--', 'dudu', 'no-workspace-quick-sessions.md'],
      null,
    );

    // Go back to Memory index
    const backBtn2 = container.querySelector('[data-testid="workbench-back-btn"]') as HTMLButtonElement;
    await act(async () => {
      backBtn2.click();
    });
    await flushMicrotasks();

    // 3. Tap personal memory row -> calls `pmProjectQuery('file', ['--root', 'personal', '--', 'dudu', ...])`
    const personalMemBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('reply-in-chinese'),
    ) as HTMLButtonElement;
    expect(personalMemBtn).toBeTruthy();
    await act(async () => {
      personalMemBtn.click();
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="mobile-doc-reader"]')?.textContent).toContain(
      '个人偏好正文内容',
    );
    expect(querySpy).toHaveBeenCalledWith(
      'file',
      ['--root', 'personal', '--', 'dudu', 'reply-in-chinese.md'],
      null,
    );
  });

  it('opens remote project MEMORY.md via remote ledger home and machine parameter', async () => {
    const remotePm = makePm({
      name: 'pm-dudu',
      slug: 'dudu',
      conversation: '/Users/alice/.dudu/projects/dudu/conversation.jsonl',
    });
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      mbp: {
        home: '/Users/alice/.dudu',
        lang: 'zh',
        pms: [remotePm],
        tasks: [],
        events: [],
      },
    });

    const readBase64Spy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'text/markdown',
      dataBase64: toBase64Utf8('# Remote Memory Index\n- remote-entry'),
      bytes: 40,
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({});

    const onClose = vi.fn();
    const target: WorkbenchInitialTarget = {
      kind: 'doc',
      root: 'project',
      path: 'MEMORY.md',
      title: 'MEMORY.md',
      nonce: 1,
    };

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileWorkbenchSheet open onClose={onClose} initialTarget={target} />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(readBase64Spy).toHaveBeenCalledWith(
      '/Users/alice/.dudu/projects/dudu/memory/MEMORY.md',
      'mbp',
      expect.any(Number),
    );
    const reader = container.querySelector('[data-testid="mobile-doc-reader"]') as HTMLElement;
    expect(reader.textContent).toContain('memory/MEMORY.md');
    expect(reader.textContent).toContain('Remote Memory Index');

    function pullDown(origin: Element) {
      const send = (type: string, y: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', {
          value: type === 'touchend' ? [] : [{ clientX: 160, clientY: y }],
        });
        return origin.dispatchEvent(event);
      };
      send('touchstart', 100);
      const lock = send('touchmove', 120);
      const drag = send('touchmove', 460);
      send('touchend', 460);
      return [lock, drag];
    }

    await act(async () => {
      expect(pullDown(reader.querySelector('h1')!)).toEqual([true, true]);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      pullDown(container.querySelector('[data-testid="workbench-drag-handle"]')!);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('previews Library image files via readLocalFileBase64 without calling text file query, and opens ImageLightboxModal on tap', async () => {
    const pm = makePm();
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [pm],
      tasks: [],
      events: [],
    });

    const querySpy = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (cmd) => {
      if (cmd === 'library') {
        return {
          files: [
            {
              root: 'docs',
              path: 'no-workspace-agent-mock.png',
              kind: 'png',
              size: 4096,
              show: 'image',
            },
          ],
        };
      }
      if (cmd === 'file') {
        throw new Error('ledger store error: not a text file');
      }
      return {};
    });

    // 1x1 PNG base64
    const tinyPngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const readBase64Spy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'image/png',
      dataBase64: tinyPngB64,
      bytes: 4096,
    });

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <MobileWorkbenchSheet open onClose={() => {}} initialTab="library" />
          <ImageLightboxModal />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const imgRow = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('no-workspace-agent-mock.png'),
    ) as HTMLButtonElement;
    expect(imgRow).toBeTruthy();

    await act(async () => {
      imgRow.click();
    });
    await flushMicrotasks();

    // Must NOT call `pmProjectQuery('file', ...)` for images
    expect(querySpy).not.toHaveBeenCalledWith('file', expect.anything(), expect.anything());
    expect(readBase64Spy).toHaveBeenCalledWith(
      '/Users/user/.dudu/projects/dudu/docs/no-workspace-agent-mock.png',
      null,
    );

    const preview = container.querySelector('[data-testid="mobile-doc-image-preview"]') as HTMLElement;
    expect(preview).toBeTruthy();
    const imgEl = preview.querySelector('img') as HTMLImageElement;
    expect(imgEl).toBeTruthy();
    expect(imgEl.src).toBe(`data:image/png;base64,${tinyPngB64}`);
    expect(container.textContent).not.toContain('not a text file');

    // Tap the preview image -> opens full-screen ImageLightboxModal
    const zoomBtn = container.querySelector(
      '[data-testid="mobile-doc-image-zoom-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      zoomBtn.click();
    });
    await flushMicrotasks();

    const lightbox = container.querySelector('[role="dialog"][aria-modal="true"]') as HTMLElement;
    expect(lightbox).toBeTruthy();
    expect(lightbox.querySelector('img')?.getAttribute('src')).toBe(
      `data:image/png;base64,${tinyPngB64}`,
    );
  });
});
