import type {
  GatewayStatusPayload,
  NetworkInterfaceInfo,
  PairCodeInfo,
  PairedDeviceInfo,
  PushChannelKind,
  PushConfig,
} from './types';

type AnyRecord = Record<string, unknown>;

export const DEFAULT_PUSH_CONFIG: PushConfig = {
  enabled: false,
  quietWhenFocusedSecs: 60,
  notifyBlocked: true,
  notifyPmDialog: true,
  notifyPmReply: false,
  channel: 'bark',
  barkUrl: null,
  ntfyUrl: 'https://ntfy.sh',
  ntfyTopic: null,
  webhookUrl: null,
};

function asRecord(value: unknown): AnyRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as AnyRecord;
}

function pickCleanString(...candidates: unknown[]): string | null {
  for (const cand of candidates) {
    if (typeof cand !== 'string') continue;
    const trimmed = cand.trim();
    if (!trimmed) continue;
    const low = trimmed.toLowerCase();
    if (low === 'undefined' || low === 'null' || low === 'nan') continue;
    return trimmed;
  }
  return null;
}

function pickBool(...candidates: unknown[]): boolean | null {
  for (const cand of candidates) {
    if (typeof cand === 'boolean') return cand;
  }
  return null;
}

export function isValidGatewayPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parsePortValue(value: unknown): number | null {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 1 && value <= 65535) {
      return value;
    }
    return null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
  }
  return null;
}

function extractHostAndPortFromEndpoint(raw: string | null): {
  host: string | null;
  port: number | null;
} {
  if (!raw) return { host: null, port: null };
  const trimmed = raw.trim();
  if (!trimmed) return { host: null, port: null };

  // Full URL with scheme (e.g., http://100.64.20.83:7341 or http://[::1]:7341)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').trim();
      const host = pickCleanString(rawHost);
      const port = parsePortValue(parsed.port);
      return { host, port };
    } catch {
      return { host: null, port: null };
    }
  }

  // Bracketed IPv6 host:port (e.g., [::1]:7341)
  const ipv6Match = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (ipv6Match) {
    return {
      host: pickCleanString(ipv6Match[1]),
      port: parsePortValue(ipv6Match[2]),
    };
  }

  // Standard IPv4/hostname:port (e.g., 0.0.0.0:7341)
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > 0 && trimmed.indexOf(':') === lastColon) {
    const hostPart = trimmed.slice(0, lastColon);
    const portPart = trimmed.slice(lastColon + 1);
    const port = parsePortValue(portPart);
    if (port !== null) {
      return { host: pickCleanString(hostPart), port };
    }
  }

  return { host: null, port: null };
}

function isSafeEndpointString(value: string): boolean {
  const low = value.toLowerCase();
  if (!value.trim()) return false;
  if (low.includes('undefined') || low.includes('nan')) return false;
  if (low === 'null' || low.startsWith('null:') || low.endsWith(':null')) return false;
  return true;
}

export function formatGatewayHostPort(
  host: string | null | undefined,
  port: number | null | undefined,
): string | null {
  const cleanHost = pickCleanString(host);
  const cleanPort = parsePortValue(port);
  if (!cleanHost || cleanPort === null) {
    return null;
  }
  const formattedHost =
    cleanHost.includes(':') && !cleanHost.startsWith('[') ? `[${cleanHost}]` : cleanHost;
  return `${formattedHost}:${cleanPort}`;
}

export function formatGatewayListenEndpoint(
  status: GatewayStatusPayload | null | undefined,
): string | null {
  if (!status) return null;

  if (status.running) {
    const urls = Array.isArray(status.listenUrls) ? status.listenUrls : [];
    for (const candidate of urls) {
      if (typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (trimmed && isSafeEndpointString(trimmed)) {
          return trimmed;
        }
      }
    }
    const listenAddr = pickCleanString(status.listenAddr);
    if (listenAddr && isSafeEndpointString(listenAddr)) {
      return listenAddr;
    }
  }

  return formatGatewayHostPort(status.bindHost, status.port);
}

function normalizePushChannel(value: unknown): PushChannelKind {
  if (value === 'bark' || value === 'ntfy' || value === 'webhook') {
    return value;
  }
  return 'bark';
}

function normalizePushConfig(raw: unknown): PushConfig {
  const obj = asRecord(raw);
  if (!obj) {
    return { ...DEFAULT_PUSH_CONFIG };
  }

  const quietRaw = obj.quietWhenFocusedSecs ?? obj.quiet_when_focused_secs;
  const quietSecs =
    typeof quietRaw === 'number' && Number.isFinite(quietRaw) && quietRaw >= 0
      ? quietRaw
      : DEFAULT_PUSH_CONFIG.quietWhenFocusedSecs;

  const barkConfigured = pickBool(obj.barkConfigured, obj.bark_configured);
  const webhookConfigured = pickBool(obj.webhookConfigured, obj.webhook_configured);

  return {
    enabled: pickBool(obj.enabled) ?? DEFAULT_PUSH_CONFIG.enabled,
    quietWhenFocusedSecs: quietSecs,
    notifyBlocked:
      pickBool(obj.notifyBlocked, obj.notify_blocked) ?? DEFAULT_PUSH_CONFIG.notifyBlocked,
    notifyPmDialog:
      pickBool(obj.notifyPmDialog, obj.notify_pm_dialog) ?? DEFAULT_PUSH_CONFIG.notifyPmDialog,
    notifyPmReply:
      pickBool(obj.notifyPmReply, obj.notify_pm_reply) ?? DEFAULT_PUSH_CONFIG.notifyPmReply,
    channel: normalizePushChannel(obj.channel),
    barkUrl: pickCleanString(obj.barkUrl, obj.bark_url),
    ...(barkConfigured !== null ? { barkConfigured } : {}),
    ntfyUrl: pickCleanString(obj.ntfyUrl, obj.ntfy_url) ?? DEFAULT_PUSH_CONFIG.ntfyUrl,
    ntfyTopic: pickCleanString(obj.ntfyTopic, obj.ntfy_topic),
    webhookUrl: pickCleanString(obj.webhookUrl, obj.webhook_url),
    ...(webhookConfigured !== null ? { webhookConfigured } : {}),
  };
}

function normalizeInterfaces(rawList: unknown): NetworkInterfaceInfo[] {
  if (!Array.isArray(rawList)) return [];
  const out: NetworkInterfaceInfo[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const ip = pickCleanString(rec.ip);
    if (!ip) continue;
    const name = pickCleanString(rec.name) ?? ip;
    const kind = pickCleanString(rec.kind) ?? 'other';
    out.push({ name, ip, kind });
  }
  return out;
}

function normalizeDeviceTimestamp(value: unknown): string | number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  return '';
}

function normalizeDevices(rawList: unknown): PairedDeviceInfo[] {
  if (!Array.isArray(rawList)) return [];
  const out: PairedDeviceInfo[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = pickCleanString(rec.id, rec.deviceId, rec.device_id);
    if (!id) continue;
    const name = pickCleanString(rec.name, rec.deviceName, rec.device_name) ?? id;
    const pairedAt = normalizeDeviceTimestamp(rec.pairedAt ?? rec.paired_at);
    const lastSeenAt = normalizeDeviceTimestamp(rec.lastSeenAt ?? rec.last_seen_at);
    out.push({ id, name, pairedAt, lastSeenAt });
  }
  return out;
}

function normalizePairCode(raw: unknown): PairCodeInfo | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const code = pickCleanString(rec.code);
  const uri = pickCleanString(rec.uri);
  const expRaw = rec.expiresAtMs ?? rec.expires_at_ms;
  const expiresAtMs =
    typeof expRaw === 'number' && Number.isFinite(expRaw) ? expRaw : Number(expRaw);
  if (!code || !uri || !Number.isFinite(expiresAtMs)) {
    return null;
  }
  return { code, uri, expiresAtMs };
}

/**
 * Normalizes gateway status payloads from Rust Tauri commands (nested `config`, `addresses`,
 * `listenAddr`, `recommendedUrl`, numeric epoch ms device timestamps), snake_case payloads,
 * flat frontend payloads, or partial/malformed objects into a canonical `GatewayStatusPayload`.
 */
export function normalizeGatewayStatusPayload(raw: unknown): GatewayStatusPayload {
  const obj = asRecord(raw) ?? {};
  const cfg = asRecord(obj.config);

  const running = pickBool(obj.running) ?? false;
  const enabled = pickBool(obj.enabled, cfg?.enabled) ?? running;

  const listenAddr = pickCleanString(obj.listenAddr, obj.listen_addr);
  const recommendedUrl = pickCleanString(obj.recommendedUrl, obj.recommended_url);
  const lastError = pickCleanString(obj.lastError, obj.last_error);

  const fromListenAddr = extractHostAndPortFromEndpoint(listenAddr);
  const fromRecommended = extractHostAndPortFromEndpoint(recommendedUrl);

  const bindHost =
    pickCleanString(
      obj.bindHost,
      obj.bind_host,
      cfg?.bindHost,
      cfg?.bind_host,
      fromListenAddr.host,
    ) ?? '';

  const port =
    parsePortValue(obj.port) ??
    parsePortValue(cfg?.port) ??
    fromListenAddr.port ??
    fromRecommended.port ??
    0;

  const publicOrigin = pickCleanString(
    obj.publicOrigin,
    obj.public_origin,
    cfg?.publicOrigin,
    cfg?.public_origin,
  );

  const hostName =
    pickCleanString(obj.hostName, obj.host_name, cfg?.hostName, cfg?.host_name) ?? '';

  const interfaces = normalizeInterfaces(obj.interfaces ?? obj.addresses);
  const devices = normalizeDevices(obj.devices);
  const activePairCode = normalizePairCode(obj.activePairCode ?? obj.active_pair_code);
  const pushConfig = normalizePushConfig(obj.pushConfig ?? obj.push_config);

  const rawListenUrls = obj.listenUrls ?? obj.listen_urls;
  let listenUrls: string[] = [];
  if (Array.isArray(rawListenUrls)) {
    const seen = new Set<string>();
    for (const u of rawListenUrls) {
      if (typeof u !== 'string') continue;
      const trimmed = u.trim();
      if (!trimmed || !isSafeEndpointString(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      listenUrls.push(trimmed);
    }
  } else if (running) {
    const seen = new Set<string>();
    const pushUrl = (candidate: string | null) => {
      if (!candidate) return;
      const trimmed = candidate.trim();
      if (!trimmed || !isSafeEndpointString(trimmed) || seen.has(trimmed)) return;
      seen.add(trimmed);
      listenUrls.push(trimmed);
    };
    pushUrl(recommendedUrl);
    pushUrl(publicOrigin);
    if (listenAddr) {
      const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(listenAddr)
        ? listenAddr
        : `http://${listenAddr}`;
      if (listenUrls.length === 0) {
        pushUrl(withScheme);
      }
    }
    if (listenUrls.length === 0) {
      const hp = formatGatewayHostPort(bindHost, port);
      if (hp) {
        pushUrl(`http://${hp}`);
      }
    }
  }

  return {
    running,
    enabled,
    bindHost,
    port,
    listenAddr,
    lastError,
    listenUrls,
    publicOrigin,
    hostName,
    interfaces,
    activePairCode,
    devices,
    pushConfig,
  };
}

/**
 * Parses Unix milliseconds, Unix seconds, numeric strings, or ISO 8601 date strings into
 * Unix epoch milliseconds. Returns `null` for missing, zero, negative, or invalid inputs.
 */
export function parseGatewayTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Unix seconds (< 1e11, up to year ~5138) vs milliseconds (>= 1e11)
    const ms = value < 1e11 ? Math.round(value * 1000) : Math.round(value);
    return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return parseGatewayTimestampMs(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
}

export function formatGatewayDateTime(
  value: unknown,
  includeSeconds: boolean = false,
): string | null {
  const ms = parseGatewayTimestampMs(value);
  if (ms === null) return null;
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const base = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return includeSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

export function formatGatewayRelativeTime(
  value: unknown,
  nowMs: number,
  zh: boolean,
): string {
  const parsed = parseGatewayTimestampMs(value);
  if (parsed === null) {
    return '—';
  }
  const ageMs = Math.max(0, nowMs - parsed);
  const secs = Math.floor(ageMs / 1000);
  if (secs < 60) {
    return zh ? '刚刚' : 'just now';
  }
  if (secs < 3600) {
    const mins = Math.floor(secs / 60);
    return zh ? `${mins} 分钟前` : `${mins}m ago`;
  }
  if (secs < 86400) {
    const hrs = Math.floor(secs / 3600);
    return zh ? `${hrs} 小时前` : `${hrs}h ago`;
  }
  const days = Math.floor(secs / 86400);
  return zh ? `${days} 天前` : `${days}d ago`;
}

export interface GatewayClientActivity {
  state: 'online' | 'idle' | 'offline';
  label: string;
  dotColor: string;
  badgeBg: string;
  textColor: string;
  relativeTime: string;
  fullDateTime: string | null;
}

export function classifyGatewayClientActivity(
  lastSeenAt: unknown,
  pairedAt: unknown,
  nowMs: number,
  zh: boolean,
): GatewayClientActivity {
  const parsed = parseGatewayTimestampMs(lastSeenAt) ?? parseGatewayTimestampMs(pairedAt);
  if (parsed === null) {
    return {
      state: 'offline',
      label: zh ? '离线' : 'Offline',
      dotColor: 'var(--dim)',
      badgeBg: 'var(--raised)',
      textColor: 'var(--dim)',
      relativeTime: '—',
      fullDateTime: null,
    };
  }

  const ageMs = Math.max(0, nowMs - parsed);
  const relativeTime = formatGatewayRelativeTime(parsed, nowMs, zh);
  const fullDateTime = formatGatewayDateTime(parsed, true);

  if (ageMs <= 5 * 60 * 1000) {
    return {
      state: 'online',
      label: zh ? '在线' : 'Online',
      dotColor: 'var(--working)',
      badgeBg: 'color-mix(in srgb, var(--working) 15%, transparent)',
      textColor: 'var(--working)',
      relativeTime,
      fullDateTime,
    };
  }
  if (ageMs <= 60 * 60 * 1000) {
    return {
      state: 'idle',
      label: zh ? '空闲' : 'Idle',
      dotColor: 'var(--blocked)',
      badgeBg: 'color-mix(in srgb, var(--blocked) 16%, transparent)',
      textColor: 'var(--blocked)',
      relativeTime,
      fullDateTime,
    };
  }
  return {
    state: 'offline',
    label: zh ? '离线' : 'Offline',
    dotColor: 'var(--dim)',
    badgeBg: 'var(--raised)',
    textColor: 'var(--dim)',
    relativeTime,
    fullDateTime,
  };
}
