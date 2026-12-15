// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addOrUpdateRemoteHost,
  checkGatewayHealth,
  consumeWebPairParamsFromLocation,
  getActiveHostId,
  getConnectionStatus,
  getLastGatewaySeq,
  getWebGatewayOriginFallback,
  isIosOrMobilePlatform,
  listRemoteHosts,
  normalizeGatewayUrl,
  normalizeHcTerminalTarget,
  onConnectionStatusChange,
  pairWithGateway,
  parseDuduDeepLink,
  remoteAppBootstrap,
  remoteOnHcEvent,
  remotePmTokens,
  removeRemoteHost,
  resetRemoteBridgeForTests,
  setActiveHostId,
  updateRemoteHost,
  validateAndNormalizeGatewayUrl,
} from '../remote';
import tauriBridge from '../tauri';
import { GatewaySettingsModal, encodeQrMatrix, renderQrSvg } from '../../components/modals';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sentFrames: string[] = [];

  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = MockWebSocket.CLOSED;
    if (this.onclose) {
      this.onclose({ code, reason } as CloseEvent);
    }
  }

  simulateOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  simulateMessage(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.({ data } as MessageEvent);
  }

  simulateServerClose(code = 1006, reason = 'dropped'): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

// Minimal ISO/IEC 18004 decoder helper to mathematically verify our QR matrix output
function decodeQrBytePayloadForVerification(modules: boolean[][], version: number, mask: number): {
  formatMatch: boolean;
  decodedText: string;
  allSyndromesZero: boolean;
} {
  const size = modules.length;

  // 1. Check both copies of 15-bit format info match identically
  const copy1: boolean[] = [];
  for (let i = 0; i <= 5; i++) copy1.push(modules[i][8]);
  copy1.push(modules[7][8], modules[8][8], modules[8][7]);
  for (let i = 9; i <= 14; i++) copy1.push(modules[8][14 - i]);

  const copy2: boolean[] = [];
  for (let i = 0; i <= 7; i++) copy2.push(modules[8][size - 1 - i]);
  for (let i = 8; i <= 14; i++) copy2.push(modules[size - 15 + i][8]);

  const formatMatch = copy1.every((b, idx) => b === copy2[idx]);

  // 2. Rebuild function pattern mask to extract raw unmasked codewords
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const markFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r][c] = true;
      }
    }
  };
  markFinder(0, 0);
  markFinder(0, size - 7);
  markFinder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) {
    isFunc[6][i] = true;
    isFunc[i][6] = true;
  }
  const alignTable: Record<number, number[]> = {
    1: [],
    2: [6, 18],
    3: [6, 22],
    4: [6, 26],
    5: [6, 30],
    6: [6, 34],
    7: [6, 22, 38],
    8: [6, 24, 42],
    9: [6, 26, 46],
    10: [6, 28, 50],
  };
  for (const cr of alignTable[version] ?? []) {
    for (const cc of alignTable[version] ?? []) {
      if ((cr === 6 && cc === 6) || (cr === 6 && cc === size - 7) || (cr === size - 7 && cc === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) isFunc[cr + dr][cc + dc] = true;
      }
    }
  }
  isFunc[size - 8][8] = true;
  for (let i = 0; i <= 8; i++) {
    isFunc[i][8] = true;
    isFunc[8][i] = true;
  }
  for (let i = 0; i < 8; i++) isFunc[8][size - 1 - i] = true;
  for (let i = 0; i < 7; i++) isFunc[size - 1 - i][8] = true;
  if (version >= 7) {
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      isFunc[a][b] = true;
      isFunc[b][a] = true;
    }
  }

  const maskFn = (r: number, c: number): boolean => {
    switch (mask) {
      case 0:
        return (r + c) % 2 === 0;
      case 1:
        return r % 2 === 0;
      case 2:
        return c % 3 === 0;
      case 3:
        return (r + c) % 3 === 0;
      case 4:
        return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5:
        return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6:
        return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7:
        return (((r + c) % 2) + ((r + c) % 3)) % 2 === 0;
      default:
        return false;
    }
  };

  const bits: number[] = [];
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = rightCol - dx;
        if (!isFunc[r][c]) {
          const unmasked = maskFn(r, c) ? !modules[r][c] : modules[r][c];
          bits.push(unmasked ? 1 : 0);
        }
      }
    }
    upward = !upward;
  }

  const codewords = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < codewords.length; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j];
    codewords[i] = b;
  }

  // De-interleave Level M blocks for syndrome verification & payload extraction
  const mSpecs: Record<number, [number, number, number, number, number]> = {
    1: [10, 1, 16, 0, 0],
    2: [16, 1, 28, 0, 0],
    3: [26, 1, 44, 0, 0],
    4: [18, 2, 32, 0, 0],
    5: [24, 2, 43, 0, 0],
    6: [16, 4, 27, 0, 0],
    7: [18, 4, 31, 0, 0],
    8: [22, 2, 38, 2, 39],
    9: [22, 3, 36, 2, 37],
    10: [26, 4, 43, 1, 44],
  };
  const [ecLen, g1B, g1D, g2B, g2D] = mSpecs[version];
  const totalBlocks = g1B + g2B;
  const dataBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
  const ecBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
  const maxD = Math.max(g1D, g2D);

  let pos = 0;
  for (let col = 0; col < maxD; col++) {
    for (let b = 0; b < totalBlocks; b++) {
      const bLen = b < g1B ? g1D : g2D;
      if (col < bLen) dataBlocks[b].push(codewords[pos++]);
    }
  }
  for (let col = 0; col < ecLen; col++) {
    for (let b = 0; b < totalBlocks; b++) {
      ecBlocks[b].push(codewords[pos++]);
    }
  }

  // GF(256) syndrome check: evaluate block polynomial at alpha^0 .. alpha^(ecLen-1)
  const exp = new Uint8Array(512);
  const log = new Uint8Array(256);
  let v = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = v;
    exp[i + 255] = v;
    log[v] = i;
    v <<= 1;
    if (v & 0x100) v ^= 0x11d;
  }
  const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : exp[log[a] + log[b]]);

  let allSyndromesZero = true;
  for (let b = 0; b < totalBlocks; b++) {
    const full = [...dataBlocks[b], ...ecBlocks[b]];
    for (let s = 0; s < ecLen; s++) {
      let syn = 0;
      const root = exp[s];
      for (const coeff of full) {
        syn = mul(syn, root) ^ coeff;
      }
      if (syn !== 0) {
        allSyndromesZero = false;
      }
    }
  }

  const streamBits: number[] = [];
  for (const block of dataBlocks) {
    for (const byte of block) {
      for (let j = 7; j >= 0; j--) streamBits.push((byte >>> j) & 1);
    }
  }
  const readBits = (start: number, len: number) => {
    let out = 0;
    for (let i = 0; i < len; i++) out = (out << 1) | streamBits[start + i];
    return out;
  };
  const mode = readBits(0, 4);
  expect(mode).toBe(0b0100);
  const countBits = version <= 9 ? 8 : 16;
  const byteCount = readBits(4, countBits);
  const payload = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i++) {
    payload[i] = readBits(4 + countBits + i * 8, 8);
  }

  return {
    formatMatch,
    decodedText: new TextDecoder().decode(payload),
    allSyndromesZero,
  };
}

describe('Remote Gateway Bridge, Deep Links, Cursor WS & Pure SVG QR', () => {
  const originalWebSocket = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  const originalHref = window.location.href;
  const originalUserAgent = navigator.userAgent;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetRemoteBridgeForTests();
    MockWebSocket.instances = [];
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    window.history.replaceState({}, '', '/');
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)',
      configurable: true,
    });
    Object.defineProperty(navigator, 'maxTouchPoints', {
      value: 0,
      configurable: true,
    });
  });

  afterEach(() => {
    resetRemoteBridgeForTests();
    globalThis.WebSocket = originalWebSocket;
    globalThis.fetch = originalFetch;
    window.history.replaceState({}, '', originalHref);
    Object.defineProperty(navigator, 'userAgent', {
      value: originalUserAgent,
      configurable: true,
    });
    vi.useRealTimers();
  });

  it('normalizes Tailscale, LAN, HTTPS, and WebSocket gateway URLs cleanly', () => {
    expect(normalizeGatewayUrl('100.88.12.34:7341')).toBe('http://100.88.12.34:7341');
    expect(normalizeGatewayUrl('  https://dudu.example.com///  ')).toBe('https://dudu.example.com');
    expect(normalizeGatewayUrl('wss://dudu.example.com/api/v1/')).toBe('https://dudu.example.com');
    expect(normalizeGatewayUrl('ws://192.168.1.42:7341/')).toBe('http://192.168.1.42:7341');
    expect(normalizeGatewayUrl('')).toBe('');
  });

  it('parses dudu://pair and dudu://p/<project> deep links accurately', () => {
    const pairLink = parseDuduDeepLink(
      'dudu://pair?url=http%3A%2F%2F100.64.1.8%3A7341%2F&code=1234%205678&name=MacStudio',
    );
    expect(pairLink).toEqual({
      kind: 'pair',
      url: 'http://100.64.1.8:7341',
      code: '12345678',
      name: 'MacStudio',
    });

    const cfPairLink = parseDuduDeepLink(
      'dudu://pair?url=https%3A%2F%2Fdudu.example.com&code=87654321',
    );
    expect(cfPairLink).toEqual({
      kind: 'pair',
      url: 'https://dudu.example.com',
      code: '87654321',
    });

    const projectLink = parseDuduDeepLink('dudu://p/dudu-app?machine=studio&thread=task-42');
    expect(projectLink).toEqual({
      kind: 'project',
      project: 'dudu-app',
      machine: 'studio',
      threadId: 'task-42',
    });

    expect(parseDuduDeepLink('https://example.com/pair?code=123')).toBeNull();
    expect(parseDuduDeepLink('dudu://pair?url=100.64.0.1:7341')).toBeNull();
    expect(parseDuduDeepLink('dudu://p/')).toBeNull();
  });

  it('detects mobile platform via ?mobile=1 or iOS WKWebView UA and manages multi-host profiles', () => {
    expect(isIosOrMobilePlatform()).toBe(false);
    expect(getActiveHostId()).toBe('local');
    expect(getConnectionStatus()).toBe('local');

    // Simulate ?mobile=1 query flag
    window.history.replaceState({}, '', '/?mobile=1');
    expect(isIosOrMobilePlatform()).toBe(true);
    expect(getActiveHostId()).toBe('');
    expect(getConnectionStatus()).toBe('offline');

    addOrUpdateRemoteHost({
      id: 'mac-mini',
      name: 'Mac mini',
      baseUrl: '100.64.2.10:7341',
      token: 'tok-mini',
      pairedAt: '2026-11-28T01:00:00Z',
    });
    expect(listRemoteHosts()).toHaveLength(1);
    expect(listRemoteHosts()[0].baseUrl).toBe('http://100.64.2.10:7341');
    expect(getActiveHostId()).toBe('mac-mini');

    // Simulate iPadOS desktop-class UA without query param
    window.history.replaceState({}, '', '/');
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
    expect(isIosOrMobilePlatform()).toBe(true);

    removeRemoteHost('mac-mini');
    expect(listRemoteHosts()).toHaveLength(0);
    expect(getActiveHostId()).toBe('');
  });

  it('pairs with gateway, routes tauriBridge calls with Bearer auth, and transitions to unauthorized on 401', async () => {
    const statusEvents: string[] = [];
    const unsubStatus = onConnectionStatusChange((st) => statusEvents.push(st));

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);

      if (url === 'http://host-a:7341/api/v1/health') {
        return new Response(JSON.stringify({ ok: true, hostName: 'host-a' }), { status: 200 });
      }

      if (url === 'http://host-a:7341/api/v1/pair') {
        const body = JSON.parse(String(init?.body ?? '{}'));
        expect(body).toEqual({ code: '98765432', deviceName: 'device-a' });
        return new Response(
          JSON.stringify({
            hostId: 'host-a',
            hostName: 'host-a',
            token: 'secret-bearer-123',
            pairedAt: '2026-11-28T07:00:00Z',
          }),
          { status: 200 },
        );
      }

      if (url === 'http://host-a:7341/api/v1/state') {
        expect(headers.get('Authorization')).toBe('Bearer secret-bearer-123');
        return new Response(
          JSON.stringify({
            home: '/state',
            lang: 'zh',
            pms: [{ name: 'pm-project-a', repo: '/projects/project-a' }],
            tasks: [],
            events: [],
          }),
          { status: 200 },
        );
      }

      if (url === 'http://host-a:7341/api/v1/fs/dirs') {
        expect(headers.get('Authorization')).toBe('Bearer secret-bearer-123');
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({ path: '~', machine: 'remote-a' });
        return new Response(JSON.stringify({ current: '/home/remote-a', home: '/home/remote-a', parent: '/home', dirs: [] }));
      }

      if (url === 'http://host-a:7341/api/v1/attachments/upload') {
        expect(headers.get('Authorization')).toBe('Bearer secret-bearer-123');
        const body = JSON.parse(String(init?.body ?? '{}'));
        expect(body.name).toBe('note.txt');
        expect(body.dataBase64).toBe(btoa('hello gateway'));
        return new Response(
          JSON.stringify({
            path: '/state/tmp/uploads/note.txt',
            name: 'note.txt',
            bytes: 13,
            isImage: false,
          }),
          { status: 200 },
        );
      }

      if (url === 'http://host-a:7341/api/v1/pm/exec') {
        // Simulate revoked device token -> HTTP 401
        return new Response(JSON.stringify({ error: 'Device token revoked' }), { status: 401 });
      }

      return new Response('Not found', { status: 404 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const health = await checkGatewayHealth('host-a:7341');
    expect(health.ok).toBe(true);
    expect(health.hostName).toBe('host-a');

    const profile = await pairWithGateway('host-a:7341', '9876 5432', 'device-a');
    expect(profile.id).toBe('host-a');
    expect(getActiveHostId()).toBe('host-a');
    expect(getConnectionStatus()).toBe('connecting');

    // Dual-mode tauriBridge automatically routes pmState & uploadBrowserFile over HTTP
    const state = await tauriBridge.pmState();
    expect(state.pms).toHaveLength(1);
    expect(state.pms[0].name).toBe('pm-project-a');
    expect((await tauriBridge.listDirs('~', 'remote-a')).current).toBe('/home/remote-a');

    const file = new File(['hello gateway'], 'note.txt', { type: 'text/plain' });
    const uploaded = await tauriBridge.uploadBrowserFile(file, { projectSlug: 'project-a' });
    expect(uploaded.path).toBe('/state/tmp/uploads/note.txt');

    // Trigger 401 unauthorized response and verify immediate state transition
    await expect(tauriBridge.pmExec(['status'])).rejects.toThrow(/revoked/i);
    expect(getConnectionStatus()).toBe('unauthorized');
    expect(statusEvents).toContain('unauthorized');

    unsubStatus();
  });

  it('streams hc_event & ledger_changed over WebSocket, tracks seq cursor, answers ping, and recovers on wakeup', async () => {
    vi.useFakeTimers();

    addOrUpdateRemoteHost({
      id: 'ws-host',
      name: 'WS Host',
      baseUrl: 'https://host-a.example/',
      token: 'ws-tok-999',
      pairedAt: '2026-11-28T07:00:00Z',
    });
    setActiveHostId('ws-host');

    const hcEvents: unknown[] = [];
    const ledgerEvents: unknown[] = [];

    const unlistenHc = await tauriBridge.onHcEvent((ev) => hcEvents.push(ev));
    const unlistenLedger = await tauriBridge.onLedgerChanged((ev) => ledgerEvents.push(ev));

    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0];
    expect(ws1.url).toBe('wss://host-a.example/api/v1/ws?token=ws-tok-999&lastSeq=0');

    ws1.simulateOpen();
    expect(getConnectionStatus()).toBe('connecting');
    ws1.simulateMessage({ type: 'ready' });
    expect(getConnectionStatus()).toBe('connected');
    expect(JSON.parse(ws1.sentFrames[0])).toEqual({
      type: 'auth',
      token: 'ws-tok-999',
      lastSeq: 0,
    });

    // Server sends ping -> client replies pong
    ws1.simulateMessage({ type: 'ping' });
    expect(JSON.parse(ws1.sentFrames[1])).toEqual({ type: 'pong' });

    // Server streams seq=11 hc_event and seq=12 ledger_changed
    ws1.simulateMessage({
      type: 'hc_event',
      seq: 11,
      payload: { method: 'event', params: { seq: 5 } },
    });
    ws1.simulateMessage({
      type: 'ledger_changed',
      seq: 12,
      payload: { kind: 'tasks', paths: ['/state/tasks.jsonl'] },
    });

    expect(getLastGatewaySeq('ws-host')).toBe(12);
    expect(hcEvents).toHaveLength(1);
    expect(ledgerEvents).toEqual([
      { kind: 'tasks', paths: ['/state/tasks.jsonl'] },
    ]);

    // Simulate dropped socket -> exponential backoff reconnect (800ms) carrying lastSeq=12
    ws1.simulateServerClose(1006, 'network lost');
    expect(getConnectionStatus()).toBe('reconnecting');

    vi.advanceTimersByTime(800);
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1];
    expect(ws2.url).toBe('wss://host-a.example/api/v1/ws?token=ws-tok-999&lastSeq=12');
    ws2.simulateOpen();
    expect(JSON.parse(ws2.sentFrames[0])).toEqual({
      type: 'auth',
      token: 'ws-tok-999',
      lastSeq: 12,
    });

    // Simulate iPhone lockscreen drop + visibilitychange wakeup -> immediate reconnect & refresh fanout
    ws2.simulateServerClose(1006, 'backgrounded');
    expect(getConnectionStatus()).toBe('reconnecting');

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));

    expect(MockWebSocket.instances).toHaveLength(3);
    expect(ledgerEvents.length).toBeGreaterThanOrEqual(2);
    expect(hcEvents.length).toBeGreaterThanOrEqual(2);

    unlistenHc();
    unlistenLedger();
  });

  async function subscribeToHost() {
    vi.useFakeTimers();
    addOrUpdateRemoteHost({
      id: 'host-a', name: 'host-a', baseUrl: 'https://host-a.example',
      token: 'token-a', pairedAt: new Date().toISOString(),
    });
    setActiveHostId('host-a');
    const unsubscribe = await remoteOnHcEvent(() => {});
    const socket = MockWebSocket.instances[0]!;
    socket.simulateOpen();
    return { socket, unsubscribe };
  }

  it('keeps the last authenticated poll across a stream dropout until that poll expires', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready', seq: 0 });
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      home: '~', pms: [], tasks: [], events: [], lang: 'en',
    })));
    const statuses: string[] = [];
    onConnectionStatusChange(status => statuses.push(status));
    await tauriBridge.pmState();
    expect(getConnectionStatus()).toBe('connected');
    vi.advanceTimersByTime(5_000);
    socket.simulateServerClose();
    vi.advanceTimersByTime(1_501);
    expect(getConnectionStatus()).toBe('polling');
    vi.advanceTimersByTime(23_498);
    expect(statuses).toEqual(['polling']);
    vi.advanceTimersByTime(1);
    expect(getConnectionStatus()).toBe('reconnecting');
    expect(statuses).toEqual(['polling', 'reconnecting']);
  });

  it('does not carry an online HTTP success to a different host or back after switching', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready' });
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
    await tauriBridge.pmState();
    addOrUpdateRemoteHost({
      id: 'host-b', name: 'Host B', baseUrl: 'https://host-b.example', token: 'token-b', pairedAt: '',
    });
    setActiveHostId('host-b');
    expect(getConnectionStatus()).toBe('connecting');
    setActiveHostId('host-a');
    expect(getConnectionStatus()).toBe('connecting');
  });

  it('notifies subscribers when mobile fallback selects a different paired host', async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, '', '/?mobile=1');
    addOrUpdateRemoteHost({
      id: 'host-a', name: 'Host A', baseUrl: 'https://host-a.example', token: 'token-a', pairedAt: '2025-01-01',
    });
    await remoteOnHcEvent(() => {});
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
    await tauriBridge.pmState();
    expect(getConnectionStatus()).toBe('polling');
    const notify = vi.fn();
    onConnectionStatusChange(notify);
    addOrUpdateRemoteHost({
      id: 'host-b', name: 'Host B', baseUrl: 'https://host-b.example', token: 'token-b', pairedAt: '2025-01-02',
    });
    expect(getActiveHostId()).toBe('host-b');
    expect(notify).toHaveBeenCalledWith('connecting');
    expect(MockWebSocket.instances.at(-1)?.url).toContain('host-b.example');
  });

  it('rejects a late HTTP success from before an authorization failure, even after a retry', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready' });
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    fetchMock.mockResolvedValueOnce(new Response('{}'));
    await tauriBridge.pmState();
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const late = tauriBridge.pmState();
    socket.simulateServerClose(4401);
    expect(getConnectionStatus()).toBe('unauthorized');
    setActiveHostId('host-a');
    finish(new Response('{}'));
    await late;
    expect(getConnectionStatus()).toBe('connecting');
  });

  it('resumes interrupted replay after the last event delivered, then receives the remaining events', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready', seq: 0 });
    const delivered: number[] = [];
    await remoteOnHcEvent(payload => delivered.push(Number(payload.params?.seq)));
    const event = (seq: number) => ({ type: 'hc_event', seq, payload: { method: 'event', params: { seq } } });
    socket.simulateMessage(event(1));
    socket.simulateServerClose();
    vi.advanceTimersByTime(800);
    const second = MockWebSocket.instances[1]!;
    expect(second.url).toMatch(/lastSeq=1$/);
    second.simulateOpen();
    second.simulateMessage({ type: 'ready', seq: 5, missed: false });
    expect(getLastGatewaySeq()).toBe(1);
    second.simulateMessage(event(2));
    second.simulateMessage({ type: 'ping', seq: 5 });
    second.simulateMessage({ type: 'unknown', seq: 6 });
    second.simulateMessage({ type: 'ledger_changed', seq: 7, payload: {} });
    second.simulateServerClose();
    vi.advanceTimersByTime(800);
    const third = MockWebSocket.instances[2]!;
    expect(third.url).toMatch(/lastSeq=2$/);
    third.simulateOpen();
    expect(JSON.parse(third.sentFrames[0]!)).toMatchObject({ type: 'auth', lastSeq: 2 });
    third.simulateMessage({ type: 'ready', seq: 5, missed: false });
    for (const seq of [3, 4, 5]) third.simulateMessage(event(seq));
    expect(delivered).toEqual([1, 2, 3, 4, 5]);
    expect(getLastGatewaySeq()).toBe(5);
  });

  it('keeps probing when a connecting socket wakes before ready', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    addOrUpdateRemoteHost({
      id: 'host-a', name: 'host-a', baseUrl: 'https://host-a.example',
      token: 'token-a', pairedAt: new Date().toISOString(),
    });
    setActiveHostId('host-a');
    await remoteOnHcEvent(() => {});
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(1_000);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('gateway-active'));
    const socket = MockWebSocket.instances.at(-1)!;
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(socket.sentFrames).toEqual([]);
    socket.simulateOpen();
    socket.simulateMessage({ type: 'ready' });
    expect(getConnectionStatus()).toBe('connected');
    vi.advanceTimersByTime(60_000);
    expect(socket.sentFrames.map(frame => JSON.parse(frame).type)).toContain('ping');
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
  });

  it('keeps the wake deadline when a queued ready arrives before the matching pong', async () => {
    const { socket } = await subscribeToHost();
    window.dispatchEvent(new Event('gateway-active'));
    expect(JSON.parse(socket.sentFrames.at(-1)!).type).toBe('ping');
    socket.simulateMessage({ type: 'ready' });
    vi.advanceTimersByTime(12_000);
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('resumes periodic probes when the wake pong follows ready', async () => {
    const { socket } = await subscribeToHost();
    window.dispatchEvent(new Event('gateway-active'));
    const ping = JSON.parse(socket.sentFrames.at(-1)!);
    socket.simulateMessage({ type: 'ready' });
    vi.advanceTimersByTime(2_999);
    socket.simulateMessage({ type: 'pong', ts: ping.ts });
    vi.advanceTimersByTime(20_000);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(JSON.parse(socket.sentFrames.at(-1)!)).toEqual({ type: 'ping', ts: Date.now() });
  });

  it.each([
    { type: 'hc_event', payload: { method: 'snapshot', params: { terminals: [] } } },
    { event: 'ledger://changed', data: { kind: 'tasks', paths: [] } },
    { type: 'missed' },
  ])('recovers on authenticated stream traffic before an explicit ready: %j', async frame => {
    const { socket } = await subscribeToHost();
    const staleMessage = socket.onmessage!;
    socket.simulateServerClose();
    vi.advanceTimersByTime(800);
    const replacement = MockWebSocket.instances[1]!;
    replacement.simulateOpen();
    staleMessage(new MessageEvent('message', { data: JSON.stringify(frame) }));
    expect(getConnectionStatus()).toBe('reconnecting');
    replacement.simulateMessage({ type: 'unknown' });
    replacement.simulateMessage({ type: 'hc_event', payload: {} });
    replacement.simulateMessage({ type: 'ledger_changed', payload: {} });
    expect(getConnectionStatus()).toBe('reconnecting');
    replacement.simulateMessage({ ...frame, seq: 9 });
    expect(getConnectionStatus()).toBe('connected');
    vi.advanceTimersByTime(20_000);
    expect(replacement.readyState).toBe(MockWebSocket.OPEN);
    replacement.simulateServerClose();
    vi.advanceTimersByTime(800);
    expect(MockWebSocket.instances[2]?.url).toMatch(/lastSeq=9$/);
  });

  it('keeps the same socket through a slow cellular handoff with duplicate path notifications', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'auth_ok' });
    window.dispatchEvent(new Event('gateway-active'));
    const ping = JSON.parse(socket.sentFrames.at(-1)!);
    vi.advanceTimersByTime(4_000);
    window.dispatchEvent(new Event('online'));
    vi.advanceTimersByTime(4_000);
    socket.simulateMessage({ type: 'pong', ts: ping.ts });
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    expect(getConnectionStatus()).toBe('connected');
    vi.advanceTimersByTime(20_000);
    expect(JSON.parse(socket.sentFrames.at(-1)!)).toEqual({ type: 'ping', ts: Date.now() });
  });

  it('reports polling while authenticated HTTP works and keeps reconnecting the stream', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateServerClose();
    globalThis.fetch = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
    await remoteAppBootstrap();
    expect(getConnectionStatus()).toBe('polling');
    vi.advanceTimersByTime(800);
    const replacement = MockWebSocket.instances[1]!;
    replacement.simulateOpen();
    expect(getConnectionStatus()).toBe('polling');
    replacement.simulateMessage({ type: 'ledger_changed', payload: { kind: 'tasks' } });
    expect(getConnectionStatus()).toBe('connected');
    replacement.simulateServerClose();
    expect(getConnectionStatus()).toBe('polling');
    await tauriBridge.pmState();
    expect(getConnectionStatus()).toBe('polling');
    vi.advanceTimersByTime(30_000);
    expect(getConnectionStatus()).toBe('reconnecting');
  });

  it('allows time for authentication after a slow mobile upgrade and background suspension', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateServerClose();
    vi.advanceTimersByTime(800);
    const replacement = MockWebSocket.instances[1]!;
    vi.advanceTimersByTime(18_000);
    replacement.simulateOpen();
    vi.advanceTimersByTime(5_000);
    expect(replacement.readyState).toBe(MockWebSocket.OPEN);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(60_000);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    const probe = JSON.parse(replacement.sentFrames.at(-1)!);
    replacement.simulateMessage({ type: 'ready' });
    replacement.simulateMessage({ type: 'pong', ts: probe.ts });
    vi.advanceTimersByTime(20_000);
    expect(replacement.readyState).toBe(MockWebSocket.OPEN);
    expect(getConnectionStatus()).toBe('connected');
    expect(JSON.parse(replacement.sentFrames.at(-1)!)).toEqual({ type: 'ping', ts: Date.now() });
  });

  it.each([true, false])('bounds the extra pong window while events are arriving (reply=%s)', async reply => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'welcome' });
    window.dispatchEvent(new Event('gateway-active'));
    const probe = JSON.parse(socket.sentFrames.at(-1)!);
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(5_000);
      socket.simulateMessage({ type: 'ledger_changed', payload: { kind: 'tasks' } });
    }
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    if (reply) socket.simulateMessage({ type: 'pong', ts: probe.ts });
    vi.advanceTimersByTime(4_000);
    expect(getConnectionStatus()).toBe(reply ? 'connected' : 'reconnecting');
    expect(MockWebSocket.instances).toHaveLength(reply ? 1 : 2);
  });

  it('discards HTTP reachability and late replies when credentials change between attempts', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateServerClose();
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    fetchMock.mockResolvedValueOnce(new Response('{}'));
    await tauriBridge.pmState();
    expect(getConnectionStatus()).toBe('polling');

    let finish!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const late = tauriBridge.pmState();
    addOrUpdateRemoteHost({ ...listRemoteHosts()[0]!, token: 'replacement-token' });
    finish(new Response('{}'));
    await late;
    expect(getConnectionStatus()).toBe('connecting');
    expect(MockWebSocket.instances).toHaveLength(2);

    fetchMock.mockResolvedValueOnce(new Response('{}'));
    await tauriBridge.pmState();
    expect(getConnectionStatus()).toBe('polling');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(tauriBridge.pmState()).rejects.toThrow();
    vi.advanceTimersByTime(60_000);
    expect(getConnectionStatus()).toBe('unauthorized');
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('routes a scoped PM stop to the desktop RPC or the selected gateway without falling back to terminal interrupt', async () => {
    const request = { project: 'project-a', machine: 'remote-a', terminal: 'remote-a/t1', turn: 3, requestId: 'gesture-a' };
    const invoke = vi.fn().mockResolvedValue(null);
    const globals = window as unknown as Record<string, unknown>;
    globals.__TAURI_INTERNALS__ = { invoke };
    try {
      await tauriBridge.pmStopTurn(request);
      expect(invoke).toHaveBeenCalledWith('pm_stop_turn', { request }, undefined);
    } finally {
      delete globals.__TAURI_INTERNALS__;
    }
    addOrUpdateRemoteHost({ id: 'gateway-a', name: 'Gateway', baseUrl: 'https://gateway.example', token: 'test', pairedAt: '' });
    setActiveHostId('gateway-a');
    const fetch = globalThis.fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('null'));
    await tauriBridge.pmStopTurn(request);
    expect(fetch).toHaveBeenCalledWith('https://gateway.example/api/v1/pm/stop-turn', expect.objectContaining({
      method: 'POST', body: JSON.stringify(request),
    }));
    fetch.mockResolvedValueOnce(new Response('API route not found', { status: 404 }));
    await expect(tauriBridge.pmStopTurn(request)).rejects.toMatchObject({ status: 404 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps HTTP outcomes separate from stream health and stops immediately on revocation', async () => {
    const { socket } = await subscribeToHost();
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    fetchMock.mockResolvedValueOnce(new Response('{}'));
    await tauriBridge.pmState();
    expect(getConnectionStatus()).toBe('polling');
    socket.simulateMessage({ type: 'auth_ok' });
    fetchMock.mockRejectedValueOnce(new Error('poll timeout'));
    await expect(tauriBridge.pmState()).rejects.toThrow('poll timeout');
    expect(getConnectionStatus()).toBe('connected');
    setActiveHostId('host-a');
    expect(getConnectionStatus()).toBe('connected');
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(tauriBridge.pmState()).rejects.toThrow();
    vi.advanceTimersByTime(60_000);
    expect(getConnectionStatus()).toBe('unauthorized');
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('keeps an idle stream alive and replaces it if a periodic probe goes unanswered', async () => {
    const { socket, unsubscribe } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready' });
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(20_000);
      const ping = JSON.parse(socket.sentFrames.at(-1)!);
      expect(ping).toEqual({ type: 'ping', ts: Date.now() });
      vi.advanceTimersByTime(8_000);
      socket.simulateMessage({ type: 'pong', ts: ping.ts });
    }
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(31_999);
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    expect(MockWebSocket.instances).toHaveLength(2);
    unsubscribe();
    vi.advanceTimersByTime(60_000);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('probes a half-open socket on native wake and ignores old pongs and duplicate wake signals', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready', seq: 7 });
    vi.advanceTimersByTime(20_000);
    const beforeWake = JSON.parse(socket.sentFrames.at(-1)!);
    window.dispatchEvent(new Event('gateway-active'));
    const afterWake = JSON.parse(socket.sentFrames.at(-1)!);
    expect(afterWake.ts).toBeGreaterThan(beforeWake.ts);
    socket.simulateMessage({ type: 'pong', ts: beforeWake.ts });
    vi.advanceTimersByTime(11_999);
    window.dispatchEvent(new Event('online'));
    expect(JSON.parse(socket.sentFrames.at(-1)!)).toEqual(afterWake);
    expect(MockWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(MockWebSocket.instances[1]?.url).toMatch(/lastSeq=7$/);
    expect(getConnectionStatus()).toBe('reconnecting');
  });

  it('suspends the pong deadline while hidden and keeps a responsive stream on returning', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready' });
    window.dispatchEvent(new Event('online'));
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(120_000);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    const ping = JSON.parse(socket.sentFrames.at(-1)!);
    expect(ping).toEqual({ type: 'ping', ts: Date.now() });
    socket.simulateMessage({ type: 'pong', ts: ping.ts });
    vi.advanceTimersByTime(3_000);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(getConnectionStatus()).toBe('connected');
  });

  it('backs off through unauthenticated opens, caps retries and resets only on ready', async () => {
    await subscribeToHost();
    let attempts = 1;
    for (const delay of [800, 1600, 3200, 6400, 8000, 8000]) {
      MockWebSocket.instances.at(-1)!.simulateServerClose();
      const unsubscribe = await remoteOnHcEvent(() => {});
      vi.advanceTimersByTime(delay - 1);
      expect(MockWebSocket.instances).toHaveLength(attempts);
      vi.advanceTimersByTime(1);
      expect(MockWebSocket.instances).toHaveLength(++attempts);
      MockWebSocket.instances.at(-1)!.simulateOpen();
      expect(getConnectionStatus()).toBe('reconnecting');
      unsubscribe();
    }
    const last = MockWebSocket.instances.at(-1)!;
    last.simulateMessage({ type: 'ready' });
    last.simulateServerClose();
    vi.advanceTimersByTime(800);
    expect(MockWebSocket.instances).toHaveLength(attempts + 1);
  });

  it('probes an open socket awaiting authentication without treating its pong as ready', async () => {
    const { socket } = await subscribeToHost();
    window.dispatchEvent(new Event('gateway-active'));
    const ping = JSON.parse(socket.sentFrames.at(-1)!);
    expect(ping.type).toBe('ping');
    socket.simulateMessage({ type: 'pong', ts: ping.ts });
    vi.advanceTimersByTime(3_000);
    expect(getConnectionStatus()).toBe('connecting');
    vi.advanceTimersByTime(17_000);
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
  });

  it('rechecks a healthy socket when suspension delays its deadline without a visibility event', async () => {
    const { socket } = await subscribeToHost();
    socket.simulateMessage({ type: 'ready' });
    window.dispatchEvent(new Event('gateway-active'));
    const first = JSON.parse(socket.sentFrames.at(-1)!);
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(12_000);
    const fresh = JSON.parse(socket.sentFrames.at(-1)!);
    expect(fresh.ts).toBeGreaterThan(first.ts);
    socket.simulateMessage({ type: 'pong', ts: fresh.ts });
    vi.advanceTimersByTime(3_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('retries a stalled handshake when the socket never closes', async () => {
    const { socket } = await subscribeToHost();
    vi.advanceTimersByTime(20_000);
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    expect(getConnectionStatus()).toBe('reconnecting');
    vi.advanceTimersByTime(800);
    expect(MockWebSocket.instances).toHaveLength(2);
  });

  it('generates mathematically valid ISO/IEC 18004 QR matrices and crisp SVG markup across V1–V10', () => {
    const samples = [
      'dudu://pair?url=http%3A%2F%2F100.64.0.1%3A7341&code=12345678',
      'dudu://pair?url=https%3A%2F%2Fdudu-gateway.my-cloudflare-tunnel.example.com&code=88442211&name=Owner-MacStudio-M3-Ultra-Workstation-Office',
    ];

    for (const sample of samples) {
      const qr = encodeQrMatrix(sample, 'M');
      expect(qr.size).toBe(17 + qr.version * 4);
      // Dark module at (size - 8, 8) is always true per ISO/IEC 18004
      expect(qr.modules[qr.size - 8][8]).toBe(true);

      const verified = decodeQrBytePayloadForVerification(qr.modules, qr.version, qr.mask);
      expect(verified.formatMatch).toBe(true);
      expect(verified.allSyndromesZero).toBe(true);
      expect(verified.decodedText).toBe(sample);

      const svg = renderQrSvg(sample, { size: 180 });
      expect(svg).toContain('<svg ');
      expect(svg).toContain('shape-rendering="crispEdges"');
      expect(svg).toContain('<path d="M');
    }

    // Ensure second sample exercised Version >= 7 (with 18-bit BCH version info blocks)
    expect(encodeQrMatrix(samples[1], 'M').version).toBeGreaterThanOrEqual(7);
  });

  it('renders GatewaySettingsModal, generates QR pairing code, and tests push alerts', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    const onClose = vi.fn();

    try {
      await act(async () => {
        root.render(React.createElement(GatewaySettingsModal, { open: true, onClose }));
      });

      expect(container.textContent).toContain('手机配对与网关');

      // Default 127.0.0.1 bind without Public Origin disables pairing & shows warning
      expect(container.querySelector('[data-testid="gateway-loopback-warning"]')).toBeTruthy();
      const genBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="gateway-generate-pair-code-btn"]',
      );
      expect(genBtn).toBeTruthy();
      expect(genBtn?.disabled).toBe(true);

      // Select a reachable bind address (0.0.0.0) so pairing becomes enabled
      const bindSelect = container.querySelector<HTMLSelectElement>('select');
      expect(bindSelect).toBeTruthy();
      await act(async () => {
        if (bindSelect) {
          bindSelect.value = '0.0.0.0';
          bindSelect.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });

      expect(container.querySelector('[data-testid="gateway-loopback-warning"]')).toBeNull();
      expect(genBtn?.disabled).toBe(false);

      await act(async () => {
        genBtn?.click();
      });

      const qrSvg = container.querySelector('svg[aria-label="dudu Pairing QR Code"]');
      expect(qrSvg).toBeTruthy();
      expect(container.textContent).toContain('dudu://pair?');

      // Switch to Push Alerts tab
      const pushTab = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
      ).find((b) => b.textContent?.includes('离线推送'));
      expect(pushTab).toBeTruthy();

      await act(async () => {
        pushTab?.click();
      });

      expect(container.textContent).toContain('桌面失焦满 60 秒才推送');

      const testPushBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('发送测试推送'),
      );
      expect(testPushBtn).toBeTruthy();

      await act(async () => {
        testPushBtn?.click();
      });

      expect(container.querySelector('[role="status"]')?.textContent).toBeTruthy();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('consumes web fallback ?mobile=1&pair=12345678 URL, strips ?pair=, and forwards remote hc machine & terminal upload params', async () => {
    // 1. Web origin auto-detection & ?pair= consumption
    expect(getWebGatewayOriginFallback()).toBe('');

    window.history.replaceState({}, '', '/?mobile=1&pair=12345678');
    expect(getWebGatewayOriginFallback()).toBe(window.location.origin);

    const consumed = consumeWebPairParamsFromLocation();
    expect(consumed).toEqual({
      url: window.location.origin,
      code: '12345678',
    });
    // ?pair= was stripped via history.replaceState while keeping ?mobile=1
    expect(window.location.search).toBe('?mobile=1');

    // Tauri runtime suppresses web origin fallback
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(getWebGatewayOriginFallback()).toBe('');
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    // 2. Terminal qualification never double-prefixes `vps/vps/t3`
    expect(normalizeHcTerminalTarget('t3', 'vps')).toBe('vps/t3');
    expect(normalizeHcTerminalTarget('hc:t3', 'vps')).toBe('vps/t3');
    expect(normalizeHcTerminalTarget('vps/t3', 'vps')).toBe('vps/t3');
    expect(normalizeHcTerminalTarget('vps/vps/t3', 'vps')).toBe('vps/t3');

    // 3. Remote Gateway HTTP forwarding for remote machine queries, hcSend, and photo upload
    addOrUpdateRemoteHost({
      id: 'gateway-1',
      name: 'Office Mac',
      baseUrl: 'http://100.88.1.9:7341',
      token: 'tok-vps-test',
      pairedAt: '2026-11-28T08:00:00Z',
    });
    setActiveHostId('gateway-1');

    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedRequests.push({ url, body });

      if (url.endsWith('/api/v1/project/query')) {
        return new Response(JSON.stringify({ entries: [{ n: 1, text: 'remote ok' }] }), {
          status: 200,
        });
      }
      if (url.endsWith('/api/v1/hc/send')) {
        return new Response(JSON.stringify({ code: 0, stdout: '{}', stderr: '' }), { status: 200 });
      }
      if (url.endsWith('/api/v1/attachments/upload')) {
        return new Response(
          JSON.stringify({
            path: '/home/dev/orbit/.hc/uploads/photo.jpg',
            name: 'photo.jpg',
            bytes: 9,
            isImage: true,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    await tauriBridge.pmProjectQuery('log', ['orbit-12', '--limit', '50'], 'vps');
    await tauriBridge.hcSend('vps/vps/t3', '【Auth】Use Ed25519');
    const photo = new File(['jpegbytes'], 'photo.jpg', { type: 'image/jpeg' });
    const staged = await tauriBridge.uploadBrowserFile(photo, {
      projectSlug: 'orbit',
      destDir: '/Users/user/.dudu/tmp/attachments',
      machine: 'vps',
      terminal: 't3',
    });

    expect(staged.path).toBe('/home/dev/orbit/.hc/uploads/photo.jpg');
    expect(capturedRequests[0]).toEqual({
      url: 'http://100.88.1.9:7341/api/v1/project/query',
      body: { subcommand: 'log', args: ['orbit-12', '--limit', '50'], machine: 'vps' },
    });
    expect(capturedRequests[1]).toEqual({
      url: 'http://100.88.1.9:7341/api/v1/hc/send',
      body: { terminal: 'vps/t3', text: '【Auth】Use Ed25519', force: false, wait: false },
    });
    expect(capturedRequests[2]?.url).toBe('http://100.88.1.9:7341/api/v1/attachments/upload');
    expect(capturedRequests[2]?.body).toMatchObject({
      fileName: 'photo.jpg',
      projectSlug: 'orbit',
      destDir: '/Users/user/.dudu/tmp/attachments',
      machine: 'vps',
      terminal: 'vps/t3',
    });
  });

  it('fetches token analytics via /api/v1/tokens, falls back to /api/v1/pm/exec on 404, and never throws in local non-Tauri mode', async () => {
    // 1. Local non-Tauri mode returns empty payload cleanly without mocks
    const localPreview = await tauriBridge.pmTokens();
    expect(localPreview).toEqual({
      contract_version: 1, version: 1, scope: 'all', lang: 'en', scan_ms: 0,
      generated_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
      projects: { __all__: { ranges: {} } },
    });

    // 2. Remote mode hits GET /api/v1/tokens with query params
    addOrUpdateRemoteHost({
      id: 'tok-host',
      name: 'Tokens Host',
      baseUrl: 'http://100.88.1.22:7341',
      token: 'tok-bearer-777',
      pairedAt: '2026-11-28T09:00:00Z',
    });
    setActiveHostId('tok-host');

    let simulateLegacy404 = false;
    let legacyWarning = false;
    const seenUrls: string[] = [];
    const seenExecBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);

      if (url.includes('/api/v1/tokens')) {
        if (simulateLegacy404) {
          return new Response(JSON.stringify({ error: 'API route not found', key: 'not_found' }), {
            status: 404,
          });
        }
        const payload = {
          scope: 'pm-dudu', scan_ms: 12, projects: { dudu: { ranges: {} } },
        };
        if (legacyWarning) return Response.json({ ...payload, degraded_machines: ['old-peer'] });
        return Response.json(url.includes('include_status=true')
          ? { payload, degraded_machines: ['slow-peer'] } : payload);
      }

      if (url.endsWith('/api/v1/pm/exec')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        seenExecBodies.push(body);
        return new Response(
          JSON.stringify({
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              scope: '__all__',
              scan_ms: 21,
              projects: { __all__: { ranges: {} } },
            }),
            stderr: '',
          }),
          { status: 200 },
        );
      }

      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const directRes = await tauriBridge.pmTokens('pm-dudu', true);
    expect(directRes.scan_ms).toBe(12);
    expect(seenUrls[0]).toBe('http://100.88.1.22:7341/api/v1/tokens?scope=pm-dudu&force=true');

    const remoteMachineRes = await tauriBridge.pmTokens('dudu', false, '100.64.20.83');
    expect(remoteMachineRes.scan_ms).toBe(12);
    expect(seenUrls[1]).toBe('http://100.88.1.22:7341/api/v1/tokens?scope=dudu&machine=100.64.20.83');

    const status = await tauriBridge.pmTokensWithStatus();
    expect(status.degraded_machines).toEqual(['slow-peer']);
    expect(status.payload).toEqual(directRes);
    legacyWarning = true;
    const oldStatus = await tauriBridge.pmTokensWithStatus();
    expect(oldStatus.degraded_machines).toEqual(['old-peer']);
    expect(oldStatus.payload).toEqual(directRes);

    // 3. Older daemon returning 404 on /api/v1/tokens falls back to remotePmExec(['tokens', '--json', ...])
    simulateLegacy404 = true;
    const fallbackAll = await remotePmTokens('__all__');
    expect(fallbackAll.scan_ms).toBe(21);
    expect(seenExecBodies[0]?.args).toEqual(['tokens', '--json', '--all']);

    const fallbackScoped = await remotePmTokens('pm-orbit', false, 'dev');
    expect(fallbackScoped.ok).toBe(true);
    expect(seenExecBodies[1]?.args).toEqual(['tokens', '--json', 'pm-orbit']);
    expect(seenExecBodies[1]?.machine).toBe('dev');
  });

  it('validates and normalizes editable gateway URLs with default :7341 port completion', () => {
    // Bare IPs and hostnames (no scheme, no port) auto-complete http:// and :7341
    expect(validateAndNormalizeGatewayUrl('100.64.10.65')).toEqual({
      ok: true,
      url: 'http://100.64.10.65:7341',
    });
    expect(validateAndNormalizeGatewayUrl('192.168.1.25')).toEqual({
      ok: true,
      url: 'http://192.168.1.25:7341',
    });
    expect(validateAndNormalizeGatewayUrl('mac-studio.local')).toEqual({
      ok: true,
      url: 'http://mac-studio.local:7341',
    });
    expect(validateAndNormalizeGatewayUrl('my_host.local')).toEqual({
      ok: true,
      url: 'http://my_host.local:7341',
    });
    expect(validateAndNormalizeGatewayUrl('100.64.2.10:8080/api/v1/')).toEqual({
      ok: true,
      url: 'http://100.64.2.10:8080',
    });

    // Explicit http:// and https:// preserve their original port without forcing :7341
    expect(validateAndNormalizeGatewayUrl('http://host')).toEqual({
      ok: true,
      url: 'http://host',
    });
    expect(validateAndNormalizeGatewayUrl('http://my_host.local/')).toEqual({
      ok: true,
      url: 'http://my_host.local',
    });
    expect(validateAndNormalizeGatewayUrl('http://100.64.2.10')).toEqual({
      ok: true,
      url: 'http://100.64.2.10',
    });
    expect(validateAndNormalizeGatewayUrl('http://100.64.2.10:7341')).toEqual({
      ok: true,
      url: 'http://100.64.2.10:7341',
    });
    expect(validateAndNormalizeGatewayUrl('https://dudu.example.com/')).toEqual({
      ok: true,
      url: 'https://dudu.example.com',
    });
    expect(validateAndNormalizeGatewayUrl('https://dudu.example.com:8443/')).toEqual({
      ok: true,
      url: 'https://dudu.example.com:8443',
    });

    // Renaming a host paired behind an HTTP port-80 reverse proxy preserves baseUrl without adding :7341
    addOrUpdateRemoteHost({
      id: 'proxy-host',
      name: 'Old Proxy',
      baseUrl: 'http://dudu_proxy.internal',
      token: 'proxy-tok',
      pairedAt: '2026-11-28T06:00:00Z',
    });
    const renamedProxy = updateRemoteHost('proxy-host', {
      name: '公司反代网关',
      baseUrl: 'http://dudu_proxy.internal',
    });
    expect(renamedProxy).toMatchObject({
      id: 'proxy-host',
      name: '公司反代网关',
      baseUrl: 'http://dudu_proxy.internal',
      token: 'proxy-tok',
    });
    removeRemoteHost('proxy-host');

    // Rejects invalid inputs cleanly
    expect(validateAndNormalizeGatewayUrl('   ')).toEqual({ ok: false, code: 'empty' });
    expect(validateAndNormalizeGatewayUrl('ftp://100.64.2.10:7341')).toEqual({
      ok: false,
      code: 'invalid_scheme',
    });
    expect(validateAndNormalizeGatewayUrl('192.168.1.1:99999')).toEqual({
      ok: false,
      code: 'invalid_port',
    });
    expect(validateAndNormalizeGatewayUrl('192.168.1.1:abc')).toEqual({
      ok: false,
      code: 'invalid_port',
    });
    expect(validateAndNormalizeGatewayUrl('999.1.1.1')).toEqual({
      ok: false,
      code: 'invalid_host',
    });
    expect(validateAndNormalizeGatewayUrl('192.168.1')).toEqual({
      ok: false,
      code: 'invalid_host',
    });
    expect(validateAndNormalizeGatewayUrl('bad host:7341')).toEqual({
      ok: false,
      code: 'invalid_host',
    });
  });

  it('updates a paired host display name and IP/URL in-place while preserving token and reconnecting immediately', async () => {
    addOrUpdateRemoteHost({
      id: 'studio-home',
      name: 'Old Mac Studio',
      baseUrl: 'http://192.168.1.10:7341',
      token: 'secret-token-keep',
      pairedAt: '2026-11-28T03:00:00Z',
    });
    setActiveHostId('studio-home');

    const unsubHc = await remoteOnHcEvent(() => {});
    expect(MockWebSocket.instances).toHaveLength(1);
    const firstWs = MockWebSocket.instances[0]!;
    firstWs.simulateOpen();
    expect(firstWs.url).toContain('ws://192.168.1.10:7341/api/v1/ws');

    // Invalid URL throws and leaves persisted profile untouched
    expect(() =>
      updateRemoteHost('studio-home', { name: 'Broken', baseUrl: '192.168.1.1:99999' }),
    ).toThrow(/port/i);
    expect(listRemoteHosts()[0]).toMatchObject({
      id: 'studio-home',
      name: 'Old Mac Studio',
      baseUrl: 'http://192.168.1.10:7341',
      token: 'secret-token-keep',
    });

    // Update display name and bare Tailscale IP (auto-completes http:// and :7341)
    const updated = updateRemoteHost('studio-home', {
      name: '办公室 Mac Studio',
      baseUrl: '100.64.10.65',
    });

    expect(updated).toMatchObject({
      id: 'studio-home',
      name: '办公室 Mac Studio',
      baseUrl: 'http://100.64.10.65:7341',
      token: 'secret-token-keep',
      pairedAt: '2026-11-28T03:00:00Z',
    });

    // Persisted in storage with token intact
    expect(listRemoteHosts()).toHaveLength(1);
    expect(listRemoteHosts()[0]).toMatchObject({
      id: 'studio-home',
      name: '办公室 Mac Studio',
      baseUrl: 'http://100.64.10.65:7341',
      token: 'secret-token-keep',
    });

    // Old socket closed and a new socket immediately opened to the updated IP using the original token
    expect(firstWs.readyState).toBe(MockWebSocket.CLOSED);
    expect(MockWebSocket.instances).toHaveLength(2);
    const secondWs = MockWebSocket.instances[1]!;
    expect(secondWs.url).toBe(
      'ws://100.64.10.65:7341/api/v1/ws?token=secret-token-keep&lastSeq=0',
    );

    // Subsequent bootstrap request immediately hits the new URL with the original Bearer token
    const seenAuths: string[] = [];
    const seenUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrls.push(String(input));
      seenAuths.push(new Headers(init?.headers).get('authorization') || '');
      return new Response(
        JSON.stringify({
          platform: 'macos',
          homeDir: '/Users/user',
          ledgerHome: '/Users/user/.dudu',
          hcAvailable: true,
          hcPath: '/usr/local/bin/hc',
          hcVersion: '1.0.0',
          pythonPath: '/usr/bin/python3',
          pmlibAvailable: true,
          pmlibVersion: '1.0.0',
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const boot = await remoteAppBootstrap();
    expect(boot.ledgerHome).toBe('/Users/user/.dudu');
    expect(seenUrls).toEqual(['http://100.64.10.65:7341/api/v1/bootstrap']);
    expect(seenAuths).toEqual(['Bearer secret-token-keep']);

    unsubHc();
  });

  it('edits a paired remote host in-place inside GatewaySettingsModal with validation and token preservation', async () => {
    addOrUpdateRemoteHost({
      id: 'mbp-16',
      name: 'Old MBP',
      baseUrl: 'http://192.168.1.50:7341',
      token: 'desktop-keep-tok',
      pairedAt: '2026-11-28T05:00:00Z',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    const setInput = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    try {
      await act(async () => {
        root.render(React.createElement(GatewaySettingsModal, { open: true, onClose: vi.fn() }));
      });

      const editBtn = container.querySelector(
        '[data-testid="desktop-edit-host-mbp-16"]',
      ) as HTMLButtonElement;
      expect(editBtn).toBeTruthy();

      await act(async () => {
        editBtn.click();
      });

      const nameInput = container.querySelector(
        '[data-testid="desktop-edit-host-name-mbp-16"]',
      ) as HTMLInputElement;
      const urlInput = container.querySelector(
        '[data-testid="desktop-edit-host-url-mbp-16"]',
      ) as HTMLInputElement;
      const saveBtn = container.querySelector(
        '[data-testid="desktop-save-edit-host-mbp-16"]',
      ) as HTMLButtonElement;
      expect(nameInput.value).toBe('Old MBP');
      expect(urlInput.value).toBe('http://192.168.1.50:7341');

      // Invalid port is rejected before persistence
      await act(async () => {
        setInput(urlInput, '192.168.1.50:99999');
      });
      await act(async () => {
        saveBtn.click();
      });
      expect(
        container.querySelector('[data-testid="desktop-edit-host-error-mbp-16"]')?.textContent,
      ).toBeTruthy();
      expect(listRemoteHosts()[0]?.baseUrl).toBe('http://192.168.1.50:7341');

      // Valid name + bare IP saves, auto-completes :7341, and keeps token intact
      await act(async () => {
        setInput(nameInput, '客厅 MacBook Pro');
        setInput(urlInput, '100.77.88.99');
      });
      await act(async () => {
        saveBtn.click();
      });

      expect(container.querySelector('[data-testid="desktop-edit-host-form-mbp-16"]')).toBeNull();
      expect(container.textContent).toContain('客厅 MacBook Pro');
      expect(container.textContent).toContain('http://100.77.88.99:7341');
      expect(listRemoteHosts()[0]).toMatchObject({
        id: 'mbp-16',
        name: '客厅 MacBook Pro',
        baseUrl: 'http://100.77.88.99:7341',
        token: 'desktop-keep-tok',
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('sends If-None-Match on snapshot GETs, serves cached payload on 304, clears cache on host switch, and constructs null-body 304 in native Tauri transport', async () => {
    addOrUpdateRemoteHost({
      id: 'etag-host-a',
      name: 'ETag Host A',
      baseUrl: 'http://198.51.100.10:7341',
      token: 'tok-a',
      pairedAt: '2026-12-05T00:00:00Z',
    });
    addOrUpdateRemoteHost({
      id: 'etag-host-b',
      name: 'ETag Host B',
      baseUrl: 'http://198.51.100.20:7341',
      token: 'tok-b',
      pairedAt: '2026-12-05T00:00:00Z',
    });
    setActiveHostId('etag-host-a');

    let serverRev = 'v1';
    const seenIfNoneMatch: Array<{ url: string; etag: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const inm = headers.get('if-none-match');
      seenIfNoneMatch.push({ url, etag: inm });

      const currentEtag = `W/"state-${serverRev}"`;
      if (inm === currentEtag) {
        return new Response(null, { status: 304, headers: { ETag: currentEtag } });
      }
      return new Response(
        JSON.stringify({
          home: '/srv/a/.dudu',
          lang: 'zh',
          pms: [{ name: `pm-${serverRev}`, slug: serverRev }],
          tasks: [],
          events: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', ETag: currentEtag } },
      );
    }) as unknown as typeof fetch;

    // 1. First GET returns 200 and populates cache with ETag.
    const first = await tauriBridge.pmState();
    expect(first.pms[0]?.name).toBe('pm-v1');
    expect(seenIfNoneMatch[0]?.etag).toBeNull();

    // 2. Second GET sends If-None-Match and returns cached payload on 304 (0 bytes).
    const second = await tauriBridge.pmState();
    expect(second.pms[0]?.name).toBe('pm-v1');
    expect(seenIfNoneMatch[1]?.etag).toBe('W/"state-v1"');

    // 3. Content mutation on server returns 200 with updated ETag and refreshes cache.
    serverRev = 'v2';
    const third = await tauriBridge.pmState();
    expect(third.pms[0]?.name).toBe('pm-v2');
    expect(seenIfNoneMatch[2]?.etag).toBe('W/"state-v1"');

    const fourth = await tauriBridge.pmState();
    expect(fourth.pms[0]?.name).toBe('pm-v2');
    expect(seenIfNoneMatch[3]?.etag).toBe('W/"state-v2"');

    // 4. Switching host clears ETag cache so host B never sends host A's If-None-Match.
    setActiveHostId('etag-host-b');
    const hostBFirst = await tauriBridge.pmState();
    expect(hostBFirst.pms[0]?.name).toBe('pm-v2');
    expect(seenIfNoneMatch[4]?.etag).toBeNull();

    // 5. Native Tauri transport (`gateway_http_request`) constructs valid Response for 304 null-body status.
    const win = window as unknown as Record<string, unknown>;
    const prevInternals = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === 'gateway_http_request') {
          return { status: 304, headers: { etag: 'W/"native-304"' }, body: '' };
        }
        throw new Error(`unexpected command ${cmd}`);
      }),
    };
    try {
      const { gatewayTransportFetch } = await import('../remote');
      const nativeResp = await gatewayTransportFetch('http://198.51.100.20:7341/api/v1/state', {
        method: 'GET',
        headers: { 'If-None-Match': 'W/"native-304"' },
      });
      expect(nativeResp.status).toBe(304);
      expect(nativeResp.headers.get('etag')).toBe('W/"native-304"');
      expect(await nativeResp.text()).toBe('');
    } finally {
      if (prevInternals === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = prevInternals;
      }
    }
  });

  it('applies DEFAULT_GATEWAY_GET_TIMEOUT_MS to regular refresh GETs and TOKEN_QUERY_TIMEOUT_MS to /api/v1/tokens (including force=true)', async () => {
    const {
      DEFAULT_GATEWAY_GET_TIMEOUT_MS,
      TOKEN_QUERY_TIMEOUT_MS,
      remoteAppBootstrap,
      remotePmState,
      remoteHcTerminals,
      remotePmSetupStatus,
      remotePmRemoteStates,
      remotePmTokens,
    } = await import('../remote');

    // 1. Native Tauri transport receives 15s for regular refresh GETs and 60s for /api/v1/tokens
    const nativeCalls: Array<{ url: string; method: string; timeoutMs: number | null }> = [];
    const win = window as unknown as Record<string, unknown>;
    const prevInternals = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {
      invoke: vi.fn(
        async (
          cmd: string,
          payload?: { args?: { url: string; method: string; timeoutMs: number | null } },
        ) => {
          if (cmd === 'gateway_http_request' && payload?.args) {
            nativeCalls.push({
              url: payload.args.url,
              method: payload.args.method,
              timeoutMs: payload.args.timeoutMs,
            });
            if (payload.args.url.endsWith('/api/v1/pair')) {
              return {
                status: 200,
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  token: 'tok-timeout-check',
                  hostId: 'host_timeout_check',
                  hostName: 'Host Timeout',
                }),
              };
            }
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({}),
            };
          }
          throw new Error(`unexpected command ${cmd}`);
        },
      ),
    };

    try {
      await pairWithGateway('http://198.51.100.25:7341', '12345678', 'iPad', 'Host Timeout');
      await Promise.all([
        remoteAppBootstrap(),
        remotePmState(),
        remoteHcTerminals(false),
        remotePmSetupStatus(),
        remotePmRemoteStates(),
        remotePmTokens(null, false),
        remotePmTokens(null, true),
      ]);

      const pairCall = nativeCalls.find((c) => c.url.endsWith('/api/v1/pair'));
      expect(pairCall?.timeoutMs).toBe(8000);

      for (const suffix of [
        '/api/v1/bootstrap',
        '/api/v1/state',
        '/api/v1/hc/terminals?all=false',
        '/api/v1/setup/status',
        '/api/v1/remote-states',
      ]) {
        const call = nativeCalls.find((c) => c.url.endsWith(suffix));
        expect(call, `expected native GET ${suffix}`).toBeDefined();
        expect(call?.timeoutMs).toBe(DEFAULT_GATEWAY_GET_TIMEOUT_MS);
      }

      for (const tokenSuffix of ['/api/v1/tokens', '/api/v1/tokens?force=true']) {
        const call = nativeCalls.find((c) => c.url.endsWith(tokenSuffix));
        expect(call, `expected native GET ${tokenSuffix}`).toBeDefined();
        expect(call?.timeoutMs).toBe(TOKEN_QUERY_TIMEOUT_MS);
      }
    } finally {
      if (prevInternals === undefined) {
        delete win.__TAURI_INTERNALS__;
      } else {
        win.__TAURI_INTERNALS__ = prevInternals;
      }
    }

    // 2. Browser fetch transport aborts regular GET at 15s, while tokens?force=true survives past 15s and aborts at 60s
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            expect(init?.signal).toBeDefined();
            init?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true },
            );
          }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const getOutcome = (p: Promise<unknown>) =>
        p.then(
          () => 'resolved',
          (err: unknown) =>
            err && typeof err === 'object' && 'name' in err
              ? String((err as { name?: unknown }).name)
              : String(err),
        );

      let regularSettled: string | null = null;
      let forcedTokensSettled: string | null = null;
      void getOutcome(remotePmRemoteStates()).then((r) => {
        regularSettled = r;
      });
      void getOutcome(remotePmTokens(null, true)).then((r) => {
        forcedTokensSettled = r;
      });

      await vi.advanceTimersByTimeAsync(DEFAULT_GATEWAY_GET_TIMEOUT_MS + 10);
      expect(regularSettled).toBe('AbortError');
      expect(forcedTokensSettled).toBeNull();

      await vi.advanceTimersByTimeAsync(TOKEN_QUERY_TIMEOUT_MS - DEFAULT_GATEWAY_GET_TIMEOUT_MS);
      expect(forcedTokensSettled).toBe('AbortError');
    } finally {
      vi.useRealTimers();
    }
  });
});
