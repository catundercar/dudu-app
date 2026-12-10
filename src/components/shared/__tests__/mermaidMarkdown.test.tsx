// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MermaidConfig } from 'mermaid';
import tauriBridge from '../../../bridge/tauri';
import type { PmStatePayload } from '../../../bridge/types';
import { AppProvider, useApp } from '../../../state/AppContext';
import { ChatMarkdown } from '../../conversation/ChatMarkdown';
import { ImageLightboxModal } from '../../modals/ImageLightboxModal';
import { MarkdownContent as SplitMarkdown } from '../../split/MarkdownContent';
import {
  buildMermaidConfig,
  buildMermaidLightboxSrc,
  getMermaidCanvasBackground,
  isMermaidCodeBlockClosed,
  isMermaidLanguage,
  resetMermaidRendererForTest,
} from '../mermaidSupport';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mermaidMocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({
  default: {
    initialize: mermaidMocks.initialize,
    parse: mermaidMocks.parse,
    render: mermaidMocks.render,
  },
}));

const STABLE_EMPTY_REMOTE: Record<string, PmStatePayload> = {};

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function ThemeController({
  children,
  onReady,
}: {
  children: React.ReactNode;
  onReady?: (api: { setTheme: ReturnType<typeof useApp>['setTheme'] }) => void;
}) {
  const { setTheme } = useApp();
  React.useEffect(() => {
    onReady?.({ setTheme });
  }, [setTheme, onReady]);
  return (
    <>
      {children}
      <ImageLightboxModal />
    </>
  );
}

describe('Mermaid Markdown preview support', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    try {
      window.localStorage?.removeItem?.('dudu.theme');
    } catch {
      /* Node 26 experimental localStorage without file */
    }
    document.documentElement.removeAttribute('data-theme');
    resetMermaidRendererForTest();
    vi.restoreAllMocks();
    mermaidMocks.initialize.mockReset();
    mermaidMocks.parse.mockReset();
    mermaidMocks.render.mockReset();

    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(STABLE_EMPTY_REMOTE);
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });

    let lastConfig: MermaidConfig | null = null;
    mermaidMocks.initialize.mockImplementation((cfg: MermaidConfig) => {
      lastConfig = cfg;
    });
    mermaidMocks.parse.mockResolvedValue({ diagramType: 'flowchart-v2' });
    mermaidMocks.render.mockImplementation(async (id: string, text: string) => {
      const dark = Boolean(lastConfig?.themeVariables?.darkMode);
      const fill = String(lastConfig?.themeVariables?.primaryColor ?? '#222228');
      const fg = String(lastConfig?.themeVariables?.primaryTextColor ?? '#f3f3f6');
      return {
        svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 180" data-dark="${dark}" data-fill="${fill}" data-fg="${fg}"><rect width="420" height="180" fill="none"/><text x="16" y="40">${text.split('\n')[0]}</text></svg>`,
      };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    try {
      window.localStorage?.removeItem?.('dudu.theme');
    } catch {
      /* ignore */
    }
    document.documentElement.removeAttribute('data-theme');
  });

  it('recognizes mermaid language tags and detects open vs closed fenced blocks', () => {
    expect(isMermaidLanguage('mermaid')).toBe(true);
    expect(isMermaidLanguage('MERMAID')).toBe(true);
    expect(isMermaidLanguage('  mermaid title="Architecture"')).toBe(true);
    expect(isMermaidLanguage('ts')).toBe(false);
    expect(isMermaidLanguage('mermaidjs')).toBe(false);
    expect(isMermaidLanguage('')).toBe(false);
    expect(isMermaidLanguage(undefined)).toBe(false);

    expect(isMermaidCodeBlockClosed('```mermaid\nflowchart TD\n  A --> B\n```')).toBe(true);
    expect(isMermaidCodeBlockClosed('```mermaid\nflowchart TD\n  A --> B\n```\n')).toBe(true);
    expect(isMermaidCodeBlockClosed('~~~mermaid\nsequenceDiagram\n  A->>B: hi\n~~~')).toBe(true);
    expect(isMermaidCodeBlockClosed('```mermaid\nflowchart TD\n  A --> B')).toBe(false);
    expect(isMermaidCodeBlockClosed('~~~mermaid\nsequenceDiagram\n  A->>B: hi')).toBe(false);
    expect(isMermaidCodeBlockClosed('```mermaid\n')).toBe(false);
  });

  it('builds strict, high-contrast Mermaid theme configs for paper and graphite and theme-backed lightbox SVG URLs', () => {
    const paperCfg = buildMermaidConfig('paper');
    const graphiteCfg = buildMermaidConfig('graphite');

    expect(paperCfg.securityLevel).toBe('strict');
    expect(paperCfg.suppressErrorRendering).toBe(true);
    expect(paperCfg.startOnLoad).toBe(false);
    expect(paperCfg.theme).toBe('base');
    expect(paperCfg.themeVariables.darkMode).toBe(false);
    expect(paperCfg.themeVariables.primaryTextColor).not.toBe(paperCfg.themeVariables.primaryColor);

    expect(graphiteCfg.securityLevel).toBe('strict');
    expect(graphiteCfg.suppressErrorRendering).toBe(true);
    expect(graphiteCfg.themeVariables.darkMode).toBe(true);
    expect(graphiteCfg.themeVariables.primaryColor).not.toBe(paperCfg.themeVariables.primaryColor);
    expect(graphiteCfg.themeVariables.primaryTextColor).not.toBe(paperCfg.themeVariables.primaryTextColor);

    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 140"><text x="10" y="20">Hi</text></svg>';
    const paperSrc = buildMermaidLightboxSrc(rawSvg, 'paper');
    const graphiteSrc = buildMermaidLightboxSrc(rawSvg, 'graphite');

    expect(paperSrc.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    const decodedPaper = decodeURIComponent(paperSrc.slice('data:image/svg+xml;charset=utf-8,'.length));
    const decodedGraphite = decodeURIComponent(graphiteSrc.slice('data:image/svg+xml;charset=utf-8,'.length));
    expect(decodedPaper).toContain(`fill="${getMermaidCanvasBackground('paper')}"`);
    expect(decodedGraphite).toContain(`fill="${getMermaidCanvasBackground('graphite')}"`);
    expect(decodedPaper).toMatch(/width="\d+"/);
    expect(decodedPaper).toMatch(/height="\d+"/);
  });

  it('renders Mermaid diagrams in split MarkdownContent and ChatMarkdown without affecting ordinary code blocks', async () => {
    const markdown = [
      'Before diagram.',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '```mermaid',
      'flowchart TD',
      '  A[User] --> B[dudu-app]',
      '```',
    ].join('\n');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <div data-testid="split-host">
            <SplitMarkdown markdown={markdown} lang="zh" />
          </div>
          <div data-testid="chat-host">
            <ChatMarkdown markdown={markdown} lang="zh" />
          </div>
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // Ordinary TypeScript code blocks stay as normal code blocks
    const splitHost = container.querySelector('[data-testid="split-host"]')!;
    const chatHost = container.querySelector('[data-testid="chat-host"]')!;
    expect(splitHost.textContent).toContain('const answer = 42;');
    expect(chatHost.textContent).toContain('const answer = 42;');

    // Mermaid blocks render SVG diagrams in both SplitMarkdown and ChatMarkdown
    const splitMermaid = splitHost.querySelector('[data-testid="mermaid-block"]') as HTMLElement;
    const chatMermaid = chatHost.querySelector('[data-testid="mermaid-block"]') as HTMLElement;
    expect(splitMermaid?.dataset.mermaidState).toBe('diagram');
    expect(chatMermaid?.dataset.mermaidState).toBe('diagram');
    expect(splitMermaid.querySelector('[data-testid="mermaid-diagram"] svg')).toBeTruthy();
    expect(chatMermaid.querySelector('[data-testid="mermaid-diagram"] svg')).toBeTruthy();

    // Strict security config was applied
    expect(mermaidMocks.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        securityLevel: 'strict',
        suppressErrorRendering: true,
        startOnLoad: false,
      }),
    );
  });

  it('supports Diagram/Source toggle, copying source, and zooming into ImageLightboxModal', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const source = 'sequenceDiagram\n  User->>PM: Check status\n  PM-->>User: All green';
    const markdown = ['```mermaid', source, '```'].join('\n');

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ThemeController>
            <SplitMarkdown markdown={markdown} lang="zh" />
          </ThemeController>
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const block = container.querySelector('[data-testid="mermaid-block"]') as HTMLElement;
    expect(block.dataset.mermaidState).toBe('diagram');
    expect(block.querySelector('[data-testid="mermaid-diagram"] svg')).toBeTruthy();
    expect(block.querySelector('[data-testid="mermaid-source"]')).toBeNull();

    // Toggle to Source view
    const sourceBtn = block.querySelector('[data-testid="mermaid-view-source"]') as HTMLButtonElement;
    await act(async () => {
      sourceBtn.click();
    });
    expect(block.dataset.mermaidState).toBe('source');
    expect(block.querySelector('[data-testid="mermaid-source"]')?.textContent).toContain('sequenceDiagram');
    expect(block.querySelector('[data-testid="mermaid-diagram"]')).toBeNull();

    // Copy source
    const copyBtn = block.querySelector('[data-testid="mermaid-copy-btn"]') as HTMLButtonElement;
    await act(async () => {
      copyBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith(source);

    // Toggle back to Diagram view
    const diagramBtn = block.querySelector('[data-testid="mermaid-view-diagram"]') as HTMLButtonElement;
    await act(async () => {
      diagramBtn.click();
    });
    expect(block.dataset.mermaidState).toBe('diagram');
    expect(block.querySelector('[data-testid="mermaid-diagram"] svg')).toBeTruthy();

    // Click zoom button to open ImageLightboxModal
    const zoomBtn = block.querySelector('[data-testid="mermaid-zoom-btn"]') as HTMLButtonElement;
    await act(async () => {
      zoomBtn.click();
    });

    const dialog = container.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).toBeTruthy();
    const img = dialog?.querySelector('img') as HTMLImageElement | null;
    expect(img?.getAttribute('src')).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
    // In-memory Mermaid diagram does not show Reveal in Finder
    expect(dialog?.querySelector('[aria-label="在访达中显示"]')).toBeNull();

    // Close lightbox and verify clicking the rendered diagram directly also opens lightbox
    const closeBtn = dialog?.querySelector('[aria-label="关闭"]') as HTMLButtonElement | null;
    await act(async () => {
      closeBtn?.click();
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    const diagramCanvas = block.querySelector('[data-testid="mermaid-diagram"]') as HTMLDivElement;
    await act(async () => {
      diagramCanvas.click();
    });
    expect(container.querySelector('[role="dialog"] img')).toBeTruthy();
  });

  it('does not load or invoke mermaid for documents containing only ordinary code blocks', async () => {
    const plainMd = '```bash\necho "hello"\n```\n\n```json\n{"ok": true}\n```';

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <SplitMarkdown markdown={plainMd} lang="en" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="mermaid-block"]')).toBeNull();
    expect(container.textContent).toContain('echo "hello"');
    expect(container.textContent).toContain('{"ok": true}');
    expect(mermaidMocks.initialize).not.toHaveBeenCalled();
    expect(mermaidMocks.parse).not.toHaveBeenCalled();
    expect(mermaidMocks.render).not.toHaveBeenCalled();
  });

  it('silently falls back to clean source block on streaming unclosed fence and invalid Mermaid syntax without rendering bomb SVGs', async () => {
    const unclosedMd = '```mermaid\nflowchart TD\n  A[Streaming] --> B';

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ChatMarkdown markdown={unclosedMd} lang="zh" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    let block = container.querySelector('[data-testid="mermaid-block"]') as HTMLElement;
    expect(block.dataset.mermaidState).toBe('streaming');
    expect(block.querySelector('[data-testid="mermaid-source"]')?.textContent).toContain('Streaming');
    expect(block.querySelector('[data-testid="mermaid-hint"]')?.textContent).toContain('正在接收图表');
    expect(mermaidMocks.parse).not.toHaveBeenCalled();
    expect(mermaidMocks.render).not.toHaveBeenCalled();

    // Invalid closed Mermaid syntax
    mermaidMocks.parse.mockResolvedValueOnce(false);
    const brokenMd = '```mermaid\nflowchart TD\n  A --> --> ??? broken\n```';

    await act(async () => {
      root!.render(
        <AppProvider>
          <ChatMarkdown markdown={brokenMd} lang="zh" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    block = container.querySelector('[data-testid="mermaid-block"]') as HTMLElement;
    expect(block.dataset.mermaidState).toBe('fallback');
    expect(block.querySelector('[data-testid="mermaid-source"]')?.textContent).toContain('broken');
    expect(block.querySelector('[data-testid="mermaid-hint"]')?.textContent).toContain('已展示源码');
    expect(block.querySelector('[data-testid="mermaid-diagram"]')).toBeNull();
    expect(container.querySelector('[aria-roledescription="error"]')).toBeNull();

    // Even if mermaid.render returns an error SVG instead of throwing, reject and fall back cleanly
    mermaidMocks.parse.mockResolvedValueOnce({ diagramType: 'flowchart-v2' });
    mermaidMocks.render.mockResolvedValueOnce({
      svg: '<svg aria-roledescription="error"><g class="error-icon"></g><text>Syntax error in text</text></svg>',
    });
    const sneakyBrokenMd = '```mermaid\ngraph TD\n  bad syntax 2\n```';

    await act(async () => {
      root!.render(
        <AppProvider>
          <ChatMarkdown markdown={sneakyBrokenMd} lang="en" />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    block = container.querySelector('[data-testid="mermaid-block"]') as HTMLElement;
    expect(block.dataset.mermaidState).toBe('fallback');
    expect(block.querySelector('[data-testid="mermaid-source"]')?.textContent).toContain('bad syntax 2');
    expect(container.querySelector('[aria-roledescription="error"]')).toBeNull();
  });

  it('automatically re-renders Mermaid diagrams when switching between graphite and paper themes', async () => {
    let setThemeFn: ReturnType<typeof useApp>['setTheme'] | null = null;
    const markdown = '```mermaid\nstateDiagram-v2\n  [*] --> Active\n  Active --> Done\n```';

    await act(async () => {
      root = createRoot(container);
      root.render(
        <AppProvider>
          <ThemeController
            onReady={({ setTheme }) => {
              setThemeFn = setTheme;
            }}
          >
            <SplitMarkdown markdown={markdown} lang="en" />
          </ThemeController>
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const block = container.querySelector('[data-testid="mermaid-block"]') as HTMLElement;
    expect(block.dataset.mermaidTheme).toBe('graphite');
    const darkSvg = block.querySelector('[data-testid="mermaid-diagram"] svg') as SVGElement;
    expect(darkSvg.getAttribute('data-dark')).toBe('true');

    // Switch to paper (light) theme
    await act(async () => {
      setThemeFn?.('paper');
    });
    await flushMicrotasks();

    expect(block.dataset.mermaidTheme).toBe('paper');
    const lightSvg = block.querySelector('[data-testid="mermaid-diagram"] svg') as SVGElement;
    expect(lightSvg.getAttribute('data-dark')).toBe('false');
    expect(lightSvg.getAttribute('data-fill')).not.toBe(darkSvg.getAttribute('data-fill'));
  });
});
