// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, AppErrorBoundary } from '../App';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeWindowsTauriInvokeMock(calls: Array<{ cmd: string; args?: Record<string, unknown> }>) {
  return async (cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (cmd === 'app_bootstrap') {
      return {
        platform: 'windows',
        homeDir: 'C:\\Users\\demo',
        ledgerHome: 'C:\\Users\\demo\\.dudu',
        hcAvailable: true,
        hcPath: 'C:\\tools\\hc.exe',
        hcVersion: '0.1.0',
        pythonPath: 'C:\\dudu\\resources\\python\\python.exe',
        pmlibAvailable: true,
        pmlibVersion: '0.1.0',
        gitAvailable: true,
      };
    }
    if (cmd === 'pm_state') {
      return {
        home: 'C:\\Users\\demo\\.dudu',
        lang: 'zh',
        server_now_ms: Date.now(),
        pms: [
          {
            name: 'pm-project-a',
            slug: 'project-a',
            project: 'project-a',
            sourceName: 'pm-project-a',
            repo: 'C:\\repos\\project-a',
            folders: [{ path: 'C:\\repos\\project-a', name: 'project-a' }],
            terminal: 't1',
            agent: 'claude',
            model: 'claude-sonnet-4',
            status: 'idle',
            context_tokens: 8000,
            compact_tokens: 200000,
          },
        ],
        tasks: [],
        quick_sessions: [],
        events: [],
        counts: { projects: 1, active: 1, waiting: 0, running: 0, review: 0, blocked: 0 },
      };
    }
    if (cmd === 'pm_remote_states') return {};
    if (cmd === 'hc_terminals') return { terminals: [], machines: [], hidden_finished: 0 };
    if (cmd === 'pm_project_query') return { events: [], docs: [], memories: [] };
    if (cmd === 'pm_setup_status') {
      return {
        agents: {},
        bundled: null,
        summary: { detected: [], installed: [], ready: [], outdated: [] },
      };
    }
    if (cmd === 'plugin:event|listen') return 1;
    return null;
  };
}

describe('Windows WebView2 startup resilience', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const origUa = navigator.userAgent;

  beforeEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).__DUDU_MOUNTED__;
    delete (window as unknown as Record<string, unknown>).__DUDU_REPORT_BOOT_ERROR__;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    delete (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__;
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof globalThis.ResizeObserver;
    }
    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
    Object.defineProperty(window, 'innerWidth', {
      value: 1380,
      writable: true,
      configurable: true,
    });
    Object.defineProperty(navigator, 'userAgent', {
      value:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0',
      configurable: true,
    });
    container = document.createElement('div');
    container.id = 'root';
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
      container = null;
    }
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    delete (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__;
    delete (window as unknown as Record<string, unknown>).__DUDU_MOUNTED__;
    delete (window as unknown as Record<string, unknown>).__DUDU_REPORT_BOOT_ERROR__;
    Object.defineProperty(navigator, 'userAgent', {
      value: origUa,
      configurable: true,
    });
    vi.useRealTimers();
  });

  it('mounts cleanly in simulated Windows WebView2 desktop runtime with zero uncaught errors', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const uncaught: unknown[] = [];
    const onErr = (ev: ErrorEvent) => uncaught.push(ev.error || ev.message);
    window.addEventListener('error', onErr);

    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: makeWindowsTauriInvokeMock(calls),
    };
    (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: () => {},
    };

    try {
      await act(async () => {
        root!.render(<App />);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(uncaught).toEqual([]);
      expect((window as unknown as Record<string, unknown>).__DUDU_MOUNTED__).toBe(true);
      expect(container!.childElementCount).toBeGreaterThan(0);
      expect(container!.querySelector('[data-testid="app-error-boundary"]')).toBeNull();
      expect(container!.textContent).toContain('project-a');
      expect(calls).toContainEqual({
        cmd: 'client_startup_log',
        args: { level: 'info', message: 'mounted' },
      });
    } finally {
      window.removeEventListener('error', onErr);
    }
  });

  it('renders legible fallback colors in AppErrorBoundary and logs crashes to startup log', async () => {
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: makeWindowsTauriInvokeMock(calls),
    };
    (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: () => {},
    };
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});

    function Boom(): React.ReactNode {
      throw new Error('simulated first-paint crash');
    }

    try {
      await act(async () => {
        root!.render(
          <AppErrorBoundary>
            <Boom />
          </AppErrorBoundary>,
        );
      });

      const boundary = container!.querySelector<HTMLElement>('[data-testid="app-error-boundary"]');
      expect(boundary).not.toBeNull();
      expect(boundary!.textContent).toContain('Something went wrong in the view');
      expect(boundary!.textContent).toContain('simulated first-paint crash');
      expect(boundary!.textContent).toContain('Full Reload');
      expect(boundary!.style.background).toContain('#0a0a0c');
      expect(boundary!.style.color).toContain('#f3f3f6');
      expect(
        calls.some(
          (c) =>
            c.cmd === 'client_startup_log' &&
            c.args?.level === 'error' &&
            String(c.args?.message || '').includes('simulated first-paint crash'),
        ),
      ).toBe(true);
    } finally {
      consoleErr.mockRestore();
    }
  });

  it('captures asset load errors in capture phase and displays recovery UI if #root remains empty', async () => {
    vi.useFakeTimers();
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: makeWindowsTauriInvokeMock(calls),
    };
    (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener: () => {},
    };

    const html = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    const inlineMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(inlineMatch).not.toBeNull();

    // Run the real index.html pre-mount script in this jsdom window.
    new Function(inlineMatch![1])();

    const failedScript = document.createElement('script');
    failedScript.src = 'http://tauri.localhost/assets/index-missing.js';
    document.head.appendChild(failedScript);
    try {
      failedScript.dispatchEvent(new Event('error', { bubbles: false }));
      await vi.advanceTimersByTimeAsync(6100);

      const fallback = container!.querySelector<HTMLElement>('[data-testid="boot-fallback"]');
      expect(fallback).not.toBeNull();
      expect(fallback!.textContent).toContain('dudu failed to initialize UI');
      expect(fallback!.textContent).toContain('Resource load error (SCRIPT)');
      expect(fallback!.textContent).toContain('index-missing.js');
      expect(
        calls.some(
          (c) =>
            c.cmd === 'client_startup_log' &&
            c.args?.level === 'error' &&
            String(c.args?.message || '').includes('index-missing.js'),
        ),
      ).toBe(true);
    } finally {
      failedScript.remove();
    }
  });

  it('enforces Windows WebView2 proxy bypass and post-commit mount flag invariants', () => {
    const winConf = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'src-tauri', 'tauri.windows.conf.json'), 'utf8'),
    );
    const mainWin = winConf.app.windows[0];
    expect(mainWin.decorations).toBe(true);
    expect(mainWin.titleBarStyle).toBe('Visible');
    expect(mainWin.hiddenTitle).toBe(false);
    expect(mainWin.additionalBrowserArgs).toContain('--no-proxy-server');
    expect(
      mainWin.additionalBrowserArgs.includes('--proxy-bypass-list') &&
        !mainWin.additionalBrowserArgs.includes('--proxy-server'),
    ).toBe(false);

    const mainTsx = fs.readFileSync(path.join(REPO_ROOT, 'src', 'main.tsx'), 'utf8');
    expect(mainTsx).not.toContain('__DUDU_MOUNTED__ = true');
  });
});
