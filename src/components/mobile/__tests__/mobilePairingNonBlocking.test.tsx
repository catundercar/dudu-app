import http from 'node:http';
import type { AddressInfo } from 'node:net';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetRemoteBridgeForTests } from '../../../bridge/remote';
import { AppProvider } from '../../../state/AppContext';
import { MobileShell, resetMobileHostAdapterStore } from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface RecordedRequest {
  method: string;
  path: string;
  hasAbortSignal: boolean;
}

interface MockGatewayControl {
  port: number;
  baseUrl: string;
  releaseHeld: (pathPrefix?: string) => number;
  close: () => Promise<void>;
}

/** Local HTTP client over node:http so jsdom AbortSignal works reliably across realms. */
function localHttpFetch(urlStr: string, init?: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: init?.method || 'GET',
        headers: (init?.headers as Record<string, string>) || {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 200;
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') headers.set(k, v);
          }
          resolve(
            new Response(status === 204 || status === 304 ? null : bodyText, {
              status,
              headers,
            }),
          );
        });
      },
    );
    req.on('error', reject);
    if (init?.signal) {
      const onAbort = () => {
        req.destroy(new DOMException('The operation was aborted.', 'AbortError'));
      };
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }
    if (typeof init?.body === 'string') {
      req.write(init.body);
    }
    req.end();
  });
}

async function startMockGateway(opts: {
  holdPaths?: string[];
  fail500Paths?: string[];
}): Promise<MockGatewayControl> {
  const held: Array<{ path: string; finish: () => void }> = [];

  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    const pathname = reqUrl.split('?')[0] || '/';

    const writeJson = (status: number, body: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST' && pathname === '/api/v1/pair') {
      req.resume();
      req.on('end', () => {
        writeJson(200, {
          token: 'test-token-isolated-1234',
          hostId: 'host_dev_studio',
          hostName: 'Dev Studio',
          pairedAt: new Date().toISOString(),
        });
      });
      return;
    }

    const respondNow = () => {
      if (opts.fail500Paths?.some((p) => pathname === p)) {
        writeJson(500, { error: 'simulated gateway error' });
        return;
      }
      if (pathname === '/api/v1/bootstrap') {
        writeJson(200, {
          platform: 'darwin',
          homeDir: '/Users/dev',
          ledgerHome: '/Users/dev/.dudu',
          hcAvailable: true,
          hcPath: '/usr/local/bin/hc',
          hcVersion: '1.0.0',
          pythonPath: '/usr/bin/python3',
          pmlibAvailable: true,
          pmlibVersion: '1.0.0',
        });
      } else if (pathname === '/api/v1/state') {
        writeJson(200, {
          home: '/Users/dev/.dudu',
          lang: 'zh',
          server_now_ms: Date.now(),
          pms: [],
          tasks: [],
          events: [],
          counts: { projects: 0, active: 0, waiting: 0, running: 0, review: 0, blocked: 0 },
        });
      } else if (pathname === '/api/v1/hc/terminals') {
        writeJson(200, { terminals: [], machines: [], hidden_finished: 0 });
      } else if (pathname === '/api/v1/setup/status') {
        writeJson(200, {
          agents: {},
          bundled: null,
          summary: { detected: [], installed: [], ready: [], outdated: [] },
        });
      } else if (pathname === '/api/v1/remote-states') {
        writeJson(200, {});
      } else if (pathname === '/api/v1/tokens') {
        writeJson(200, {
          contract_version: 1,
          version: 1,
          lang: 'zh',
          scope: 'all',
          generated_at: '2026-12-14 00:00:00',
          scan_ms: 12,
          projects: { __all__: { ranges: {} } },
        });
      } else {
        writeJson(404, { error: 'not found' });
      }
    };

    if (opts.holdPaths?.some((p) => pathname === p)) {
      held.push({ path: reqUrl, finish: respondNow });
      return;
    }

    respondNow();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    releaseHeld(pathPrefix?: string) {
      let released = 0;
      for (let i = held.length - 1; i >= 0; i -= 1) {
        const entry = held[i]!;
        if (!pathPrefix || entry.path.startsWith(pathPrefix)) {
          held.splice(i, 1);
          entry.finish();
          released += 1;
        }
      }
      return released;
    },
    close: async () => {
      for (const h of held.splice(0)) h.finish();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Mobile pairing non-blocking handoff & background refresh regressions', () => {
  let container: HTMLDivElement;
  let root: Root;
  let origFetch: typeof globalThis.fetch;
  let origWs: typeof globalThis.WebSocket;
  let origUa: string;

  beforeEach(() => {
    origFetch = globalThis.fetch;
    origWs = globalThis.WebSocket;
    origUa = navigator.userAgent;
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      configurable: true,
    });
    localStorage.clear();
    resetRemoteBridgeForTests();
    resetMobileHostAdapterStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWs;
    Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
    resetRemoteBridgeForTests();
    resetMobileHostAdapterStore();
  });

  it('navigates immediately to home and releases pairingBusy even when /api/v1/tokens and /api/v1/remote-states stall, without force=true', async () => {
    const gw = await startMockGateway({
      holdPaths: ['/api/v1/tokens', '/api/v1/remote-states'],
    });
    const fetchLog: RecordedRequest[] = [];

    class IdleWs {
      static CONNECTING = 0;
      static OPEN = 1;
      readyState = 0;
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = IdleWs as unknown as typeof WebSocket;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.startsWith(gw.baseUrl)) {
        const u = new URL(urlStr);
        fetchLog.push({
          method: (init?.method || 'GET').toUpperCase(),
          path: `${u.pathname}${u.search}`,
          hasAbortSignal: Boolean(init?.signal),
        });
        return localHttpFetch(urlStr, init);
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      await act(async () => {
        root.render(
          <AppProvider>
            <MobileShell />
          </AppProvider>,
        );
      });

      await waitFor(
        () =>
          container.querySelector('[data-testid="mobile-shell"]')?.getAttribute('data-screen') ===
          'pair',
      );

      // Simulate native QR scan delivering `dudu://pair?...`
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:deep-link', {
            detail: `dudu://pair?url=${encodeURIComponent(gw.baseUrl)}&code=12345678&name=${encodeURIComponent('Dev Studio')}`,
          }),
        );
      });

      const shell = container.querySelector('[data-testid="mobile-shell"]')!;

      // Must switch to home immediately while /api/v1/tokens & /api/v1/remote-states remain held!
      await waitFor(() => shell.getAttribute('data-screen') === 'home');

      // Background refresh requests still fired, with default AbortSignal timeouts and WITHOUT force=true
      await waitFor(
        () =>
          fetchLog.some((r) => r.path.startsWith('/api/v1/tokens')) &&
          fetchLog.some((r) => r.path === '/api/v1/remote-states'),
      );

      const tokenReqs = fetchLog.filter((r) => r.path.startsWith('/api/v1/tokens'));
      expect(tokenReqs.length).toBeGreaterThan(0);
      for (const req of tokenReqs) {
        expect(req.path).not.toContain('force=true');
        expect(req.hasAbortSignal).toBe(true);
      }

      const refreshPaths = [
        '/api/v1/bootstrap',
        '/api/v1/state',
        '/api/v1/hc/terminals?all=false',
        '/api/v1/setup/status',
        '/api/v1/remote-states',
      ];
      for (const expectedPath of refreshPaths) {
        const hit = fetchLog.find((r) => r.method === 'GET' && r.path === expectedPath);
        expect(hit, `Expected background GET ${expectedPath}`).toBeDefined();
        expect(hit?.hasAbortSignal, `Expected AbortSignal timeout on GET ${expectedPath}`).toBe(true);
      }

      // Re-opening Host Management while background sync is still hung shows saved host and idle submit button (not stuck spinning)
      const hostPill = container.querySelector(
        '[data-testid="active-host-pill"]',
      ) as HTMLButtonElement | null;
      expect(hostPill).not.toBeNull();
      await act(async () => {
        hostPill!.click();
      });
      await waitFor(() => shell.getAttribute('data-screen') === 'pair');

      const submitBtn = container.querySelector(
        '[data-testid="pair-submit-btn"]',
      ) as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(false);
      expect(submitBtn.querySelector('.spinner')).toBeNull();
      expect(container.querySelector('[data-testid="saved-hosts-section"]')?.textContent).toContain(
        'Dev Studio',
      );

      // Releasing late background responses completes cleanly without error
      await act(async () => {
        gw.releaseHeld();
        await new Promise((r) => setTimeout(r, 30));
      });
    } finally {
      await gw.close();
    }
  });

  it('completes pairing immediately during WebSocket auth_ok race even when remote-states stalls and other endpoints return HTTP 500', async () => {
    const gw = await startMockGateway({
      holdPaths: ['/api/v1/remote-states', '/api/v1/tokens'],
      fail500Paths: ['/api/v1/bootstrap', '/api/v1/state', '/api/v1/hc/terminals', '/api/v1/setup/status'],
    });

    class InstantOpenWs {
      static CONNECTING = 0;
      static OPEN = 1;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      constructor() {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(raw: string) {
        if (raw.includes('"auth"')) {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({ type: 'auth_ok', seq: 1 }),
            } as MessageEvent);
          });
        }
      }
      close() {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = InstantOpenWs as unknown as typeof WebSocket;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.startsWith(gw.baseUrl)) {
        return localHttpFetch(urlStr, init);
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      await act(async () => {
        root.render(
          <AppProvider>
            <MobileShell />
          </AppProvider>,
        );
      });

      await waitFor(
        () =>
          container.querySelector('[data-testid="mobile-shell"]')?.getAttribute('data-screen') ===
          'pair',
      );

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('dudu:deep-link', {
            detail: `dudu://pair?url=${encodeURIComponent(gw.baseUrl)}&code=12345678&name=${encodeURIComponent('Dev Studio')}`,
          }),
        );
      });

      const shell = container.querySelector('[data-testid="mobile-shell"]')!;
      await waitFor(() => shell.getAttribute('data-screen') === 'home');

      await act(async () => {
        gw.releaseHeld();
        await new Promise((r) => setTimeout(r, 30));
      });
    } finally {
      await gw.close();
    }
  });
});
