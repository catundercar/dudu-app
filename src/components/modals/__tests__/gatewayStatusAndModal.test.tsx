import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyGatewayClientActivity,
  formatGatewayDateTime,
  formatGatewayHostPort,
  formatGatewayListenEndpoint,
  formatGatewayRelativeTime,
  normalizeGatewayStatusPayload,
  parseGatewayTimestampMs,
} from '../../../bridge/gatewayStatus';
import tauriBridge from '../../../bridge/tauri';
import type { GatewayStatusPayload } from '../../../bridge/types';
import { GatewaySettingsModal } from '../GatewaySettingsModal';

describe('gatewayStatus normalization & endpoint formatting', () => {
  it('normalizes real Rust nested camelCase GatewayStatusPayload with addresses and numeric ms devices', () => {
    const rawRustPayload = {
      running: true,
      listenAddr: '0.0.0.0:7341',
      lastError: null,
      config: {
        enabled: true,
        bindHost: '0.0.0.0',
        port: 7341,
        publicOrigin: 'https://dudu.example.com',
        hostName: 'Studio Mac',
      },
      pushConfig: {
        enabled: true,
        quietWhenFocusedSecs: 45,
        notifyBlocked: true,
        notifyPmDialog: true,
        notifyPmReply: true,
        channel: 'bark',
        barkUrl: 'https://api.day.app/***',
        barkConfigured: true,
        ntfyUrl: 'https://ntfy.sh',
        ntfyTopic: null,
        webhookUrl: null,
        webhookConfigured: false,
      },
      devices: [
        {
          id: 'dev-1',
          name: 'iPhone',
          pairedAt: 1795888179636,
          lastSeenAt: 1796221996387,
        },
      ],
      addresses: [
        { name: 'utun4', ip: '100.64.20.83', kind: 'tailscale', url: 'http://100.64.20.83:7341' },
        { name: 'en0', ip: '192.168.1.20', kind: 'lan', url: 'http://192.168.1.20:7341' },
        { name: 'lo0', ip: '127.0.0.1', kind: 'loopback', url: 'http://127.0.0.1:7341' },
      ],
      recommendedUrl: 'https://dudu.example.com',
    };

    const normalized = normalizeGatewayStatusPayload(rawRustPayload);
    expect(normalized.running).toBe(true);
    expect(normalized.enabled).toBe(true);
    expect(normalized.bindHost).toBe('0.0.0.0');
    expect(normalized.port).toBe(7341);
    expect(normalized.listenAddr).toBe('0.0.0.0:7341');
    expect(normalized.publicOrigin).toBe('https://dudu.example.com');
    expect(normalized.hostName).toBe('Studio Mac');
    expect(normalized.listenUrls).toEqual(['https://dudu.example.com']);
    expect(normalized.interfaces).toEqual([
      { name: 'utun4', ip: '100.64.20.83', kind: 'tailscale' },
      { name: 'en0', ip: '192.168.1.20', kind: 'lan' },
      { name: 'lo0', ip: '127.0.0.1', kind: 'loopback' },
    ]);
    expect(normalized.devices).toEqual([
      {
        id: 'dev-1',
        name: 'iPhone',
        pairedAt: 1795888179636,
        lastSeenAt: 1796221996387,
      },
    ]);
    expect(normalized.pushConfig.barkConfigured).toBe(true);
    expect(normalized.pushConfig.quietWhenFocusedSecs).toBe(45);
    expect(formatGatewayListenEndpoint(normalized)).toBe('https://dudu.example.com');

    // Idempotent when normalized twice
    expect(normalizeGatewayStatusPayload(normalized)).toEqual(normalized);
  });

  it('normalizes snake_case payloads (both nested config and flat shapes)', () => {
    const snakeNested = {
      running: true,
      listen_addr: '[::1]:8443',
      config: {
        enabled: true,
        bind_host: '::1',
        port: '8443',
        public_origin: 'https://tunnel.example.org',
        host_name: 'Linux-Box',
      },
      push_config: {
        enabled: true,
        quiet_when_focused_secs: 90,
        notify_blocked: false,
        notify_pm_dialog: true,
        notify_pm_reply: true,
        channel: 'ntfy',
        ntfy_url: 'https://ntfy.example.org',
        ntfy_topic: 'dudu-alerts',
      },
      devices: [
        {
          device_id: 'ios-9',
          device_name: 'iPad mini',
          paired_at: 1795888179,
          last_seen_at: '1796221996',
        },
      ],
    };

    const normalized = normalizeGatewayStatusPayload(snakeNested);
    expect(normalized.running).toBe(true);
    expect(normalized.enabled).toBe(true);
    expect(normalized.bindHost).toBe('::1');
    expect(normalized.port).toBe(8443);
    expect(normalized.publicOrigin).toBe('https://tunnel.example.org');
    expect(normalized.hostName).toBe('Linux-Box');
    expect(normalized.listenUrls).toEqual(['https://tunnel.example.org']);
    expect(normalized.devices).toEqual([
      {
        id: 'ios-9',
        name: 'iPad mini',
        pairedAt: 1795888179,
        lastSeenAt: '1796221996',
      },
    ]);
    expect(normalized.pushConfig.quietWhenFocusedSecs).toBe(90);
    expect(normalized.pushConfig.notifyBlocked).toBe(false);
    expect(normalized.pushConfig.ntfyTopic).toBe('dudu-alerts');
    expect(formatGatewayHostPort('::1', 8443)).toBe('[::1]:8443');

    const snakeFlat = {
      running: true,
      bind_host: '100.64.1.9',
      port: 7341,
      listen_urls: ['http://100.64.1.9:7341'],
      host_name: 'Studio',
    };
    const flatNormalized = normalizeGatewayStatusPayload(snakeFlat);
    expect(flatNormalized.enabled).toBe(true);
    expect(flatNormalized.bindHost).toBe('100.64.1.9');
    expect(flatNormalized.port).toBe(7341);
    expect(formatGatewayListenEndpoint(flatNormalized)).toBe('http://100.64.1.9:7341');
  });

  it('never produces undefined:undefined when fields are missing, null, or malformed', () => {
    const empty = normalizeGatewayStatusPayload({});
    expect(empty.running).toBe(false);
    expect(empty.enabled).toBe(false);
    expect(empty.bindHost).toBe('');
    expect(empty.port).toBe(0);
    expect(formatGatewayListenEndpoint(empty)).toBeNull();

    const broken = normalizeGatewayStatusPayload({
      running: false,
      bindHost: undefined,
      port: undefined,
      listenUrls: ['undefined:undefined', 'null:null', ''],
    });
    expect(formatGatewayListenEndpoint(broken)).toBeNull();

    const runningBroken = normalizeGatewayStatusPayload({
      running: true,
      bindHost: 'undefined',
      port: Number.NaN,
      listenUrls: ['undefined:undefined'],
    });
    expect(formatGatewayListenEndpoint(runningBroken)).toBeNull();

    const stoppedWithConfig = normalizeGatewayStatusPayload({
      running: false,
      config: { enabled: false, bindHost: '127.0.0.1', port: 7341 },
      recommendedUrl: 'http://127.0.0.1:7341',
    });
    expect(stoppedWithConfig.listenUrls).toEqual([]);
    expect(formatGatewayListenEndpoint(stoppedWithConfig)).toBe('127.0.0.1:7341');
  });
});

describe('gateway timestamp parsing & client activity formatting', () => {
  it('parses Unix ms, Unix seconds, numeric strings, and ISO strings while rejecting invalid values', () => {
    expect(parseGatewayTimestampMs(1796221996387)).toBe(1796221996387);
    expect(parseGatewayTimestampMs('1796221996387')).toBe(1796221996387);
    expect(parseGatewayTimestampMs(1796221996)).toBe(1796221996000);
    expect(parseGatewayTimestampMs('1796221996')).toBe(1796221996000);
    expect(parseGatewayTimestampMs('2026-12-07T10:00:00Z')).toBe(
      Date.parse('2026-12-07T10:00:00Z'),
    );

    expect(parseGatewayTimestampMs(0)).toBeNull();
    expect(parseGatewayTimestampMs(-100)).toBeNull();
    expect(parseGatewayTimestampMs('')).toBeNull();
    expect(parseGatewayTimestampMs('not-a-date')).toBeNull();
    expect(parseGatewayTimestampMs(null)).toBeNull();
    expect(parseGatewayTimestampMs(undefined)).toBeNull();
  });

  it('formats readable local datetimes and relative times without leaking raw timestamps', () => {
    const nowMs = 1796222000000;
    expect(formatGatewayRelativeTime(nowMs - 20_000, nowMs, true)).toBe('刚刚');
    expect(formatGatewayRelativeTime(nowMs - 20_000, nowMs, false)).toBe('just now');
    expect(formatGatewayRelativeTime(nowMs - 10 * 60_000, nowMs, true)).toBe('10 分钟前');
    expect(formatGatewayRelativeTime(nowMs - 3 * 3600_000, nowMs, true)).toBe('3 小时前');
    expect(formatGatewayRelativeTime(nowMs - 4 * 86400_000, nowMs, true)).toBe('4 天前');
    expect(formatGatewayRelativeTime('invalid', nowMs, true)).toBe('—');

    const formatted = formatGatewayDateTime(1795888179636);
    expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(formatGatewayDateTime(1795888179)).toBe(formatted);
    expect(formatGatewayDateTime('1795888179636', true)).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    );
    expect(formatGatewayDateTime('garbage')).toBeNull();
  });

  it('classifies online, idle, and offline clients accurately from Unix ms and seconds', () => {
    const nowMs = 1796658736000;
    const online = classifyGatewayClientActivity(nowMs - 90_000, nowMs - 86400_000, nowMs, true);
    expect(online.state).toBe('online');
    expect(online.label).toBe('在线');
    expect(online.relativeTime).toBe('1 分钟前');

    const idleSec = Math.floor((nowMs - 20 * 60_000) / 1000);
    const idle = classifyGatewayClientActivity(idleSec, undefined, nowMs, true);
    expect(idle.state).toBe('idle');
    expect(idle.label).toBe('空闲');
    expect(idle.relativeTime).toBe('20 分钟前');

    const offline = classifyGatewayClientActivity(
      1796221996387,
      1795888179636,
      nowMs,
      true,
    );
    expect(offline.state).toBe('offline');
    expect(offline.label).toBe('离线');
    expect(offline.relativeTime).toMatch(/天前$/);
    expect(offline.relativeTime).not.toContain('1796221996387');
  });
});

describe('GatewaySettingsModal hydration and rendering', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(1796658736000);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('hydrates running Rust nested status, config inputs, and formatted client timestamps', async () => {
    const rawRustStatus = {
      running: true,
      listenAddr: '0.0.0.0:7341',
      lastError: null,
      config: {
        enabled: true,
        bindHost: '0.0.0.0',
        port: 7341,
        publicOrigin: 'https://studio.example.com',
        hostName: 'Studio Mac',
      },
      pushConfig: {
        enabled: false,
        quietWhenFocusedSecs: 30,
        notifyBlocked: true,
        notifyPmDialog: true,
        notifyPmReply: false,
        channel: 'bark',
        barkUrl: null,
        ntfyUrl: 'https://ntfy.sh',
        ntfyTopic: null,
        webhookUrl: null,
      },
      devices: [
        {
          id: 'ios-live',
          name: 'iPhone 16',
          pairedAt: 1795888179636,
          lastSeenAt: 1796658676000, // 1 min ago -> online
        },
        {
          id: 'ios-old',
          name: 'iPad mini',
          pairedAt: 1795888179, // Unix seconds
          lastSeenAt: 1796221996387, // ~5 days ago -> offline
        },
      ],
      addresses: [
        { name: 'utun4', ip: '100.64.20.83', kind: 'tailscale', url: 'http://100.64.20.83:7341' },
      ],
      recommendedUrl: 'http://100.64.20.83:7341',
    };

    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue(
      rawRustStatus as unknown as GatewayStatusPayload,
    );

    await act(async () => {
      root.render(
        React.createElement(GatewaySettingsModal, {
          open: true,
          onClose: vi.fn(),
        }),
      );
    });

    const summary = container.querySelector('[data-testid="gateway-daemon-summary"]');
    expect(summary?.textContent).toContain('Daemon 运行中');
    expect(summary?.textContent).toContain('http://100.64.20.83:7341');
    expect(summary?.textContent).toContain('1/2 客户端在线');
    expect(summary?.textContent).not.toContain('undefined');

    // Verify form controls are hydrated from nested config
    const enableSwitch = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(enableSwitch?.getAttribute('aria-checked')).toBe('true');

    const bindSelect = container.querySelector<HTMLSelectElement>('select');
    expect(bindSelect?.value).toBe('0.0.0.0');
    expect(bindSelect?.textContent).toContain('100.64.20.83');

    const portInput = container.querySelector<HTMLInputElement>('input[type="number"]');
    expect(portInput?.value).toBe('7341');

    const publicOriginInput = container.querySelector<HTMLInputElement>('input[type="url"]');
    expect(publicOriginInput?.value).toBe('https://studio.example.com');

    const hostNameInput = container.querySelector<HTMLInputElement>('input[placeholder="MacStudio"]');
    expect(hostNameInput?.value).toBe('Studio Mac');

    // Verify client rows render human-readable timestamps and never raw 10/13-digit Unix numbers
    const liveRow = container.querySelector('[data-testid="gateway-client-row-ios-live"]');
    const oldRow = container.querySelector('[data-testid="gateway-client-row-ios-old"]');
    expect(liveRow?.textContent).toContain('在线');
    expect(liveRow?.textContent).toContain('1 分钟前');
    expect(liveRow?.textContent).toContain('配对于');
    expect(liveRow?.textContent).not.toContain('1796658676000');
    expect(liveRow?.textContent).not.toContain('1795888179636');

    expect(oldRow?.textContent).toContain('离线');
    expect(oldRow?.textContent).toContain('天前');
    expect(oldRow?.textContent).not.toContain('1796221996387');
    expect(oldRow?.textContent).not.toContain('1795888179');
  });

  it('gracefully falls back without rendering undefined:undefined when daemon is stopped or fields are missing', async () => {
    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue({
      running: false,
      devices: [],
    } as unknown as GatewayStatusPayload);

    await act(async () => {
      root.render(
        React.createElement(GatewaySettingsModal, {
          open: true,
          onClose: vi.fn(),
        }),
      );
    });

    const summary = container.querySelector('[data-testid="gateway-daemon-summary"]');
    expect(summary?.textContent).toContain('Daemon 未运行');
    expect(summary?.textContent).not.toContain('undefined');
    expect(container.textContent).not.toContain('undefined:undefined');
  });
});
