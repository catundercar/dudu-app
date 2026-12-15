import { MobileCache } from './MobileCache';
import { invoke } from '@tauri-apps/api/core';
import {
  consumeWebPairParamsFromLocation,
  gatewayTransportFetch,
  getWebGatewayOriginFallback,
  MAX_ATTACHMENT_UPLOAD_BYTES,
  normalizeGatewayUrl as remoteNormalizeGatewayUrl,
  normalizeHcTerminalTarget,
  validateAndNormalizeGatewayUrl,
  type GatewayUrlValidationErrorCode,
  type GatewayUrlValidationResult,
  type UpdateRemoteHostPatch,
  type UploadBrowserFileOptions,
} from '../../bridge/remote';
import tauriBridge from '../../bridge/tauri';
import type { CSSProperties } from 'react';
import type { PmRecord, StagedAttachment, TaskRecord } from '../../bridge/types';
import {
  fileName,
  isImagePath,
  type Lang,
  type LiveStatus,
  projectDisplayName,
  type SidebarPmRow,
} from '../../domain';

export {
  consumeWebPairParamsFromLocation,
  getWebGatewayOriginFallback,
  validateAndNormalizeGatewayUrl,
  type GatewayUrlValidationErrorCode,
  type GatewayUrlValidationResult,
  type UpdateRemoteHostPatch,
  type UploadBrowserFileOptions,
};

/**
 * Strips `<machine>/` namespace prefixes and leading `pm-` cleanly so `pmProjectQuery`
 * and `pmExec` always send the un-namespaced project slug alongside `pm.machine`.
 */
export function resolveMobilePmSlug(pm: Partial<PmRecord> | null | undefined): string {
  if (!pm) return '';
  const machine = String(pm.machine ?? '').trim();
  const stripMachineAndPm = (val?: string | null): string => {
    let s = String(val ?? '').trim();
    if (!s) return '';
    if (machine && s.startsWith(`${machine}/`)) {
      s = s.slice(machine.length + 1);
    } else if (s.includes('/')) {
      s = s.split('/').pop() || s;
    }
    return s.replace(/^pm-/, '').trim();
  };

  const fromSlug = stripMachineAndPm(pm.slug);
  if (fromSlug) return fromSlug;
  const fromProject = stripMachineAndPm(pm.project);
  if (fromProject) return fromProject;
  const fromSource = stripMachineAndPm(pm.sourceName);
  if (fromSource) return fromSource;
  const fromName = stripMachineAndPm(pm.name);
  if (fromName) return fromName;

  const repoLeaf = String(pm.repo ?? '')
    .trim()
    .replace(/\/+$/, '')
    .split(/[\\/]/)
    .pop();
  return repoLeaf || '';
}

export function resolveMobilePmDisplayName(pm: Partial<PmRecord> | null | undefined): string {
  if (!pm) return '';
  return projectDisplayName(pm) || resolveMobilePmSlug(pm);
}

/**
 * Strips `<machine>/` namespace prefixes from a task ID (`vps/orbit-12` -> `orbit-12`)
 * so `pmProjectQuery('log' | 'session' | 'change' | 'tasks', ...)` passes the raw task ID.
 */
export function resolveMobileSourceTaskId(
  task: Partial<TaskRecord> | null | undefined,
  fallbackId: string = '',
  fallbackMachine?: string | null,
): string {
  const explicitSource = String(task?.sourceId ?? '').trim();
  if (explicitSource) {
    return explicitSource;
  }
  let raw = String(task?.id || fallbackId || '').trim();
  if (!raw) return '';
  const machine = String(task?.machine || fallbackMachine || '').trim();
  if (machine && raw.startsWith(`${machine}/`)) {
    raw = raw.slice(machine.length + 1);
  } else if (raw.includes('/')) {
    raw = raw.split('/').pop() || raw;
  }
  return raw;
}

/**
 * Qualifies an `hc` terminal address (`t7` / `hc:t7` -> `vps/t7`) while guaranteeing
 * duplicate prefixes (`vps/vps/t7`) never occur.
 */
export function qualifyMobileTerminalAddress(
  machine: string | null | undefined,
  rawAddr: string | null | undefined,
): string {
  return normalizeHcTerminalTarget(String(rawAddr ?? ''), machine);
}

export type MobileProjectDotState =
  | 'blocked'
  | 'warn'
  | 'working'
  | 'unread'
  | 'done'
  | 'idle'
  | 'unknown'
  | 'offline';

export interface MobileProjectDotOptions {
  waitingOverride?: number;
  forceWorking?: boolean;
  statusOverride?: LiveStatus;
  hasUnreadReply?: boolean;
}

/**
 * Resolves the unified semantic status of a project dot across `MobileHomeView` and
 * `MobileConversationView`, aligning with Herdr desktop `pm-list` & `dudu-app` Desktop:
 * - `blocked`: pending user decision or PM CLI prompt
 * - `warn`: context window over compaction threshold
 * - `working`: PM actively generating / sending (pulsing green dot with soft halo)
 * - `unread`: PM online idle/done with an unread PM reply (softly breathing amber/yellow dot)
 * - `done`: PM live and just finished replying (static solid green dot, never muted grey)
 * - `idle`: PM live and online waiting for next turn (hollow green ring, clearly online)
 * - `unknown`: live terminal reporting no status word (solid grey ring)
 * - `offline`: PM process not running (dashed grey ring)
 *
 * Aligns with desktop `Sidebar` (`pmLiveStatus`): active worker threads do NOT promote
 * an `idle` or `unknown` PM into `working` — the PM dot strictly reflects the PM's own state.
 */
export function getMobileProjectDotState(
  row: SidebarPmRow | null | undefined,
  opts?: MobileProjectDotOptions,
): MobileProjectDotState {
  const effectiveStatus: LiveStatus | undefined = opts?.statusOverride ?? row?.status;
  const effectiveWaiting =
    opts?.waitingOverride !== undefined ? opts.waitingOverride : row?.waiting ?? 0;

  if (effectiveWaiting > 0 || effectiveStatus === 'blocked') {
    return 'blocked';
  }
  if (effectiveStatus === 'offline' && !opts?.forceWorking) {
    return 'offline';
  }
  if (row?.contextLevel === 'over') {
    return 'warn';
  }
  if (effectiveStatus === 'working' || Boolean(opts?.forceWorking)) {
    return 'working';
  }
  if ((effectiveStatus === 'done' || effectiveStatus === 'idle') && Boolean(opts?.hasUnreadReply)) {
    return 'unread';
  }
  if (effectiveStatus === 'done') {
    return 'done';
  }
  if (effectiveStatus === 'idle') {
    return 'idle';
  }
  if (effectiveStatus === 'offline') {
    return 'offline';
  }
  return 'unknown';
}

/**
 * Returns the CSS animation class for a mobile project status dot so `working`
 * pulses gently like desktop `StatusDot`, `unread` breathes softly with an amber
 * halo, while `done` / `idle` / `blocked` / `warn` / `offline` stay calm and static.
 */
export function getMobileProjectDotClassName(state: MobileProjectDotState): string {
  if (state === 'working') return 'm-dot-working';
  if (state === 'unread') return 'pm-unread-dot-breathe';
  return '';
}

/**
 * Computes the unified 7px status dot style for both `MobileHomeView` project rows
 * and `MobileConversationView`'s top project pill so outer list & inner header stay 100% in sync.
 */
export function getMobileProjectDotStyle(
  row: SidebarPmRow | null | undefined,
  opts?: MobileProjectDotOptions,
): CSSProperties {
  return getMobileDotStyle(getMobileProjectDotState(row, opts));
}

export function getMobileDotStyle(state: MobileProjectDotState): CSSProperties {
  if (state === 'offline') {
    return {
      width: 7,
      height: 7,
      borderRadius: 'var(--radius-pill)',
      backgroundColor: 'transparent',
      border: '1.5px dashed var(--m-ink-3)',
      flexShrink: 0,
    };
  }
  if (state === 'idle') {
    return {
      width: 7,
      height: 7,
      borderRadius: 'var(--radius-pill)',
      backgroundColor: 'transparent',
      border: '1.5px solid var(--m-dot-work)',
      flexShrink: 0,
    };
  }
  if (state === 'unknown') {
    return {
      width: 7,
      height: 7,
      borderRadius: 'var(--radius-pill)',
      backgroundColor: 'transparent',
      border: '1.5px solid var(--m-ink-3)',
      flexShrink: 0,
    };
  }
  if (state === 'working') {
    return {
      width: 7,
      height: 7,
      borderRadius: 'var(--radius-pill)',
      backgroundColor: 'var(--m-dot-work)',
      boxShadow: '0 0 0 3px var(--status-working-bg)',
      flexShrink: 0,
    };
  }
  const bg =
    state === 'blocked'
      ? 'var(--m-dot-wait)'
      : state === 'warn'
        ? 'var(--m-dot-warn)'
        : state === 'unread'
          ? 'var(--m-dot-unread, var(--ansi3))'
          : 'var(--m-dot-work)';
  return {
    width: 7,
    height: 7,
    borderRadius: 'var(--radius-pill)',
    backgroundColor: bg,
    flexShrink: 0,
  };
}

export type MobileConnectionStatus =
  | 'connected'
  | 'reconnecting'
  | 'polling'
  | 'offline'
  | 'unauthorized'
  | 'unpaired';

export function isHostReachable(status: MobileConnectionStatus): boolean {
  return status === 'connected' || status === 'polling';
}

export interface RemoteHostRecord {
  id: string;
  name: string;
  url: string;
  deviceName?: string;
  online?: boolean;
  status?: MobileConnectionStatus;
  pairedAt?: number | string;
  lastSeenAt?: number | string;
}

export interface DiscoveredGatewayHost {
  id: string;
  name: string;
  mdnsHost: string;
  url: string;
  displayAddress: string;
  port: number;
  paired?: boolean;
  source: 'bonjour' | 'subnet';
}

export interface PairGatewayInput {
  url: string;
  altUrl?: string;
  code: string;
  deviceName?: string;
  name?: string;
}

export type ParsedDuduDeepLink =
  | {
      kind: 'pair';
      url: string;
      altUrl?: string;
      code: string;
      name?: string;
      deviceName?: string;
    }
  | {
      kind: 'navigate';
      project: string;
      threadId?: string | null;
      machine?: string | null;
      questionKey?: string | null;
    };

export interface ConnectionStatusDetail {
  status: MobileConnectionStatus;
  error?: string;
  hostId?: string | null;
}

export type ConnectionStatusListener = (
  status: MobileConnectionStatus,
  detail?: ConnectionStatusDetail,
) => void;

/**
 * Extended remote-gateway methods concurrently added onto `tauriBridge` by `feat/remote-bridge`.
 * Accessed via safe runtime duck-typing with clean local fallbacks for standalone tests & previews.
 */
export interface ExtendedMobileBridge {
  pairWithGateway?: (...args: unknown[]) => Promise<unknown>;
  listRemoteHosts?: () => Promise<unknown[]> | unknown[];
  getActiveHostId?: () => Promise<string | null | undefined> | string | null | undefined;
  setActiveHostId?: (hostId: string | null) => Promise<unknown> | unknown;
  updateRemoteHost?: (hostId: string, patch: UpdateRemoteHostPatch) => Promise<unknown> | unknown;
  removeRemoteHost?: (hostId: string) => Promise<unknown> | unknown;
  revokeRemoteHostToken?: (
    hostOrId: string,
    timeoutMs?: number,
  ) => Promise<{ remoteRevoked: boolean; reason: string } | void>;
  uploadBrowserFile?: (
    file: File,
    opts?: UploadBrowserFileOptions,
  ) => Promise<unknown>;
  getConnectionStatus?: () => Promise<unknown> | unknown;
  onConnectionStatusChange?: (
    handler: (payload: unknown) => void,
  ) => Promise<(() => void) | void> | (() => void) | void;
  parseDuduDeepLink?: (raw: string) => unknown;
}

const HOSTS_STORAGE_KEY = 'dudu.mobile.hosts';
const ACTIVE_HOST_STORAGE_KEY = 'dudu.mobile.activeHostId';

const memoryFallbackStore = new Map<string, string>();
const localStatusListeners = new Set<ConnectionStatusListener>();
let localConnectionStatus: MobileConnectionStatus | null = null;
let previewGeneration = 0;
const uploadedBlobPreviewUrls = new MobileCache<string, string>(20, url => URL.revokeObjectURL(url));

function readStorageItem(key: string): string | null {
  try {
    if (
      typeof globalThis !== 'undefined' &&
      typeof (globalThis as { localStorage?: Storage }).localStorage?.getItem === 'function'
    ) {
      return (globalThis as { localStorage: Storage }).localStorage.getItem(key);
    }
  } catch {
    /* ignore */
  }
  return memoryFallbackStore.get(key) ?? null;
}

function writeStorageItem(key: string, value: string | null): void {
  try {
    if (
      typeof globalThis !== 'undefined' &&
      typeof (globalThis as { localStorage?: Storage }).localStorage?.setItem === 'function'
    ) {
      const ls = (globalThis as { localStorage: Storage }).localStorage;
      if (value === null) ls.removeItem(key);
      else ls.setItem(key, value);
    }
  } catch {
    /* ignore */
  }
  if (value === null) memoryFallbackStore.delete(key);
  else memoryFallbackStore.set(key, value);
}

function getExtendedBridge(): ExtendedMobileBridge {
  return tauriBridge as unknown as ExtendedMobileBridge;
}

function emitLocalConnectionStatus(
  status: MobileConnectionStatus,
  detail?: Omit<ConnectionStatusDetail, 'status'>,
): void {
  localConnectionStatus = status;
  const fullDetail: ConnectionStatusDetail = { status, ...detail };
  for (const listener of localStatusListeners) {
    try {
      listener(status, fullDetail);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function normalizeGatewayUrl(rawUrl: string): string {
  return remoteNormalizeGatewayUrl(rawUrl);
}

export function cleanPairingCode(rawCode: string): string {
  return String(rawCode ?? '').replace(/[^0-9]/g, '').slice(0, 8);
}

export function formatPairingCodeInput(rawCode: string): string {
  const digits = cleanPairingCode(rawCode);
  if (digits.length <= 4) return digits;
  return `${digits.slice(0, 4)} ${digits.slice(4, 8)}`;
}

export function inferHostDisplayName(url: string, explicitName?: string): string {
  const cleanName = String(explicitName ?? '').trim();
  if (cleanName) return cleanName;
  try {
    const parsed = new URL(normalizeGatewayUrl(url));
    const host = parsed.hostname;
    if (host.endsWith('.ts.net')) {
      return host.split('.')[0] || host;
    }
    return parsed.port ? `${host}:${parsed.port}` : host;
  } catch {
    return url.replace(/^https?:\/\//i, '').split('/')[0] || 'Remote Host';
  }
}

export function formatGatewayUrlValidationError(
  code: GatewayUrlValidationErrorCode,
  lang: Lang = 'zh',
): string {
  const zh = lang === 'zh';
  switch (code) {
    case 'empty':
      return zh ? '请输入主机地址或 IP' : 'Enter a gateway address or IP.';
    case 'invalid_scheme':
      return zh ? '协议仅支持 http:// 或 https://' : 'Only http:// and https:// URLs are supported.';
    case 'invalid_port':
      return zh ? '端口号必须在 1–65535 之间' : 'Port must be a number between 1 and 65535.';
    case 'invalid_host':
    default:
      return zh
        ? '主机地址格式无效（示例：100.64.2.10 或 http://192.168.1.8:7341）'
        : 'Invalid host or IP address (e.g. 100.64.2.10 or http://192.168.1.8:7341).';
  }
}

export function classifyPairingError(err: unknown, lang: Lang = 'zh'): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const low = raw.toLowerCase();
  const zh = lang === 'zh';

  if (
    low.includes('locked') ||
    low.includes('too many') ||
    low.includes('too_many') ||
    low.includes('rate limit') ||
    low.includes('rate_limit') ||
    low.includes('brute') ||
    /\b(?:423|429)\b/.test(low) ||
    raw.includes('防爆破') ||
    raw.includes('锁定')
  ) {
    return zh
      ? '防爆破锁定：尝试次数过多，请稍候或在主机端重新生成配对码'
      : 'Temporarily locked after too many attempts. Wait or regenerate code on host.';
  }

  if (
    low.includes('expired') ||
    /\b410\b/.test(low) ||
    raw.includes('过期')
  ) {
    return zh
      ? '配对码已过期，请在主机终端重新运行配对命令'
      : 'Pairing code has expired. Generate a fresh code on your host.';
  }

  if (
    low.includes('invalid') ||
    low.includes('wrong') ||
    low.includes('mismatch') ||
    low.includes('unauthorized') ||
    /\b(?:401|403)\b/.test(low) ||
    raw.includes('配对码错误')
  ) {
    return zh
      ? '配对码错误，请核对主机显示的 8 位数字'
      : 'Invalid pairing code. Check the 8-digit code shown on your host.';
  }

  if (
    low.includes('load failed') ||
    low.includes('failed to fetch') ||
    low.includes('network request failed') ||
    low.includes('network') ||
    low.includes('unreachable') ||
    low.includes('econnrefused') ||
    low.includes('timeout') ||
    low.includes('timed out')
  ) {
    return zh
      ? '无法连接该主机地址（若手机未开启 Tailscale，请在上方「局域网自动发现」点选主机或确认在同一 Wi-Fi）'
      : 'Could not reach host gateway. Select your host from LAN Discovery above or enable Tailscale.';
  }

  return raw.trim() || (zh ? '配对连接失败，请重试' : 'Pairing failed. Please try again.');
}

function normalizeStatusValue(raw: unknown): MobileConnectionStatus | null {
  if (!raw) return null;
  const str =
    typeof raw === 'string'
      ? raw.trim().toLowerCase()
      : typeof raw === 'object' && raw !== null && 'status' in raw
        ? String((raw as { status?: unknown }).status ?? '').trim().toLowerCase()
        : '';
  if (str === 'connected' || str === 'online' || str === 'ok') return 'connected';
  if (str === 'polling') return 'polling';
  if (str === 'reconnecting' || str === 'connecting') return 'reconnecting';
  if (str === 'offline' || str === 'disconnected' || str === 'error' || str === 'unreachable') {
    return 'offline';
  }
  if (str === 'unauthorized' || str === 'auth_failed' || str === 'unauthenticated' || str === '401') {
    return 'unauthorized';
  }
  if (str === 'unpaired' || str === 'none') return 'unpaired';
  return null;
}

function normalizeRemoteHost(raw: unknown, fallbackUrl = '', fallbackName = ''): RemoteHostRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawHost =
    obj.host && typeof obj.host === 'object' ? (obj.host as Record<string, unknown>) : obj;

  const url = normalizeGatewayUrl(
    String(
      rawHost.url ??
        rawHost.baseUrl ??
        rawHost.gatewayUrl ??
        rawHost.address ??
        fallbackUrl,
    ),
  );
  const id = String(rawHost.id ?? rawHost.hostId ?? url).trim();
  if (!id && !url) return null;

  const name = inferHostDisplayName(
    url || id,
    String(rawHost.name ?? rawHost.label ?? rawHost.hostName ?? fallbackName),
  );
  const status = normalizeStatusValue(rawHost.status);
  const online =
    typeof rawHost.online === 'boolean'
      ? rawHost.online
      : status
        ? status === 'connected'
        : true;

  return {
    id: id || url,
    name,
    url: url || id,
    ...(rawHost.deviceName ? { deviceName: String(rawHost.deviceName) } : {}),
    online,
    ...(status ? { status } : {}),
    ...(rawHost.pairedAt !== undefined ? { pairedAt: rawHost.pairedAt as number | string } : {}),
    ...(rawHost.lastSeenAt !== undefined ? { lastSeenAt: rawHost.lastSeenAt as number | string } : {}),
  };
}

function readFallbackHosts(): RemoteHostRecord[] {
  const raw = readStorageItem(HOSTS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => normalizeRemoteHost(item))
      .filter((item): item is RemoteHostRecord => Boolean(item));
  } catch {
    return [];
  }
}

function writeFallbackHosts(hosts: RemoteHostRecord[]): void {
  writeStorageItem(HOSTS_STORAGE_KEY, JSON.stringify(hosts));
}

function normalizeDeepLinkObject(raw: unknown): ParsedDuduDeepLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const kindRaw = String(obj.kind ?? obj.type ?? obj.action ?? '').toLowerCase();

  if (kindRaw === 'pair' || ('code' in obj && ('url' in obj || 'gatewayUrl' in obj || 'host' in obj))) {
    const url = normalizeGatewayUrl(String(obj.url ?? obj.gatewayUrl ?? obj.host ?? ''));
    const altUrl = normalizeGatewayUrl(String(obj.altUrl ?? obj.alt ?? obj.lan ?? ''));
    const code = cleanPairingCode(String(obj.code ?? ''));
    if (!url && !code) return null;
    const name = String(obj.name ?? obj.hostName ?? obj.label ?? '').trim();
    const deviceName = String(obj.deviceName ?? obj.device ?? '').trim();
    return {
      kind: 'pair',
      url,
      ...(altUrl && altUrl !== url ? { altUrl } : {}),
      code,
      ...(name ? { name } : {}),
      ...(deviceName ? { deviceName } : {}),
    };
  }

  if (
    kindRaw === 'navigate' ||
    kindRaw === 'open' ||
    kindRaw === 'project' ||
    kindRaw === 'thread' ||
    'project' in obj
  ) {
    const project = String(obj.project ?? obj.pm ?? obj.slug ?? '').trim();
    if (!project) return null;
    const threadId = String(obj.threadId ?? obj.thread ?? obj.task ?? '').trim() || null;
    const machine = String(obj.machine ?? obj.hostId ?? '').trim() || null;
    const questionKey = String(obj.questionKey ?? obj.question ?? '').trim() || null;
    return {
      kind: 'navigate',
      project,
      threadId,
      machine,
      questionKey,
    };
  }

  return null;
}

export function parseDuduDeepLinkLocal(rawInput: string): ParsedDuduDeepLink | null {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) return null;

  // Extract embedded `dudu://...` link if pasted inside a multi-word message
  const embeddedMatch = /dudu:\/\/[^\s"'<>]+/i.exec(trimmed);
  const candidate = embeddedMatch ? embeddedMatch[0] : trimmed;

  // Handle `?pair=...` or `#pair=...` query/hash wrappers from web URLs
  if (candidate.startsWith('?') || candidate.startsWith('#')) {
    const cleanQuery = candidate.replace(/^[?#]+/, '');
    const params = new URLSearchParams(cleanQuery);
    const nestedPair = params.get('pair') || params.get('dudu');
    if (nestedPair && (nestedPair.includes('://') || nestedPair.includes('url='))) {
      const nested = parseDuduDeepLinkLocal(nestedPair);
      if (nested) return nested;
    }
    const qCode = params.get('code') || params.get('pin') || params.get('pair') || '';
    const qUrl =
      params.get('url') ||
      params.get('gateway') ||
      params.get('host') ||
      (qCode ? getWebGatewayOriginFallback() : '');
    if (qUrl || qCode) {
      const name = params.get('name') || params.get('label') || undefined;
      return {
        kind: 'pair',
        url: normalizeGatewayUrl(qUrl),
        code: cleanPairingCode(qCode),
        ...(name ? { name } : {}),
      };
    }
    const qProject = params.get('project') || params.get('pm');
    if (qProject) {
      return {
        kind: 'navigate',
        project: qProject,
        threadId: params.get('threadId') || params.get('thread') || params.get('task') || null,
        machine: params.get('machine') || null,
        questionKey: params.get('question') || null,
      };
    }
  }

  try {
    // Normalize `dudu://` to `http://dudu.local/` so standard URL parser handles host + path + query uniformly
    let normalizedForUrl = candidate;
    let duduHostSegment = '';
    if (/^dudu:\/\//i.test(candidate)) {
      const afterScheme = candidate.slice('dudu://'.length).replace(/^\/+/, '');
      const slashIdx = afterScheme.search(/[/?#]/);
      duduHostSegment = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
      const remainder = slashIdx >= 0 ? afterScheme.slice(slashIdx) : '';
      const pathPart = remainder.startsWith('/')
        ? remainder
        : remainder
          ? `/${duduHostSegment}${remainder}`
          : `/${duduHostSegment}`;
      normalizedForUrl = `http://dudu.internal${ remainder.startsWith('/') ? `/${duduHostSegment}${remainder}` : pathPart }`;
    } else if (!/^https?:\/\//i.test(candidate)) {
      return null;
    }

    const parsed = new URL(normalizedForUrl);
    const params = parsed.searchParams;
    const segments = parsed.pathname
      .split('/')
      .map((s) => decodeURIComponent(s))
      .filter(Boolean);

    // Check nested `?pair=dudu://...` on regular http(s) URL
    const nestedPairParam = params.get('pair');
    if (nestedPairParam && /^dudu:\/\//i.test(nestedPairParam)) {
      return parseDuduDeepLinkLocal(nestedPairParam);
    }

    const action = (segments[0] || duduHostSegment || '').toLowerCase();
    const hasPairParams = Boolean(
      action === 'pair' ||
        params.get('code') ||
        (params.get('pair') && (params.get('url') || !/^dudu:\/\//i.test(candidate))),
    );

    if (hasPairParams) {
      const targetUrl =
        params.get('url') ||
        params.get('gateway') ||
        params.get('host') ||
        (!/^dudu:\/\//i.test(candidate) ? `${parsed.protocol}//${parsed.host}` : '');
      const altUrl = normalizeGatewayUrl(params.get('alt') || params.get('lan') || '');
      const code = params.get('code') || params.get('pin') || params.get('pair') || '';
      const name = params.get('name') || params.get('hostName') || params.get('label') || undefined;
      const deviceName = params.get('device') || params.get('deviceName') || undefined;
      if (!targetUrl && !code) return null;
      const cleanMainUrl = normalizeGatewayUrl(targetUrl);
      return {
        kind: 'pair',
        url: cleanMainUrl,
        ...(altUrl && altUrl !== cleanMainUrl ? { altUrl } : {}),
        code: cleanPairingCode(code),
        ...(name ? { name } : {}),
        ...(deviceName ? { deviceName } : {}),
      };
    }

    // Navigation deep links:
    // `dudu://open?project=orbit&thread=auth-flow`
    // `dudu://project/orbit/thread/auth-flow`
    // `dudu://orbit/auth-flow`
    if (action === 'open' || action === 'navigate') {
      const project = params.get('project') || params.get('pm') || segments[1] || '';
      if (!project) return null;
      return {
        kind: 'navigate',
        project,
        threadId: params.get('threadId') || params.get('thread') || params.get('task') || segments[2] || null,
        machine: params.get('machine') || null,
        questionKey: params.get('question') || null,
      };
    }

    if ((action === 'p' || action === 'project') && segments[1]) {
      const project = segments[1];
      const threadIdx = segments.findIndex((s, i) => i >= 2 && (s === 'thread' || s === 'task'));
      const threadId =
        threadIdx >= 0
          ? segments[threadIdx + 1] || null
          : params.get('threadId') || params.get('thread') || params.get('task') || segments[2] || null;
      return {
        kind: 'navigate',
        project,
        threadId,
        machine: params.get('machine') || null,
        questionKey: params.get('question') || null,
      };
    }

    const queryProject = params.get('project') || params.get('pm');
    if (queryProject) {
      return {
        kind: 'navigate',
        project: queryProject,
        threadId: params.get('threadId') || params.get('thread') || params.get('task') || null,
        machine: params.get('machine') || null,
        questionKey: params.get('question') || null,
      };
    }

    if (/^dudu:\/\//i.test(candidate) && segments.length >= 1 && action !== 'pair') {
      return {
        kind: 'navigate',
        project: segments[0],
        threadId: segments[1] || params.get('threadId') || params.get('thread') || null,
        machine: params.get('machine') || null,
      };
    }
  } catch {
    return null;
  }

  return null;
}

export function getUploadedPreviewUrl(stagedPath: string): string | null {
  return uploadedBlobPreviewUrls.get(JSON.stringify([tauriBridge.getActiveHostId(), stagedPath])) ?? null;
}

function isBetterDiscoveredCandidate(
  cand: DiscoveredGatewayHost,
  current: DiscoveredGatewayHost,
): boolean {
  if (cand.source !== current.source) {
    return cand.source === 'bonjour';
  }
  const candHasMdns = Boolean(cand.mdnsHost.trim());
  const curHasMdns = Boolean(current.mdnsHost.trim());
  if (candHasMdns !== curHasMdns) {
    return candHasMdns;
  }
  return cand.url.localeCompare(current.url) < 0;
}

export function mergeAndDeduplicateDiscoveredHosts(
  ...lists: DiscoveredGatewayHost[][]
): DiscoveredGatewayHost[] {
  const byIdentity = new Map<string, DiscoveredGatewayHost>();
  for (const list of lists) {
    for (const host of list) {
      const mdns = host.mdnsHost.trim().toLowerCase();
      const name = host.name.trim().toLowerCase();
      const identityKey = mdns
        ? `mdns:${mdns}:${host.port}`
        : `name:${name}:${host.port}`;
      const existing = byIdentity.get(identityKey);
      if (!existing || isBetterDiscoveredCandidate(host, existing)) {
        byIdentity.set(identityKey, host);
      }
    }
  }
  return [...byIdentity.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function clearMobilePreviewUrls() {
  previewGeneration++;
  uploadedBlobPreviewUrls.clear();
}

export function resetMobileHostAdapterStore(): void {
  memoryFallbackStore.clear();
  writeStorageItem(HOSTS_STORAGE_KEY, null);
  writeStorageItem(ACTIVE_HOST_STORAGE_KEY, null);
  localConnectionStatus = null;
  localStatusListeners.clear();
  clearMobilePreviewUrls();
}

export const mobileHostAdapter = {
  async pairWithGateway(input: PairGatewayInput): Promise<RemoteHostRecord> {
    const cleanUrl = normalizeGatewayUrl(input.url);
    const cleanAltUrl = input.altUrl ? normalizeGatewayUrl(input.altUrl) : '';
    const cleanCode = cleanPairingCode(input.code);
    const deviceName = String(input.deviceName ?? '').trim() || 'iPhone';
    const hostName = String(input.name ?? '').trim() || inferHostDisplayName(cleanUrl);

    if (!cleanUrl) {
      throw new Error('Missing gateway URL');
    }
    if (cleanCode.length !== 8) {
      throw new Error('Invalid pairing code');
    }

    const bridge = getExtendedBridge();
    if (typeof bridge.pairWithGateway === 'function') {
      const invokePair = async (targetUrl: string, alt?: string) =>
        bridge.pairWithGateway!.length >= 2
          ? await bridge.pairWithGateway!(targetUrl, cleanCode, deviceName, hostName, alt)
          : await bridge.pairWithGateway!({
              url: targetUrl,
              ...(alt ? { altUrl: alt } : {}),
              code: cleanCode,
              deviceName,
              name: hostName,
            });

      let rawResult: unknown;
      let finalFallbackUrl = cleanUrl;
      try {
        rawResult = await invokePair(cleanUrl, cleanAltUrl || undefined);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message.toLowerCase() : String(firstErr).toLowerCase();
        const isNetFailure =
          msg.includes('load failed') ||
          msg.includes('failed to fetch') ||
          msg.includes('network request failed') ||
          msg.includes('timed out') ||
          msg.includes('timeout') ||
          msg.includes('unreachable') ||
          msg.includes('connection refused');
        if (!isNetFailure) {
          throw firstErr;
        }
        // Smart LAN auto-fallback: if primary URL (e.g. Tailscale 100.x while VPN is off) was unreachable,
        // discover LAN dudu-daemon hosts on the current Wi-Fi and retry automatically!
        const discovered = await mobileHostAdapter.discoverLocalHosts({ includeSubnetSweep: true });
        const matchedLan =
          discovered.find(
            (d) =>
              d.url !== cleanUrl &&
              d.url !== cleanAltUrl &&
              (hostName && d.name.toLowerCase() === hostName.toLowerCase()),
          ) ??
          (discovered.length === 1 && discovered[0]!.url !== cleanUrl ? discovered[0]! : null);
        if (!matchedLan) {
          throw firstErr;
        }
        finalFallbackUrl = matchedLan.url;
        rawResult = await invokePair(matchedLan.url);
      }

      const normalized =
        normalizeRemoteHost(rawResult, finalFallbackUrl, hostName) ?? {
          id: finalFallbackUrl,
          name: hostName,
          url: finalFallbackUrl,
          deviceName,
          online: true,
          status: 'connected',
          pairedAt: Date.now(),
        };
      if (!bridge.onConnectionStatusChange) {
        emitLocalConnectionStatus('connected', { hostId: normalized.id });
      }
      return normalized;
    }

    // Standalone local fallback when `feat/remote-bridge` is not yet merged
    const existing = readFallbackHosts();
    const record: RemoteHostRecord = {
      id: cleanUrl,
      name: hostName,
      url: cleanUrl,
      deviceName,
      online: true,
      status: 'connected',
      pairedAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    const next = [record, ...existing.filter((h) => h.id !== record.id && h.url !== record.url)];
    writeFallbackHosts(next);
    writeStorageItem(ACTIVE_HOST_STORAGE_KEY, record.id);
    emitLocalConnectionStatus('connected', { hostId: record.id });
    return record;
  },

  async listRemoteHosts(): Promise<RemoteHostRecord[]> {
    const bridge = getExtendedBridge();
    if (typeof bridge.listRemoteHosts === 'function') {
      const res = await bridge.listRemoteHosts();
      if (Array.isArray(res)) {
        return res
          .map((item) => normalizeRemoteHost(item))
          .filter((item): item is RemoteHostRecord => Boolean(item));
      }
      return [];
    }
    return readFallbackHosts();
  },

  async getActiveHostId(): Promise<string | null> {
    const bridge = getExtendedBridge();
    if (typeof bridge.getActiveHostId === 'function') {
      const id = await bridge.getActiveHostId();
      return id ? String(id) : null;
    }
    const stored = readStorageItem(ACTIVE_HOST_STORAGE_KEY);
    if (stored) return stored;
    const hosts = readFallbackHosts();
    return hosts[0]?.id ?? null;
  },

  async setActiveHostId(hostId: string | null): Promise<void> {
    const bridge = getExtendedBridge();
    if (typeof bridge.setActiveHostId === 'function') {
      await bridge.setActiveHostId(hostId);
    } else {
      writeStorageItem(ACTIVE_HOST_STORAGE_KEY, hostId);
    }
    if (!bridge.onConnectionStatusChange) {
      emitLocalConnectionStatus(hostId ? 'reconnecting' : 'unpaired', { hostId });
    }
  },

  async updateRemoteHost(
    hostId: string,
    patch: { name?: string; url?: string; baseUrl?: string },
  ): Promise<RemoteHostRecord> {
    const cleanId = String(hostId ?? '').trim();
    if (!cleanId) {
      throw new Error('Missing host ID');
    }
    const rawAddress = patch.baseUrl !== undefined ? patch.baseUrl : patch.url;
    let normalizedUrl: string | undefined;
    if (rawAddress !== undefined) {
      const checked = validateAndNormalizeGatewayUrl(rawAddress);
      if (!checked.ok) {
        throw new Error(formatGatewayUrlValidationError(checked.code, 'en'));
      }
      normalizedUrl = checked.url;
    }

    const cleanName = patch.name !== undefined ? patch.name.trim() : undefined;
    const bridge = getExtendedBridge();
    if (typeof bridge.updateRemoteHost === 'function') {
      const rawUpdated = await bridge.updateRemoteHost(cleanId, {
        ...(cleanName !== undefined ? { name: cleanName } : {}),
        ...(normalizedUrl !== undefined ? { baseUrl: normalizedUrl } : {}),
      });
      const normalized = normalizeRemoteHost(rawUpdated, normalizedUrl ?? '', cleanName ?? '');
      if (normalized) {
        return normalized;
      }
      const list = await mobileHostAdapter.listRemoteHosts();
      const found = list.find((h) => h.id === cleanId);
      if (found) return found;
      return {
        id: cleanId,
        name: cleanName || inferHostDisplayName(normalizedUrl || cleanId),
        url: normalizedUrl || cleanId,
        online: true,
        status: 'connected',
      };
    }

    const existing = readFallbackHosts();
    const idx = existing.findIndex((h) => h.id === cleanId);
    if (idx < 0) {
      throw new Error(`Remote host not found: ${cleanId}`);
    }
    const prev = existing[idx]!;
    const nextUrl = normalizedUrl ?? prev.url;
    const nextName =
      cleanName !== undefined ? cleanName || inferHostDisplayName(nextUrl) : prev.name;
    const updated: RemoteHostRecord = {
      ...prev,
      name: nextName,
      url: nextUrl,
    };
    const nextList = [...existing];
    nextList[idx] = updated;
    writeFallbackHosts(nextList);

    const curActive = readStorageItem(ACTIVE_HOST_STORAGE_KEY);
    if (curActive === cleanId && nextUrl !== prev.url) {
      emitLocalConnectionStatus('reconnecting', { hostId: cleanId });
    }
    return updated;
  },

  async removeRemoteHost(
    hostId: string,
  ): Promise<{ remoteRevoked: boolean; reason: string }> {
    const bridge = getExtendedBridge();
    let revokeResult: { remoteRevoked: boolean; reason: string } = {
      remoteRevoked: false,
      reason: 'no_token',
    };
    if (typeof bridge.revokeRemoteHostToken === 'function') {
      try {
        const res = await bridge.revokeRemoteHostToken(hostId);
        if (res && typeof res === 'object' && 'remoteRevoked' in res) {
          revokeResult = res;
        }
      } catch {
        revokeResult = { remoteRevoked: false, reason: 'offline' };
      }
    }
    if (typeof bridge.removeRemoteHost === 'function') {
      await bridge.removeRemoteHost(hostId);
      return revokeResult;
    }
    const remaining = readFallbackHosts().filter((h) => h.id !== hostId);
    writeFallbackHosts(remaining);
    const curActive = readStorageItem(ACTIVE_HOST_STORAGE_KEY);
    if (curActive === hostId) {
      const nextId = remaining[0]?.id ?? null;
      writeStorageItem(ACTIVE_HOST_STORAGE_KEY, nextId);
      emitLocalConnectionStatus(nextId ? 'reconnecting' : 'unpaired', { hostId: nextId });
    }
    return revokeResult;
  },

  async uploadBrowserFile(
    file: File,
    opts?: UploadBrowserFileOptions,
  ): Promise<StagedAttachment> {
    const bridge = getExtendedBridge();
    const isImg =
      Boolean(file.type && file.type.startsWith('image/')) || isImagePath(file.name);
    if (!isImg && Number(file.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
      throw new Error(
        `Attachment "${file.name || 'file'}" exceeds the ${Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024))} MiB limit`,
      );
    }
    const generation = previewGeneration;
    const hostId = tauriBridge.getActiveHostId();
    const rememberPreview = (path: string) => {
      if (!isImg || generation !== previewGeneration || hostId !== tauriBridge.getActiveHostId() || typeof globalThis.URL?.createObjectURL !== 'function') return;
      try { uploadedBlobPreviewUrls.set(JSON.stringify([hostId, path]), URL.createObjectURL(file)); }
      catch { /* The attachment remains available without a local preview. */ }
    };
    const normalizedOpts: UploadBrowserFileOptions | undefined = opts
      ? {
          ...(opts.projectSlug !== undefined ? { projectSlug: opts.projectSlug } : {}),
          ...(opts.destDir !== undefined ? { destDir: opts.destDir } : {}),
          machine: opts.machine ?? null,
          terminal: opts.terminal
            ? qualifyMobileTerminalAddress(opts.machine, opts.terminal)
            : opts.terminal ?? null,
        }
      : undefined;

    if (typeof bridge.uploadBrowserFile === 'function') {
      const raw = await bridge.uploadBrowserFile(file, normalizedOpts);
      if (typeof raw === 'string' && raw.trim()) {
        const path = raw.trim();
        rememberPreview(path);
        return {
          path,
          name: file.name || fileName(path),
          bytes: file.size || 0,
          isImage: isImg,
        };
      }
      if (raw && typeof raw === 'object') {
        const obj = raw as Record<string, unknown>;
        const path = String(obj.path ?? obj.remotePath ?? obj.stagedPath ?? '').trim();
        if (path) {
          rememberPreview(path);
          return {
            path,
            name: String(obj.name || file.name || fileName(path)),
            bytes: Number(obj.bytes ?? obj.size ?? file.size) || 0,
            isImage: obj.isImage !== undefined ? Boolean(obj.isImage) : isImg,
          };
        }
      }
    }

    // Fallback: local file path in Tauri or deterministic staged upload path in browser tests
    const maybeNativePath = (file as File & { path?: string }).path;
    if (maybeNativePath && maybeNativePath.startsWith('/')) {
      const staged = await tauriBridge.stageAttachment(maybeNativePath, opts?.destDir);
      return staged;
    }

    const safeName = (file.name || 'upload.bin').replace(/[^A-Za-z0-9._-]/g, '_');
    const syntheticPath = `${opts?.destDir || '/tmp/dudu-uploads'}/${Date.now()}-${safeName}`;
    rememberPreview(syntheticPath);
    return {
      path: syntheticPath,
      name: file.name || safeName,
      bytes: file.size || 0,
      isImage: isImg,
    };
  },

  async getConnectionStatus(): Promise<MobileConnectionStatus> {
    const bridge = getExtendedBridge();
    if (typeof bridge.getConnectionStatus === 'function') {
      const raw = await bridge.getConnectionStatus();
      const norm = normalizeStatusValue(raw);
      if (norm) return norm;
    }
    if (localConnectionStatus) return localConnectionStatus;
    const hosts = await mobileHostAdapter.listRemoteHosts();
    return hosts.length > 0 ? 'connected' : 'unpaired';
  },

  onConnectionStatusChange(listener: ConnectionStatusListener): () => void {
    localStatusListeners.add(listener);
    let remoteUnlisten: (() => void) | null = null;
    let disposed = false;

    const bridge = getExtendedBridge();
    if (typeof bridge.onConnectionStatusChange === 'function') {
      const maybePromise = bridge.onConnectionStatusChange((payload: unknown) => {
        if (disposed) return;
        const norm = normalizeStatusValue(payload);
        if (!norm) return;
        const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
        listener(norm, {
          status: norm,
          ...(obj?.error ? { error: String(obj.error) } : {}),
          ...(obj?.hostId !== undefined ? { hostId: obj.hostId ? String(obj.hostId) : null } : {}),
        });
      });

      if (typeof maybePromise === 'function') {
        remoteUnlisten = maybePromise;
      } else if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
        void (maybePromise as Promise<(() => void) | void>)
          .then((fn) => {
            if (typeof fn === 'function') {
              if (disposed) fn();
              else remoteUnlisten = fn;
            }
          })
          .catch(() => {
            /* ignore */
          });
      }
    }

    return () => {
      disposed = true;
      localStatusListeners.delete(listener);
      if (remoteUnlisten) {
        try {
          remoteUnlisten();
        } catch {
          /* ignore */
        }
      }
    };
  },

  parseDuduDeepLink(raw: string): ParsedDuduDeepLink | null {
    const bridge = getExtendedBridge();
    if (typeof bridge.parseDuduDeepLink === 'function') {
      try {
        const res = bridge.parseDuduDeepLink(raw);
        const normalized = normalizeDeepLinkObject(res);
        if (normalized) return normalized;
      } catch {
        /* fall back to local parser */
      }
    }
    return parseDuduDeepLinkLocal(raw);
  },

  requestNativeDiscoverySync(): void {
    if (typeof window === 'undefined') return;
    try {
      const win = window as unknown as {
        webkit?: { messageHandlers?: { duduDiscovery?: { postMessage: (msg: string) => void } } };
      };
      win.webkit?.messageHandlers?.duduDiscovery?.postMessage('sync');
    } catch {
      /* ignore outside WKWebView */
    }
  },

  triggerNativeDiscoveryScan(): void {
    if (typeof window === 'undefined') return;
    try {
      const win = window as unknown as {
        webkit?: { messageHandlers?: { duduDiscovery?: { postMessage: (msg: string) => void } } };
      };
      win.webkit?.messageHandlers?.duduDiscovery?.postMessage('scan');
    } catch {
      /* ignore outside WKWebView */
    }
  },

  getDetectedLocalIps(): string[] {
    if (typeof window === 'undefined') return [];
    const win = window as unknown as {
      __DUDU_LOCAL_IPV4S__?: unknown[];
      DuduAndroid?: { getLocalIpv4sJson?: () => string };
    };
    if (Array.isArray(win.__DUDU_LOCAL_IPV4S__) && win.__DUDU_LOCAL_IPV4S__.length > 0) {
      return win.__DUDU_LOCAL_IPV4S__.map((v) => String(v ?? '').trim()).filter(Boolean);
    }
    if (typeof win.DuduAndroid?.getLocalIpv4sJson === 'function') {
      try {
        const parsed = JSON.parse(win.DuduAndroid.getLocalIpv4sJson());
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v ?? '').trim()).filter(Boolean);
        }
      } catch {
        /* ignore native bridge JSON errors */
      }
    }
    return [];
  },

  canScanQrNatively(): boolean {
    if (typeof window === 'undefined') return false;
    const win = window as unknown as {
      webkit?: { messageHandlers?: { duduDiscovery?: { postMessage?: unknown } } };
    };
    return typeof win.webkit?.messageHandlers?.duduDiscovery?.postMessage === 'function';
  },

  openNativeQrScanner(): boolean {
    if (typeof window === 'undefined') return false;
    try {
      const win = window as unknown as {
        webkit?: { messageHandlers?: { duduDiscovery?: { postMessage: (msg: string) => void } } };
      };
      if (typeof win.webkit?.messageHandlers?.duduDiscovery?.postMessage === 'function') {
        win.webkit.messageHandlers.duduDiscovery.postMessage('scanQr');
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  },

  onBonjourHostsChange(listener: () => void): () => void {
    if (typeof window === 'undefined') return () => {};
    const handler = () => listener();
    window.addEventListener('dudu:bonjour-hosts', handler);
    return () => window.removeEventListener('dudu:bonjour-hosts', handler);
  },

  async discoverLocalHosts(opts?: {
    port?: number;
    includeSubnetSweep?: boolean;
    includeBonjour?: boolean;
  }): Promise<DiscoveredGatewayHost[]> {
    if (typeof window === 'undefined' || typeof fetch !== 'function') {
      return [];
    }

    const defaultPort = opts?.port || 7341;
    const includeBonjour = opts?.includeBonjour !== false;
    const includeSubnetSweep = opts?.includeSubnetSweep !== false;

    const win = window as unknown as {
      __DUDU_BONJOUR_HOSTS__?: Array<{
        name?: unknown;
        hostName?: unknown;
        ipv4?: unknown;
        port?: unknown;
      }>;
      __DUDU_LOCAL_IPV4S__?: unknown[];
      __TAURI_INTERNALS__?: unknown;
      __TAURI__?: unknown;
    };

    const byUrl = new Map<string, DiscoveredGatewayHost>();

    const probeGatewayHealth = async (
      baseUrl: string,
      timeoutMs: number,
    ): Promise<{
      ok: boolean;
      hostName?: string;
      mdnsHost?: string;
      port?: number;
      paired?: boolean;
    } | null> => {
      const cleanBase = normalizeGatewayUrl(baseUrl);
      if (!cleanBase) return null;
      try {
        const resp = await gatewayTransportFetch(
          `${cleanBase}/api/v1/health`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
          },
          timeoutMs,
        );
        if (!resp.ok) return null;
        const data = (await resp.json()) as Record<string, unknown>;
        if (data?.ok !== true) return null;
        const isDudu =
          data.service === 'dudu-gateway' ||
          (typeof data.hostName === 'string' && typeof data.version === 'string');
        if (!isDudu) return null;
        return {
          ok: true,
          hostName: typeof data.hostName === 'string' ? data.hostName.trim() : undefined,
          mdnsHost: typeof data.mdnsHost === 'string' ? data.mdnsHost.trim() : undefined,
          port: typeof data.port === 'number' ? data.port : undefined,
          paired: Boolean(data.paired),
        };
      } catch {
        return null;
      }
    };

    // 1. Native iOS Bonjour (`_dudu._tcp.local.`) discovered hosts
    if (includeBonjour) {
      const rawBonjour = Array.isArray(win.__DUDU_BONJOUR_HOSTS__) ? win.__DUDU_BONJOUR_HOSTS__ : [];
      await Promise.all(
        rawBonjour.map(async (item) => {
          const ipv4 = String(item?.ipv4 ?? '').trim();
          const hostName = String(item?.hostName ?? '')
            .trim()
            .replace(/\.+$/, '');
          const rawName = String(item?.name ?? '').trim();
          const port = Number(item?.port) || defaultPort;
          const targetHost = ipv4 || hostName;
          if (!targetHost) return;

          const candidateUrl = normalizeGatewayUrl(`http://${targetHost}:${port}`);
          const probed = await probeGatewayHealth(candidateUrl, 1100);
          const resolvedName =
            probed?.hostName || rawName || hostName.replace(/\.local$/i, '') || targetHost;
          const resolvedMdns = probed?.mdnsHost || hostName || '';
          const addrSuffix = ipv4 ? `${ipv4}:${port}` : `${targetHost}:${port}`;
          const displayAddress =
            resolvedMdns && ipv4 && resolvedMdns.toLowerCase() !== ipv4.toLowerCase()
              ? `${resolvedMdns} · ${addrSuffix}`
              : resolvedMdns
                ? `${resolvedMdns}:${port}`
                : addrSuffix;

          byUrl.set(candidateUrl, {
            id: `bonjour:${candidateUrl}`,
            name: resolvedName,
            mdnsHost: resolvedMdns,
            url: candidateUrl,
            displayAddress,
            port,
            paired: probed?.paired,
            source: 'bonjour',
          });
        }),
      );
    }

    // 2. Fast /24 LAN Subnet `:7341/api/v1/health` sweep fallback (native Rust tokio in Tauri; JS fetch outside)
    const localIps = mobileHostAdapter.getDetectedLocalIps();

    if (includeSubnetSweep && localIps.length > 0) {
      let handledByNative = false;
      if (Boolean(win.__TAURI_INTERNALS__ || win.__TAURI__)) {
        try {
          const hits = await invoke<
            Array<{
              url: string;
              ip: string;
              port: number;
              hostName: string;
              mdnsHost: string;
              paired: boolean;
            }>
          >('gateway_discover_lan', { localIps, port: defaultPort });
          if (Array.isArray(hits)) {
            handledByNative = true;
            for (const hit of hits) {
              const candUrl = normalizeGatewayUrl(hit.url);
              if (!candUrl || byUrl.has(candUrl)) continue;
              const mdns = String(hit.mdnsHost ?? '').trim();
              const portNum = Number(hit.port) || defaultPort;
              const name =
                String(hit.hostName ?? '').trim() ||
                mdns.replace(/\.local$/i, '') ||
                hit.ip;
              const displayAddress = mdns
                ? `${mdns} · ${hit.ip}:${portNum}`
                : `${hit.ip}:${portNum}`;
              byUrl.set(candUrl, {
                id: `subnet:${candUrl}`,
                name,
                mdnsHost: mdns,
                url: candUrl,
                displayAddress,
                port: portNum,
                paired: Boolean(hit.paired),
                source: 'subnet',
              });
            }
          }
        } catch {
          /* fall back to JS fetch sweep if Tauri command fails */
        }
      }

      if (!handledByNative) {
        const prefixes = new Set<string>();
        for (const ip of localIps) {
          const m = /^((?:192\.168|10\.\d+|172\.(?:1[6-9]|2\d|3[01]))\.\d+)\.(\d+)$/.exec(ip);
          if (m && m[1]) {
            prefixes.add(m[1]);
          }
        }

        const targets: string[] = [];
        for (const prefix of prefixes) {
          for (let hostOctet = 1; hostOctet <= 254; hostOctet += 1) {
            const candIp = `${prefix}.${hostOctet}`;
            const candUrl = `http://${candIp}:${defaultPort}`;
            if (!byUrl.has(candUrl)) {
              targets.push(candIp);
            }
          }
        }

        const CONCURRENCY = 42;
        let cursor = 0;
        const workers = Array.from({ length: Math.min(CONCURRENCY, targets.length) }, async () => {
          while (cursor < targets.length) {
            const idx = cursor;
            cursor += 1;
            const ip = targets[idx];
            if (!ip) continue;
            const candUrl = `http://${ip}:${defaultPort}`;
            const hit = await probeGatewayHealth(candUrl, 600);
            if (hit?.ok && !byUrl.has(candUrl)) {
              const name = hit.hostName || hit.mdnsHost?.replace(/\.local$/i, '') || ip;
              const mdns = hit.mdnsHost || '';
              const displayAddress = mdns ? `${mdns} · ${ip}:${defaultPort}` : `${ip}:${defaultPort}`;
              byUrl.set(candUrl, {
                id: `subnet:${candUrl}`,
                name,
                mdnsHost: mdns,
                url: candUrl,
                displayAddress,
                port: hit.port || defaultPort,
                paired: hit.paired,
                source: 'subnet',
              });
            }
          }
        });
        await Promise.all(workers);
      }
    }

    return mergeAndDeduplicateDiscoveredHosts([...byUrl.values()]);
  },
};

export default mobileHostAdapter;
