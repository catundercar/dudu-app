import { invoke } from '@tauri-apps/api/core';
import { watchGatewaySocket } from './gatewayHeartbeat';
import type {
  ApprovalDecideRequest,
  ApprovalDecideResponse,
  ApprovalGetRequest,
  ApprovalGetResponse,
  AttachRemoteSpaceInput,
  AttachRemoteSpaceResult,
  BootstrapInfo,
  DirEntriesListing,
  DirectoryListing,
  CommandResult,
  GatewayHealthInfo,
  HcAnswerQuestionRequest,
  HcAnswerQuestionResult,
  HcListPayload,
  HcReadResult,
  HcTerminal,
  HelperSessionQuery,
  HelperSessionResponse,
  LedgerChangedEvent,
  LocalFileBase64,
  OpenWorkbenchPtyOptions,
  ParsedDuduDeepLink,
  PmStatePayload,
  PmStopRequest,
  RemoteConnectionStatus,
  RemoteHostProfile,
  SaveAnnotationImageInput,
  SetupStatusPayload,
  SpawnWorkbenchShellInput,
  StagedAttachment,
  TokenAnalyticsPayload,
  TokenQueryResult,
  WorkbenchEventPayload,
  WorkbenchFramePayload,
  WorkbenchMirrorSessionsResponse,
  WorkbenchPtyConnection,
  HcMachineOutcome,
  HcMachineTestResult,
} from './types';

export interface RemoteHcStreamEventPayload {
  method: 'snapshot' | 'event' | 'missed' | string;
  params?: {
    seq?: number;
    terminals?: HcTerminal[];
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface UploadBrowserFileOptions {
  projectSlug?: string;
  destDir?: string;
  machine?: string | null;
  terminal?: string | null;
}

export class GatewayHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'GatewayHttpError';
    this.status = status;
  }
}

const HOSTS_STORAGE_KEY = 'dudu.remote.hosts';
const ACTIVE_HOST_STORAGE_KEY = 'dudu.remote.activeHostId';

const BACKOFF_INITIAL_MS = 800;
const BACKOFF_MAX_MS = 8000;
const IMAGE_DOWNSCALE_THRESHOLD_BYTES = 5 * 1024 * 1024;
const IMAGE_MAX_DIMENSION_PX = 2560;
export const MAX_ATTACHMENT_UPLOAD_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 60_000;
export const DEFAULT_GATEWAY_GET_TIMEOUT_MS = 15_000;
export const TOKEN_QUERY_TIMEOUT_MS = 60_000;

// In-memory storage fallback for Node 26 experimental localStorage, SSR, or restricted WebViews
const memoryStorage = new Map<string, string>();

function hasUsableLocalStorage(): boolean {
  try {
    return (
      typeof localStorage !== 'undefined' &&
      localStorage !== null &&
      typeof localStorage.getItem === 'function' &&
      typeof localStorage.setItem === 'function' &&
      typeof localStorage.removeItem === 'function'
    );
  } catch {
    return false;
  }
}

function readSafeStorage(key: string): string | null {
  if (hasUsableLocalStorage()) {
    try {
      return localStorage.getItem(key);
    } catch {
      // Fall back to in-memory store
    }
  }
  return memoryStorage.get(key) ?? null;
}

function writeSafeStorage(key: string, value: string): void {
  memoryStorage.set(key, value);
  if (hasUsableLocalStorage()) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Ignore quota / restricted storage errors; memoryStorage retains state
    }
  }
}

function removeSafeStorage(key: string): void {
  memoryStorage.delete(key);
  if (hasUsableLocalStorage()) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore restricted storage errors
    }
  }
}

// ---------------------------------------------------------------------------
// Platform & Mobile Detection
// ---------------------------------------------------------------------------

interface NavigatorWithUAData extends Navigator {
  userAgentData?: {
    mobile?: boolean;
    platform?: string;
  };
}

interface AndroidPlatformGlobals {
  __DUDU_ANDROID__?: unknown;
  __DUDU_PLATFORM__?: unknown;
  DuduAndroid?: unknown;
}

/**
 * Detects Android WebView / Tauri Android / Android Chrome & tablets,
 * including native bridge hints injected by `MainActivity.kt` and `navigator.userAgentData`.
 */
export function isAndroidPlatform(): boolean {
  if (typeof window !== 'undefined') {
    const win = window as unknown as AndroidPlatformGlobals;
    if (
      win.__DUDU_ANDROID__ === true ||
      String(win.__DUDU_PLATFORM__ ?? '').toLowerCase() === 'android' ||
      Boolean(win.DuduAndroid)
    ) {
      return true;
    }
  }

  if (typeof navigator !== 'undefined') {
    const nav = navigator as NavigatorWithUAData;
    const uaPlatform = String(nav.userAgentData?.platform ?? '');
    if (/android/i.test(uaPlatform)) {
      return true;
    }
    const ua = String(navigator.userAgent || '');
    if (/Android/i.test(ua)) {
      return true;
    }
  }

  return false;
}

/**
 * Detects iOS WKWebView / Android WebView / iPhone / iPad (including iPadOS desktop-class UA)
 * or `?mobile=1` query flag for preview and testing.
 */
export function isIosOrMobilePlatform(): boolean {
  if (typeof window !== 'undefined' && window.location) {
    try {
      const search = window.location.search || '';
      if (search) {
        const params = new URLSearchParams(search);
        const mobileFlag = params.get('mobile');
        if (mobileFlag === '1' || mobileFlag === 'true') {
          return true;
        }
        if (mobileFlag === '0' || mobileFlag === 'false') {
          return false;
        }
      }
      const hashQueryIdx = (window.location.hash || '').indexOf('?');
      if (hashQueryIdx >= 0) {
        const hashParams = new URLSearchParams(window.location.hash.slice(hashQueryIdx + 1));
        const hashMobile = hashParams.get('mobile');
        if (hashMobile === '1' || hashMobile === 'true') {
          return true;
        }
        if (hashMobile === '0' || hashMobile === 'false') {
          return false;
        }
      }
    } catch {
      // Ignore URLSearchParams errors
    }
  }

  if (isAndroidPlatform()) {
    return true;
  }

  if (typeof navigator !== 'undefined') {
    const nav = navigator as NavigatorWithUAData;
    if (nav.userAgentData?.mobile === true) {
      return true;
    }
    const ua = String(navigator.userAgent || '');
    if (/iPhone|iPad|iPod|Android/i.test(ua)) {
      return true;
    }
    const maxTouch = Number(navigator.maxTouchPoints ?? 0);
    if (maxTouch > 1 && /Macintosh|iPhone|iPad/i.test(ua)) {
      return true;
    }
  }

  return false;
}

/**
 * Returns the browser's `window.location.origin` normalized as a Gateway URL
 * when running in Safari / mobile web over `http:` or `https:` (excluding Tauri
 * custom schemes/origins, Vite dev `:1420`, and bare non-mobile test origins).
 */
export function getWebGatewayOriginFallback(): string {
  if (typeof window === 'undefined' || !window.location) {
    return '';
  }
  const win = window as unknown as Record<string, unknown>;
  if (win.__TAURI_INTERNALS__ || win.__TAURI__) {
    return '';
  }
  const { protocol, hostname, port, origin, search } = window.location;
  if (protocol !== 'http:' && protocol !== 'https:') {
    return '';
  }
  if (!hostname || hostname === 'tauri.localhost' || hostname.endsWith('.tauri.localhost')) {
    return '';
  }
  if (port === '1420') {
    return '';
  }
  if (hostname === 'localhost' && port === '3000' && !search && !isIosOrMobilePlatform()) {
    return '';
  }
  return normalizeGatewayUrl(origin);
}

/**
 * Checks `window.location.search` for HTTP web fallback auto-pairing links such as
 * `http://<host>:7341/?mobile=1&pair=12345678`, strips `?pair=` via `history.replaceState`,
 * and returns the resolved gateway URL and 8-digit pairing code.
 */
export function consumeWebPairParamsFromLocation(): {
  url: string;
  code: string;
  name?: string;
} | null {
  if (typeof window === 'undefined' || !window.location) {
    return null;
  }
  const search = window.location.search || '';
  if (!search) {
    return null;
  }

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }

  const rawPair = params.get('pair')?.trim() ?? '';
  const rawCode = params.get('code')?.trim() ?? params.get('pin')?.trim() ?? '';

  const stripPairParamsFromHistory = () => {
    try {
      if (typeof window.history?.replaceState !== 'function') return;
      const cleaned = new URLSearchParams(search);
      cleaned.delete('pair');
      cleaned.delete('code');
      cleaned.delete('pin');
      cleaned.delete('url');
      cleaned.delete('baseUrl');
      cleaned.delete('host');
      const nextSearch = cleaned.toString();
      const nextUrl = `${window.location.pathname || '/'}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash || ''}`;
      window.history.replaceState(window.history.state, '', nextUrl);
    } catch {
      // Ignore history errors in restricted WebViews
    }
  };

  if (rawPair && /^dudu:/i.test(rawPair)) {
    const parsedDeep = parseDuduDeepLink(rawPair);
    if (parsedDeep?.kind === 'pair') {
      stripPairParamsFromHistory();
      return {
        url: parsedDeep.url,
        code: parsedDeep.code,
        ...(parsedDeep.name ? { name: parsedDeep.name } : {}),
      };
    }
  }

  const candidateCode = (rawCode || rawPair).replace(/[^0-9]/g, '').slice(0, 8);
  if (!candidateCode) {
    return null;
  }

  const explicitUrl =
    params.get('url')?.trim() ?? params.get('baseUrl')?.trim() ?? params.get('host')?.trim() ?? '';
  const resolvedUrl = normalizeGatewayUrl(explicitUrl) || getWebGatewayOriginFallback();
  if (!resolvedUrl) {
    return null;
  }

  const name = params.get('name')?.trim() || params.get('hostName')?.trim() || undefined;
  stripPairParamsFromHistory();

  return {
    url: resolvedUrl,
    code: candidateCode,
    ...(name ? { name } : {}),
  };
}

/**
 * Normalizes an `hc` terminal address (`t7` / `hc:t7` / `vps/t7`), optionally qualifying it
 * with `machine` while preventing duplicate `<machine>/<machine>/t7` prefixes.
 */
export function normalizeHcTerminalTarget(
  rawTerminal: string,
  machine?: string | null,
): string {
  let clean = String(rawTerminal ?? '').trim().replace(/^hc:/i, '').trim();
  if (!clean) return '';

  // Collapse any accidental duplicate `<machine>/<machine>/<addr>` prefix
  const dupMatch = /^([^/\s]+)\/\1\/(.+)$/.exec(clean);
  if (dupMatch) {
    clean = `${dupMatch[1]}/${dupMatch[2]}`;
  }

  const m = String(machine ?? '').trim();
  if (!m) {
    return clean;
  }
  while (clean.startsWith(`${m}/${m}/`)) {
    clean = clean.slice(m.length + 1);
  }
  if (clean.includes('/')) {
    return clean;
  }
  return `${m}/${clean}`;
}

// ---------------------------------------------------------------------------
// Gateway URL Normalization & Deep Link Parser
// ---------------------------------------------------------------------------

export const DEFAULT_GATEWAY_PORT = 7341;

export type GatewayUrlValidationErrorCode =
  | 'empty'
  | 'invalid_scheme'
  | 'invalid_host'
  | 'invalid_port';

export type GatewayUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; code: GatewayUrlValidationErrorCode };

export interface UpdateRemoteHostPatch {
  name?: string;
  baseUrl?: string;
}

/**
 * Validates and normalizes a user-editable Gateway address/IP/URL:
 * - Smartly completes `http://` and default port `:7341` ONLY for bare IP/host inputs without an explicit scheme or port (`100.x.y.z` -> `http://100.x.y.z:7341`)
 * - Preserves explicit `http://` / `https://` URLs as-is without forcing `:7341` (so reverse proxies on port 80/443 stay intact)
 * - Allows standard hostname characters including underscores (e.g. `my_host.local`)
 * - Rejects empty strings, unsupported schemes, malformed IPv4/hostnames, and out-of-range ports
 */
export function validateAndNormalizeGatewayUrl(
  raw: string,
  opts?: { defaultPort?: number },
): GatewayUrlValidationResult {
  const defaultPort = opts?.defaultPort ?? DEFAULT_GATEWAY_PORT;
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: false, code: 'empty' };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, code: 'invalid_host' };
  }

  let scheme: 'http' | 'https' = 'http';
  let rest = trimmed;
  let hadExplicitScheme = false;

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (schemeMatch) {
    hadExplicitScheme = true;
    const rawScheme = schemeMatch[1]!.toLowerCase();
    if (rawScheme === 'http' || rawScheme === 'ws') {
      scheme = 'http';
    } else if (rawScheme === 'https' || rawScheme === 'wss') {
      scheme = 'https';
    } else {
      return { ok: false, code: 'invalid_scheme' };
    }
    rest = trimmed.slice(schemeMatch[0].length);
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$|\?|#))/.test(trimmed) && !trimmed.startsWith('[')) {
    // Reject non-URL schemes like `ftp:host` or `javascript:alert(1)` while allowing `host:7341`
    return { ok: false, code: 'invalid_scheme' };
  }

  const sepIdx = rest.search(/[/?#]/);
  const authority = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
  const tail = sepIdx >= 0 ? rest.slice(sepIdx) : '';

  if (!authority || authority.includes('@')) {
    return { ok: false, code: 'invalid_host' };
  }

  let rawHost = '';
  let rawPort: string | undefined;

  if (authority.startsWith('[')) {
    const ipv6Match = /^(\[[0-9a-fA-F:]+\])(?::(.*))?$/.exec(authority);
    if (!ipv6Match) {
      return { ok: false, code: 'invalid_host' };
    }
    rawHost = ipv6Match[1]!;
    rawPort = ipv6Match[2];
  } else {
    const parts = authority.split(':');
    if (parts.length > 2) {
      return { ok: false, code: 'invalid_host' };
    }
    rawHost = parts[0] ?? '';
    rawPort = parts.length === 2 ? parts[1] : undefined;
  }

  if (!rawHost) {
    return { ok: false, code: 'invalid_host' };
  }

  if (rawPort !== undefined) {
    if (!/^\d+$/.test(rawPort)) {
      return { ok: false, code: 'invalid_port' };
    }
    const portNum = Number(rawPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, code: 'invalid_port' };
    }
  }

  if (!rawHost.startsWith('[')) {
    if (rawHost.startsWith('.') || rawHost.endsWith('.') || rawHost.includes('..')) {
      return { ok: false, code: 'invalid_host' };
    }
    if (/^[\d.]+$/.test(rawHost)) {
      const octets = rawHost.split('.');
      const validIpv4 =
        octets.length === 4 &&
        octets.every((o) => /^\d{1,3}$/.test(o) && Number(o) >= 0 && Number(o) <= 255);
      if (!validIpv4) {
        return { ok: false, code: 'invalid_host' };
      }
    } else if (!/^[a-zA-Z0-9._-]+$/.test(rawHost)) {
      return { ok: false, code: 'invalid_host' };
    }
  }

  const effectivePort =
    rawPort !== undefined
      ? `:${rawPort}`
      : !hadExplicitScheme && defaultPort > 0
        ? `:${defaultPort}`
        : '';

  const candidate = `${scheme}://${rawHost}${effectivePort}${tail}`;

  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return { ok: false, code: 'invalid_host' };
    }
    let path = parsed.pathname.replace(/\/+$/, '');
    if (/\/api\/v1$/i.test(path)) {
      path = path.replace(/\/api\/v1$/i, '');
    }
    return { ok: true, url: `${parsed.protocol}//${parsed.host}${path}` };
  } catch {
    return { ok: false, code: 'invalid_host' };
  }
}

/**
 * Normalizes user-entered or QR-scanned Gateway URLs:
 * - `100.x.y.z:7341` -> `http://100.x.y.z:7341`
 * - `ws://host:7341` -> `http://host:7341`, `wss://...` -> `https://...`
 * - `https://dudu.example.com/` -> `https://dudu.example.com`
 */
export function normalizeGatewayUrl(raw: string): string {
  let cleaned = String(raw ?? '').trim();
  if (!cleaned) return '';

  if (/^wss:\/\//i.test(cleaned)) {
    cleaned = `https://${cleaned.slice(6)}`;
  } else if (/^ws:\/\//i.test(cleaned)) {
    cleaned = `http://${cleaned.slice(5)}`;
  } else if (!/^https?:\/\//i.test(cleaned)) {
    cleaned = `http://${cleaned}`;
  }

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    let path = parsed.pathname.replace(/\/+$/, '');
    if (/\/api\/v1$/i.test(path)) {
      path = path.replace(/\/api\/v1$/i, '');
    }
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return cleaned.replace(/\/+$/, '');
  }
}

function toWebSocketBaseUrl(httpBaseUrl: string): string {
  const normalized = normalizeGatewayUrl(httpBaseUrl);
  if (normalized.startsWith('https://')) {
    return `wss://${normalized.slice('https://'.length)}`;
  }
  if (normalized.startsWith('http://')) {
    return `ws://${normalized.slice('http://'.length)}`;
  }
  return `ws://${normalized}`;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Parses `dudu://` deep links consistently across V8 and iOS JavaScriptCore:
 * - `dudu://pair?url=...&code=...&name=...`
 * - `dudu://p/<project>?machine=...&thread=...`
 */
export function parseDuduDeepLink(raw: string): ParsedDuduDeepLink | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || !/^dudu:/i.test(trimmed)) {
    return null;
  }

  const afterScheme = trimmed.replace(/^dudu:\/{0,3}/i, '');
  const withoutHash = afterScheme.split('#')[0] ?? '';
  const qIndex = withoutHash.indexOf('?');
  const rawPath = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash;
  const rawQuery = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : '';

  const segments = rawPath
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean)
    .map(safeDecode);

  const params = new URLSearchParams(rawQuery);
  const head = (segments[0] ?? '').toLowerCase();

  if (head === 'pair') {
    const rawUrl = params.get('url') ?? params.get('baseUrl') ?? params.get('host') ?? '';
    const rawAlt = params.get('alt') ?? params.get('lan') ?? '';
    const rawCode = (params.get('code') ?? '').replace(/\s+/g, '').trim();
    const normalizedUrl = normalizeGatewayUrl(rawUrl);
    const normalizedAlt = normalizeGatewayUrl(rawAlt);
    if (!normalizedUrl || !rawCode) {
      return null;
    }
    const name = params.get('name')?.trim() || undefined;
    return {
      kind: 'pair',
      url: normalizedUrl,
      ...(normalizedAlt && normalizedAlt !== normalizedUrl ? { altUrl: normalizedAlt } : {}),
      code: rawCode,
      ...(name ? { name } : {}),
    };
  }

  if (head === 'p' || head === 'project' || head === 'open' || head === 'navigate') {
    const projectFromPath = segments.slice(1).join('/').trim();
    const project =
      projectFromPath || params.get('project')?.trim() || params.get('pm')?.trim() || '';
    if (!project) {
      return null;
    }
    const machine = params.get('machine')?.trim() || undefined;
    const threadId =
      (params.get('thread') ?? params.get('threadId') ?? params.get('task'))?.trim() || undefined;

    return {
      kind: 'project',
      project,
      ...(machine ? { machine } : {}),
      ...(threadId ? { threadId } : {}),
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Multi-Host Profile Store & Connection State Machine
// ---------------------------------------------------------------------------

type ConnectionListener = (status: RemoteConnectionStatus) => void;
type HostChangeListener = (hostId: string, epoch: number) => void;
type HcEventListener = (payload: RemoteHcStreamEventPayload) => void;
type LedgerChangedListener = (payload: LedgerChangedEvent) => void;
type WorkbenchEventListener = (payload: WorkbenchEventPayload) => void;

type StreamStatus = Exclude<RemoteConnectionStatus, 'polling'>;
let streamStatus: StreamStatus = 'local';
let lastPublishedStatus: RemoteConnectionStatus = 'local';
// The state poll runs every 10 s. Allow two missed polls before reporting loss.
const HTTP_REACHABILITY_MS = 30_000;
interface HttpReachability {
  host?: RemoteHostProfile;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
}
let httpReachability: HttpReachability = { expiresAt: 0 };
let statusInitialized = false;
let hostEpoch = 0;

const connectionListeners = new Set<ConnectionListener>();
const hostChangeListeners = new Set<HostChangeListener>();
const hcEventListeners = new Set<HcEventListener>();
const ledgerChangedListeners = new Set<LedgerChangedListener>();
const workbenchEventListeners = new Set<WorkbenchEventListener>();

export function getActiveHostEpoch(): number {
  return hostEpoch;
}

export function onActiveHostChange(listener: HostChangeListener): () => void {
  hostChangeListeners.add(listener);
  return () => {
    hostChangeListeners.delete(listener);
  };
}

interface EtagCacheEntry {
  etag: string;
  data: unknown;
}

const MAX_ETAG_CACHE_ENTRIES = 64;
const etagResponseCache = new Map<string, EtagCacheEntry>();

function etagCacheKey(host: RemoteHostProfile, path: string): string {
  return `${host.id}\0${host.baseUrl}\0${host.token}\0${path}`;
}

function setEtagCacheEntry(key: string, entry: EtagCacheEntry): void {
  if (etagResponseCache.has(key)) {
    etagResponseCache.delete(key);
  } else if (etagResponseCache.size >= MAX_ETAG_CACHE_ENTRIES) {
    const oldest = etagResponseCache.keys().next().value;
    if (oldest !== undefined) etagResponseCache.delete(oldest);
  }
  etagResponseCache.set(key, entry);
}

function clearEtagCacheForHost(hostId?: string): void {
  if (!hostId) {
    etagResponseCache.clear();
    return;
  }
  const prefix = `${hostId}\0`;
  for (const key of Array.from(etagResponseCache.keys())) {
    if (key.startsWith(prefix)) {
      etagResponseCache.delete(key);
    }
  }
}

function bumpHostEpoch(activeId: string): number {
  clearHttpReachability();
  etagResponseCache.clear();
  hostEpoch += 1;
  const nextEpoch = hostEpoch;
  for (const listener of Array.from(hostChangeListeners)) {
    try {
      listener(activeId, nextEpoch);
    } catch {
      // Ignore subscriber errors
    }
  }
  return nextEpoch;
}

let activeWs: WebSocket | null = null;
let heartbeat: ReturnType<typeof watchGatewaySocket> | null = null;
let wsConnectedHostId: string | null = null;
let wsConnectedBaseUrl: string | null = null;
let wsConnectedToken: string | null = null;
let lastSeqByHost = new Map<string, number>();
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let lifecycleListenersBound = false;

function isValidHostProfile(item: unknown): item is RemoteHostProfile {
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    Boolean(rec.id.trim()) &&
    typeof rec.baseUrl === 'string' &&
    Boolean(rec.baseUrl.trim()) &&
    typeof rec.token === 'string' &&
    Boolean(rec.token.trim())
  );
}

export function listRemoteHosts(): RemoteHostProfile[] {
  const raw = readSafeStorage(HOSTS_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidHostProfile).map((p) => ({
      id: p.id,
      name: p.name || p.baseUrl,
      baseUrl: normalizeGatewayUrl(p.baseUrl) || p.baseUrl,
      token: p.token,
      pairedAt: p.pairedAt || new Date(0).toISOString(),
      ...(p.lastConnectedAt ? { lastConnectedAt: p.lastConnectedAt } : {}),
    }));
  } catch {
    return [];
  }
}

function persistRemoteHosts(hosts: RemoteHostProfile[]): void {
  writeSafeStorage(HOSTS_STORAGE_KEY, JSON.stringify(hosts));
}

function pickLastUsedHostId(hosts: RemoteHostProfile[]): string {
  if (hosts.length === 0) return '';
  let best = hosts[hosts.length - 1];
  let bestTs = Date.parse(best.lastConnectedAt || best.pairedAt || '') || 0;
  for (const h of hosts) {
    const ts = Date.parse(h.lastConnectedAt || h.pairedAt || '') || 0;
    if (ts >= bestTs) {
      best = h;
      bestTs = ts;
    }
  }
  return best.id;
}

export function getActiveHostId(): string {
  const stored = readSafeStorage(ACTIVE_HOST_STORAGE_KEY)?.trim() ?? '';
  const hosts = listRemoteHosts();
  const mobile = isIosOrMobilePlatform();

  if (mobile) {
    if (stored && stored !== 'local' && hosts.some((h) => h.id === stored)) {
      return stored;
    }
    return pickLastUsedHostId(hosts);
  }

  // Desktop: default to 'local' unless a valid remote host profile is selected
  if (!stored || stored === 'local') {
    return 'local';
  }
  if (hosts.some((h) => h.id === stored)) {
    return stored;
  }
  return 'local';
}

export function getActiveRemoteHost(): RemoteHostProfile | null {
  const activeId = getActiveHostId();
  if (!activeId || activeId === 'local') {
    return null;
  }
  return listRemoteHosts().find((h) => h.id === activeId) ?? null;
}

export function isRemoteModeActive(): boolean {
  return getActiveHostId() !== 'local' || isIosOrMobilePlatform();
}

function computeInitialStatus(): StreamStatus {
  if (!isRemoteModeActive()) {
    return 'local';
  }
  const host = getActiveRemoteHost();
  return host ? 'connecting' : 'offline';
}

function clearHttpReachability(): void {
  clearTimeout(httpReachability.timer);
  // Outstanding requests from the old host or authorization must not renew this record.
  httpReachability = { expiresAt: 0 };
}

function isActiveEndpoint(host: RemoteHostProfile): boolean {
  const active = getActiveRemoteHost();
  return active?.id === host.id && active.baseUrl === host.baseUrl && active.token === host.token;
}

function reportedStatus(): RemoteConnectionStatus {
  if (streamStatus !== 'connecting' && streamStatus !== 'reconnecting') return streamStatus;
  const { host, expiresAt } = httpReachability;
  return host && Date.now() < expiresAt && isActiveEndpoint(host) ? 'polling' : streamStatus;
}

function publishConnectionStatus(): void {
  const next = reportedStatus();
  if (next === lastPublishedStatus) return;
  lastPublishedStatus = next;
  for (const listener of Array.from(connectionListeners)) {
    try {
      listener(next);
    } catch {
      // Ignore subscriber errors
    }
  }
}

function setConnectionStatus(next: StreamStatus): void {
  statusInitialized = true;
  streamStatus = next;
  if (next === 'unauthorized' || next === 'local') clearHttpReachability();
  publishConnectionStatus();
}

function noteHttpReachable(host: RemoteHostProfile): void {
  const record = httpReachability;
  clearTimeout(record.timer);
  record.host = host;
  record.expiresAt = Date.now() + HTTP_REACHABILITY_MS;
  record.timer = setTimeout(() => {
    record.host = undefined;
    publishConnectionStatus();
  }, HTTP_REACHABILITY_MS);
  publishConnectionStatus();
}

export function getConnectionStatus(): RemoteConnectionStatus {
  if (!isRemoteModeActive()) {
    if (streamStatus !== 'local') {
      streamStatus = 'local';
    }
    return 'local';
  }
  if (!statusInitialized || streamStatus === 'local') {
    streamStatus = computeInitialStatus();
    statusInitialized = true;
  }
  if (!getActiveRemoteHost() && streamStatus !== 'unauthorized') {
    streamStatus = 'offline';
  }
  return reportedStatus();
}

export function onConnectionStatusChange(listener: ConnectionListener): () => void {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
}

export function addOrUpdateRemoteHost(profile: RemoteHostProfile): void {
  const normalizedBase = normalizeGatewayUrl(profile.baseUrl) || profile.baseUrl.trim();
  const normalizedProfile: RemoteHostProfile = {
    id: profile.id.trim(),
    name: (profile.name || normalizedBase).trim(),
    baseUrl: normalizedBase,
    token: profile.token.trim(),
    pairedAt: profile.pairedAt || new Date().toISOString(),
    ...(profile.lastConnectedAt ? { lastConnectedAt: profile.lastConnectedAt } : {}),
  };

  const previousActiveId = getActiveHostId();
  const existing = listRemoteHosts();
  const idx = existing.findIndex((h) => h.id === normalizedProfile.id);
  const previous = existing[idx];
  if (idx >= 0) {
    existing[idx] = normalizedProfile;
  } else {
    existing.push(normalizedProfile);
  }
  persistRemoteHosts(existing);

  const activeId = getActiveHostId();
  // With no explicit mobile selection, saving a profile can also switch the active host.
  const activeChanged = activeId !== previousActiveId;
  const changedEndpoint = previous &&
    (previous.baseUrl !== normalizedBase || previous.token !== normalizedProfile.token);
  if (
    activeChanged ||
    (activeId === normalizedProfile.id && (streamStatus === 'unauthorized' || changedEndpoint))
  ) {
    if (activeChanged || changedEndpoint) {
      if (previous && previous.baseUrl !== normalizedBase) lastSeqByHost.delete(normalizedProfile.id);
      bumpHostEpoch(activeId);
    }
    reconnectAttempt = 0;
    clearReconnectTimer();
    closeRemoteWebSocket();
    setConnectionStatus('connecting');
    if (hasStreamSubscribers()) {
      connectRemoteWebSocket(true);
    }
  }
}

/**
 * Updates an already-paired remote host's display name and/or gateway URL in-place
 * while strictly preserving its pairing token/credentials.
 * If the edited host is currently active and its address changed (or it was offline/reconnecting),
 * closes the stale WebSocket and immediately reconnects to the new address.
 */
export function updateRemoteHost(
  id: string,
  patch: UpdateRemoteHostPatch,
): RemoteHostProfile {
  const targetId = String(id ?? '').trim();
  const existing = listRemoteHosts();
  const idx = existing.findIndex((h) => h.id === targetId);
  if (idx < 0) {
    throw new Error(`Remote host not found: ${targetId}`);
  }

  const prev = existing[idx]!;
  let nextBaseUrl = prev.baseUrl;

  if (patch.baseUrl !== undefined) {
    const validated = validateAndNormalizeGatewayUrl(patch.baseUrl);
    if (!validated.ok) {
      const reason =
        validated.code === 'empty'
          ? 'Gateway address is required'
          : validated.code === 'invalid_scheme'
            ? 'Gateway URL must use http:// or https://'
            : validated.code === 'invalid_port'
              ? 'Gateway port must be between 1 and 65535'
              : 'Invalid gateway host or IP address';
      throw new Error(reason);
    }
    nextBaseUrl = validated.url;
  }

  let nextName = prev.name;
  if (patch.name !== undefined) {
    const trimmedName = patch.name.trim();
    if (trimmedName) {
      nextName = trimmedName;
    } else {
      try {
        nextName = new URL(nextBaseUrl).host || nextBaseUrl;
      } catch {
        nextName = nextBaseUrl;
      }
    }
  }

  const baseUrlChanged = nextBaseUrl !== prev.baseUrl;
  const updated: RemoteHostProfile = {
    ...prev,
    name: nextName,
    baseUrl: nextBaseUrl,
    token: prev.token,
  };

  existing[idx] = updated;
  persistRemoteHosts(existing);

  const isActive = getActiveHostId() === updated.id;
  if (
    isActive &&
    (baseUrlChanged ||
      streamStatus === 'offline' ||
      streamStatus === 'reconnecting' ||
      streamStatus === 'unauthorized')
  ) {
    reconnectAttempt = 0;
    clearReconnectTimer();
    closeRemoteWebSocket();
    if (baseUrlChanged) {
      lastSeqByHost.delete(updated.id);
      bumpHostEpoch(updated.id);
    }
    setConnectionStatus('connecting');
    if (hasStreamSubscribers()) {
      connectRemoteWebSocket(true);
    }
    notifyWakeStateRefresh();
  }

  return updated;
}

export function setActiveHostId(id: string): void {
  const prevActiveId = getActiveHostId();
  const trimmed = String(id ?? '').trim();
  if (!trimmed) {
    removeSafeStorage(ACTIVE_HOST_STORAGE_KEY);
  } else {
    writeSafeStorage(ACTIVE_HOST_STORAGE_KEY, trimmed);
  }

  const nextActiveId = getActiveHostId();
  if (nextActiveId !== prevActiveId) {
    bumpHostEpoch(nextActiveId);
  }

  reconnectAttempt = 0;
  clearReconnectTimer();

  if (!isRemoteModeActive()) {
    closeRemoteWebSocket();
    setConnectionStatus('local');
    return;
  }

  const host = getActiveRemoteHost();
  if (!host) {
    closeRemoteWebSocket();
    setConnectionStatus('offline');
    return;
  }

  if (
    wsConnectedHostId !== host.id ||
    wsConnectedBaseUrl !== host.baseUrl ||
    wsConnectedToken !== host.token
  ) {
    closeRemoteWebSocket();
  } else if (activeWs && (activeWs.readyState === 0 || activeWs.readyState === 1)) {
    return;
  }
  setConnectionStatus('connecting');
  if (hasStreamSubscribers()) {
    connectRemoteWebSocket(true);
  }
}

export interface RemoteHostRevokeResult {
  remoteRevoked: boolean;
  reason: 'ok' | 'already_revoked' | 'unsupported' | 'offline' | 'no_token';
}

/**
 * Best-effort self-revocation of this device's Bearer token on the target host (`POST /api/v1/unpair`).
 * Never throws; offline or older hosts return `{ remoteRevoked: false, reason }`.
 */
export async function revokeRemoteHostToken(
  hostOrId: RemoteHostProfile | string,
  timeoutMs = 4000,
): Promise<RemoteHostRevokeResult> {
  const host =
    typeof hostOrId === 'string'
      ? listRemoteHosts().find((h) => h.id === hostOrId) ?? null
      : hostOrId;
  const baseUrl = host?.baseUrl ? normalizeGatewayUrl(host.baseUrl) : '';
  const token = String(host?.token ?? '').trim();
  if (!baseUrl || !token) {
    return { remoteRevoked: false, reason: 'no_token' };
  }

  try {
    const res = await gatewayTransportFetch(
      `${baseUrl}/api/v1/unpair`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
      },
      timeoutMs,
    );
    if (res.ok) {
      return { remoteRevoked: true, reason: 'ok' };
    }
    if (res.status === 401) {
      return { remoteRevoked: true, reason: 'already_revoked' };
    }
    if (res.status === 404 || res.status === 405) {
      return { remoteRevoked: false, reason: 'unsupported' };
    }
    return { remoteRevoked: false, reason: 'offline' };
  } catch {
    return { remoteRevoked: false, reason: 'offline' };
  }
}

export function removeRemoteHost(id: string): void {
  const wasActive = getActiveHostId() === id;
  const remaining = listRemoteHosts().filter((h) => h.id !== id);
  persistRemoteHosts(remaining);
  lastSeqByHost.delete(id);
  clearEtagCacheForHost(id);

  if (wsConnectedHostId === id) {
    closeRemoteWebSocket();
  }

  if (wasActive) {
    clearHttpReachability();
    if (isIosOrMobilePlatform()) {
      const nextId = pickLastUsedHostId(remaining);
      setActiveHostId(nextId);
    } else {
      setActiveHostId('local');
    }
  }
}

/**
 * Best-effort revoke this client's Bearer token on the remote host, then remove the host locally.
 */
export async function unpairAndRemoveRemoteHost(
  id: string,
  timeoutMs = 4000,
): Promise<RemoteHostRevokeResult> {
  const result = await revokeRemoteHostToken(id, timeoutMs);
  removeRemoteHost(id);
  return result;
}

function touchHostConnectedAt(hostId: string): void {
  const hosts = listRemoteHosts();
  const idx = hosts.findIndex((h) => h.id === hostId);
  if (idx < 0) return;
  hosts[idx] = { ...hosts[idx], lastConnectedAt: new Date().toISOString() };
  persistRemoteHosts(hosts);
}

// ---------------------------------------------------------------------------
// Pairing & Health API
// ---------------------------------------------------------------------------

export function defaultDeviceName(): string {
  if (isAndroidPlatform()) {
    return 'Android';
  }
  if (typeof navigator !== 'undefined') {
    const ua = String(navigator.userAgent || '');
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/iPad/i.test(ua)) return 'iPad';
    const maxTouch = Number(navigator.maxTouchPoints ?? 0);
    if (maxTouch > 1 && /Macintosh/i.test(ua)) return 'iPad';
    if (/Macintosh|Mac OS X/i.test(ua)) return 'dudu Desktop';
  }
  return 'dudu Remote Client';
}

function deriveHostProfileId(baseUrl: string): string {
  const slug = baseUrl
    .replace(/^https?:\/\//i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `host_${slug || 'gateway'}`;
}

function canUseNativeTauriHttpTransport(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as Record<string, unknown>;
  return Boolean(win.__TAURI_INTERNALS__ || win.__TAURI__);
}

/**
 * Performs an HTTP request using native Rust `reqwest` (`gateway_http_request` command) when running
 * inside a Tauri app (iOS / macOS), bypassing WKWebView `tauri://localhost -> http://` mixed-content/CORS
 * restrictions and opaque WebKit `TypeError: Load failed` errors. Falls back to `fetch` in browsers/tests.
 */
export async function gatewayTransportFetch(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  } = {},
  timeoutMs?: number,
): Promise<Response> {
  if (canUseNativeTauriHttpTransport()) {
    const payload = await invoke<{
      status: number;
      headers: Record<string, string>;
      body: string;
    }>('gateway_http_request', {
      args: {
        url,
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        body: init.body ?? null,
        timeoutMs: timeoutMs ?? null,
      },
    });
    const isNullBodyStatus =
      payload.status === 204 || payload.status === 205 || payload.status === 304;
    return new Response(isNullBodyStatus ? null : payload.body, {
      status: payload.status,
      headers: payload.headers,
    });
  }

  if (timeoutMs && !init.signal && typeof AbortController !== 'undefined') {
    const ctrl = new AbortController();
    const timer = globalThis.setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  return fetch(url, init);
}

export async function checkGatewayHealth(
  baseUrl: string,
  token?: string,
): Promise<GatewayHealthInfo> {
  const normalizedBase = normalizeGatewayUrl(baseUrl);
  if (!normalizedBase) {
    throw new Error('Invalid Gateway URL');
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await gatewayTransportFetch(
    `${normalizedBase}/api/v1/health`,
    {
      method: 'GET',
      headers,
    },
    5000,
  );
  if (!res.ok) {
    const detail = await readErrorMessage(res);
    throw new GatewayHttpError(res.status, detail || `Gateway health check failed (${res.status})`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  return {
    ...data,
    ok: typeof data.ok === 'boolean' ? data.ok : true,
  };
}

export async function pairWithGateway(
  baseUrl: string,
  code: string,
  deviceName: string,
  hostNameOrAltUrl?: string,
  explicitAltUrl?: string,
): Promise<RemoteHostProfile> {
  const normalizedBase = normalizeGatewayUrl(baseUrl);
  if (!normalizedBase) {
    throw new Error('Invalid Gateway URL');
  }
  const rawAltCandidate =
    explicitAltUrl ||
    (hostNameOrAltUrl && /^(?:https?:\/\/|\d+\.\d+\.\d+\.\d+|\[)/i.test(hostNameOrAltUrl.trim())
      ? hostNameOrAltUrl
      : '');
  const normalizedAlt = rawAltCandidate ? normalizeGatewayUrl(rawAltCandidate) : '';
  const cleanCode = String(code ?? '').replace(/\s+/g, '').trim();
  if (!cleanCode) {
    throw new Error('Pairing code is required');
  }
  const cleanDeviceName = String(deviceName ?? '').trim() || defaultDeviceName();

  const candidateBases = [
    normalizedBase,
    ...(normalizedAlt && normalizedAlt !== normalizedBase ? [normalizedAlt] : []),
  ];

  let effectiveBase = normalizedBase;
  let res: Response | null = null;
  let lastNetworkErr: unknown = null;

  for (let i = 0; i < candidateBases.length; i += 1) {
    const cand = candidateBases[i]!;
    const timeoutMs = candidateBases.length > 1 && i === 0 ? 3200 : 8000;
    try {
      res = await gatewayTransportFetch(
        `${cand}/api/v1/pair`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            code: cleanCode,
            deviceName: cleanDeviceName,
          }),
        },
        timeoutMs,
      );
      effectiveBase = cand;
      break;
    } catch (err) {
      lastNetworkErr = err;
    }
  }

  if (!res) {
    throw lastNetworkErr instanceof Error
      ? lastNetworkErr
      : new Error(String(lastNetworkErr || 'Could not connect to gateway'));
  }

  if (!res.ok) {
    const detail = await readErrorMessage(res);
    throw new GatewayHttpError(res.status, detail || `Pairing failed (${res.status})`);
  }

  const data = (await res.json()) as Record<string, unknown>;
  const token = String(data.token ?? data.accessToken ?? data.bearerToken ?? '').trim();
  if (!token) {
    throw new Error('Gateway pairing response did not include an access token');
  }

  let fallbackName = effectiveBase;
  try {
    fallbackName = new URL(effectiveBase).host;
  } catch {
    // Keep effectiveBase
  }

  const nowIso = new Date().toISOString();
  const id =
    String(data.hostId ?? data.id ?? data.machineId ?? '').trim() ||
    deriveHostProfileId(effectiveBase);
  const name = String(data.hostName ?? data.name ?? data.serverName ?? '').trim() || fallbackName;
  const pairedAt = String(data.pairedAt ?? '').trim() || nowIso;

  const profile: RemoteHostProfile = {
    id,
    name,
    baseUrl: effectiveBase,
    token,
    pairedAt,
    lastConnectedAt: nowIso,
  };

  addOrUpdateRemoteHost(profile);
  setActiveHostId(profile.id);

  return profile;
}

// ---------------------------------------------------------------------------
// Authenticated Gateway HTTP Client
// ---------------------------------------------------------------------------

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const msg = parsed.error ?? parsed.message ?? parsed.detail;
      if (typeof msg === 'string' && msg.trim()) {
        return msg.trim();
      }
    } catch {
      // Plain text error body
    }
    return text.trim().slice(0, 300);
  } catch {
    return `HTTP ${res.status}`;
  }
}

async function gatewayFetchJson<T>(
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number; bypassEtagCache?: boolean } = {},
): Promise<T> {
  const host = getActiveRemoteHost();
  if (!host) {
    setConnectionStatus('offline');
    throw new GatewayHttpError(0, 'No active remote host configured');
  }

  const requestScope = httpReachability;

  const method = init.method ?? (init.body !== undefined ? 'POST' : 'GET');
  const timeoutMs =
    init.timeoutMs ?? (method === 'GET' ? DEFAULT_GATEWAY_GET_TIMEOUT_MS : undefined);
  const cacheKey = method === 'GET' && !init.bypassEtagCache ? etagCacheKey(host, path) : null;
  const cached = cacheKey ? etagResponseCache.get(cacheKey) : undefined;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${host.token}`,
  };
  if (cached) {
    headers['If-None-Match'] = cached.etag;
  }
  let serializedBody: string | undefined;
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(init.body);
  }

  if (streamStatus === 'local' || !statusInitialized) {
    setConnectionStatus('connecting');
  }

  const res = await gatewayTransportFetch(
    `${host.baseUrl}${path}`,
    { method, headers, body: serializedBody },
    timeoutMs,
  );

  const isCurrentRequest = () => requestScope === httpReachability && isActiveEndpoint(host);

  if (res.status === 304) {
    if (cached) {
      const refreshedEtag = res.headers?.get('etag')?.trim();
      if (cacheKey && refreshedEtag && isCurrentRequest()) {
        setEtagCacheEntry(cacheKey, { etag: refreshedEtag, data: cached.data });
      }
      if (streamStatus !== 'unauthorized' && isCurrentRequest()) noteHttpReachable(host);
      return cached.data as T;
    }
    if (!init.bypassEtagCache) {
      return gatewayFetchJson<T>(path, { ...init, bypassEtagCache: true });
    }
  }

  if (res.status === 401) {
    if (isCurrentRequest()) {
      closeRemoteWebSocket();
      setConnectionStatus('unauthorized');
    }
    const detail = await readErrorMessage(res);
    throw new GatewayHttpError(401, detail || 'Unauthorized: pairing token expired or revoked');
  }

  if (!res.ok) {
    const detail = await readErrorMessage(res);
    throw new GatewayHttpError(res.status, detail || `Gateway request failed (${res.status})`);
  }

  const data = (await res.json()) as T;
  const responseEtag = cacheKey ? res.headers?.get('etag')?.trim() : '';
  if (cacheKey && responseEtag && isCurrentRequest()) {
    setEtagCacheEntry(cacheKey, { etag: responseEtag, data });
  }
  if (streamStatus !== 'unauthorized' && isCurrentRequest()) noteHttpReachable(host);
  return data;
}

export async function remoteAppBootstrap(): Promise<BootstrapInfo> {
  if (!getActiveRemoteHost()) {
    return {
      platform: isAndroidPlatform() ? 'android' : isIosOrMobilePlatform() ? 'ios' : 'remote',
      homeDir: '~',
      ledgerHome: '~/.dudu',
      hcAvailable: false,
      hcPath: null,
      hcVersion: null,
      pythonPath: null,
      pmlibAvailable: false,
      pmlibVersion: null,
    };
  }
  return gatewayFetchJson<BootstrapInfo>('/api/v1/bootstrap', { method: 'GET' });
}

export async function remotePmState(): Promise<PmStatePayload> {
  if (!getActiveRemoteHost()) {
    return {
      home: '~/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      events: [],
      counts: { projects: 0, active: 0, waiting: 0, running: 0, review: 0, blocked: 0 },
    };
  }
  return gatewayFetchJson<PmStatePayload>('/api/v1/state', { method: 'GET' });
}

export function emptyTokenAnalytics(scope?: string | null): TokenAnalyticsPayload {
  return {
    contract_version: 1, version: 1, lang: 'en', scope: scope?.trim() || 'all',
    generated_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
    scan_ms: 0, projects: { __all__: { ranges: {} } },
  };
}

export async function remotePmTokens(
  scope?: string | null,
  force?: boolean,
  machine?: string | null,
): Promise<TokenAnalyticsPayload> {
  return (await remoteTokenQuery(scope, force, machine, false)).payload;
}

// Older gateways ignore include_status and may carry the warning inside the body.
function unpackTokenResponse(
  response: TokenQueryResult | (TokenAnalyticsPayload & { degraded_machines?: string[] }),
): TokenQueryResult {
  if ('payload' in response) return response;
  const { degraded_machines, ...payload } = response;
  const failures = Array.isArray(degraded_machines)
    ? degraded_machines.filter((name) => typeof name === 'string' && name.trim())
    : [];
  return { payload, degraded_machines: failures };
}

export async function remoteTokenQuery(
  scope: string | null | undefined,
  force: boolean | undefined,
  machine: string | null | undefined,
  includeStatus: boolean,
): Promise<TokenQueryResult> {
  const cleanScope = scope?.trim() || '';
  const cleanMachine = machine?.trim() || '';
  if (!getActiveRemoteHost()) {
    return { payload: emptyTokenAnalytics(cleanScope), degraded_machines: [] };
  }

  const params = new URLSearchParams();
  if (cleanScope) {
    params.set('scope', cleanScope);
  }
  if (force) {
    params.set('force', 'true');
  }
  if (cleanMachine) {
    params.set('machine', cleanMachine);
  }
  if (includeStatus) params.set('include_status', 'true');
  const qs = params.toString();
  const path = qs ? `/api/v1/tokens?${qs}` : '/api/v1/tokens';

  try {
    return unpackTokenResponse(
      await gatewayFetchJson(path, {
        method: 'GET',
        timeoutMs: TOKEN_QUERY_TIMEOUT_MS,
      }),
    );
  } catch (err) {
    if (err instanceof GatewayHttpError && err.status === 404) {
      const cliArgs = [
        'tokens',
        '--json',
        ...(cleanScope && cleanScope !== '__all__' && cleanScope.toLowerCase() !== 'all'
          ? [cleanScope]
          : ['--all']),
      ];
      const res = await remotePmExec(cliArgs, cleanMachine || null);
      if (res.code !== 0) {
        const msg = (res.stderr || res.stdout || '').trim() || `pm tokens exited with code ${res.code}`;
        throw new Error(msg);
      }
      const trimmed = res.stdout.trim();
      if (!trimmed) return { payload: emptyTokenAnalytics(cleanScope), degraded_machines: [] };
      return unpackTokenResponse(JSON.parse(trimmed));
    }
    throw err;
  }
}

export async function remotePmRemoteStates(): Promise<Record<string, PmStatePayload>> {
  if (!getActiveRemoteHost()) {
    return {};
  }
  return gatewayFetchJson<Record<string, PmStatePayload>>('/api/v1/remote-states', {
    method: 'GET',
  });
}

export async function remotePmProjectQuery<T = unknown>(
  subcommand: string,
  args: string[] = [],
  machine?: string | null,
): Promise<T> {
  if (!getActiveRemoteHost()) {
    return {} as T;
  }
  return gatewayFetchJson<T>('/api/v1/project/query', {
    method: 'POST',
    body: {
      subcommand,
      args,
      machine: machine ?? null,
    },
  });
}

export async function remotePmQuickQuery<T = unknown>(
  subcommand: string,
  args: string[] = [],
  machine?: string | null,
): Promise<T> {
  if (!getActiveRemoteHost()) {
    return {} as T;
  }
  try {
    return await gatewayFetchJson<T>('/api/v1/quick/query', {
      method: 'POST',
      body: {
        subcommand,
        args,
        machine: machine ?? null,
      },
    });
  } catch (err) {
    if (err instanceof GatewayHttpError && err.status === 404) {
      const cliArgs = [
        'quick',
        subcommand,
        ...args,
        ...(subcommand !== 'session' && !args.includes('--json') ? ['--json'] : []),
      ];
      const res = await remotePmExec(cliArgs, machine ?? null);
      if (res.code !== 0) {
        const msg = (res.stderr || res.stdout || '').trim() || `pm quick ${subcommand} failed (${res.code})`;
        throw new Error(msg);
      }
      const trimmed = res.stdout.trim();
      return (trimmed ? JSON.parse(trimmed) : {}) as T;
    }
    throw err;
  }
}

export async function remotePmHelperSession(
  query: HelperSessionQuery,
): Promise<HelperSessionResponse> {
  const empty: HelperSessionResponse = {
    found: false,
    reason: 'no_host',
    items: [],
    from: 0,
    earlier: false,
  };
  if (!getActiveRemoteHost()) {
    return empty;
  }
  try {
    const res = await gatewayFetchJson<Partial<HelperSessionResponse>>('/api/v1/helper/session', {
      method: 'POST',
      body: {
        name: query.name,
        owner: query.owner ?? null,
        project: query.project ?? null,
        kind: query.kind ?? null,
        cwd: query.cwd ?? null,
        result: query.result ?? null,
        started: query.started ?? null,
        startedTs: query.startedTs ?? null,
        session: query.session ?? null,
        before: query.before ?? null,
        limit: query.limit ?? 80,
        machine: query.machine ?? null,
      },
    });
    return {
      found: Boolean(res?.found),
      reason: res?.reason,
      detail: res?.detail,
      kind: res?.kind,
      id: res?.id,
      started: res?.started,
      ended: res?.ended,
      items: Array.isArray(res?.items) ? res.items : [],
      from: Math.max(0, Number(res?.from) || 0),
      offset: typeof res?.offset === 'number' ? res.offset : undefined,
      earlier: Boolean(res?.earlier),
      more: res?.more,
      reset: res?.reset,
      context: typeof res?.context === 'number' ? res.context : undefined,
    };
  } catch (err) {
    if (err instanceof GatewayHttpError && err.status === 404) {
      return { ...empty, reason: 'unsupported_gateway' };
    }
    throw err;
  }
}

export async function remotePmApprovalGet(
  req: ApprovalGetRequest,
): Promise<ApprovalGetResponse> {
  if (!getActiveRemoteHost()) {
    return { ok: false, found: false, can_decide: false, error_key: 'no_host' };
  }
  try {
    return await gatewayFetchJson<ApprovalGetResponse>('/api/v1/pm/approval/get', {
      method: 'POST',
      body: {
        project: req.project,
        approvalId: req.approvalId,
        machine: req.machine ?? null,
      },
    });
  } catch (err) {
    if (err instanceof GatewayHttpError && err.status === 404) {
      return {
        ok: false,
        found: false,
        can_decide: false,
        error_key: 'unsupported_gateway',
        message: err.message,
      };
    }
    throw err;
  }
}

export async function remotePmApprovalDecide(
  req: ApprovalDecideRequest,
): Promise<ApprovalDecideResponse> {
  if (!getActiveRemoteHost()) {
    return { ok: false, changed: false, error_key: 'no_host' };
  }
  try {
    return await gatewayFetchJson<ApprovalDecideResponse>('/api/v1/pm/approval/decide', {
      method: 'POST',
      body: {
        project: req.project,
        approvalId: req.approvalId,
        decision: req.decision,
        expectFingerprint: req.expectFingerprint,
        note: req.note ?? null,
        machine: req.machine ?? null,
      },
    });
  } catch (err) {
    if (err instanceof GatewayHttpError) {
      if (err.status === 403) {
        return {
          ok: false,
          changed: false,
          error_key: 'local_owner_forbidden',
          message: err.message,
        };
      }
      if (err.status === 404) {
        return {
          ok: false,
          changed: false,
          error_key: 'unsupported_gateway',
          message: err.message,
        };
      }
    }
    throw err;
  }
}

export async function remotePmExec(
  args: string[],
  machine?: string | null,
  cwd?: string | null,
): Promise<CommandResult> {
  if (!getActiveRemoteHost()) {
    return { code: 1, stdout: '', stderr: 'Not paired with a remote dudu host' };
  }
  return gatewayFetchJson<CommandResult>('/api/v1/pm/exec', {
    method: 'POST',
    body: {
      args,
      machine: machine ?? null,
      cwd: cwd ?? null,
    },
    timeoutMs: 120_000,
  });
}

export async function remotePmSetupStatus(): Promise<SetupStatusPayload> {
  if (!getActiveRemoteHost()) {
    return {
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    };
  }
  return gatewayFetchJson<SetupStatusPayload>('/api/v1/setup/status', { method: 'GET' });
}

export async function remotePmSetupRun(
  agents?: string[] | null,
  uninstall?: boolean,
): Promise<CommandResult> {
  if (!getActiveRemoteHost()) {
    return { code: 1, stdout: '', stderr: 'Not paired with a remote dudu host' };
  }
  return gatewayFetchJson<CommandResult>('/api/v1/setup/run', {
    method: 'POST',
    body: {
      agents: agents ?? null,
      uninstall: uninstall ?? false,
    },
  });
}

export async function remoteHcTerminals(all = false): Promise<HcListPayload> {
  if (!getActiveRemoteHost()) {
    return { terminals: [], machines: [], hidden_finished: 0 };
  }
  const query = all ? '?all=true' : '?all=false';
  return gatewayFetchJson<HcListPayload>(`/api/v1/hc/terminals${query}`, { method: 'GET' });
}

function machineCallFailed<T>(err: unknown): HcMachineOutcome<T> {
  return { ok: false, error: { kind: 'failed', message: err instanceof Error ? err.message : String(err) } };
}

/** Remote machines of the paired host. Writes are refused unless the caller owns that host. */
export async function remoteHcMachineCall<T = unknown>(
  path: 'add' | 'rename' | 'remove' | 'update',
  body: Record<string, unknown>,
): Promise<HcMachineOutcome<T>> {
  if (!getActiveRemoteHost()) {
    return { ok: false, error: { kind: 'failed', message: 'Not paired with a remote dudu host' } };
  }
  try {
    return await gatewayFetchJson<HcMachineOutcome<T>>(`/api/v1/hc/machines/${path}`, { method: 'POST', body });
  } catch (err) {
    return machineCallFailed<T>(err);
  }
}

export async function remoteHcMachineList(): Promise<HcMachineOutcome> {
  if (!getActiveRemoteHost()) {
    return { ok: false, error: { kind: 'failed', message: 'Not paired with a remote dudu host' } };
  }
  try {
    return await gatewayFetchJson<HcMachineOutcome>('/api/v1/hc/machines', { method: 'GET' });
  } catch (err) {
    return machineCallFailed(err);
  }
}

export async function remoteHcMachineTest(machine: string): Promise<HcMachineTestResult> {
  const failed = (message: string): HcMachineTestResult => ({
    machine,
    state: null,
    why: null,
    version: null,
    reachable: false,
    latencyMs: null,
    git: null,
    pmlib: null,
    error: { kind: 'failed', message },
  });
  if (!getActiveRemoteHost()) return failed('Not paired with a remote dudu host');
  try {
    return await gatewayFetchJson<HcMachineTestResult>('/api/v1/hc/machines/test', {
      method: 'POST',
      body: { machine },
    });
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
}

export async function remoteHcRead(terminal: string, lines?: number): Promise<HcReadResult> {
  if (!getActiveRemoteHost()) {
    return { text: '', complete: true, how: 'screen', why: 'Not paired with a remote host' };
  }
  return gatewayFetchJson<HcReadResult>('/api/v1/hc/read', {
    method: 'POST',
    body: {
      terminal: normalizeHcTerminalTarget(terminal),
      lines: lines ?? null,
    },
  });
}

export async function remoteHcSend(
  terminal: string,
  text: string,
  force = false,
  wait = false,
): Promise<CommandResult> {
  if (!getActiveRemoteHost()) {
    return { code: 1, stdout: '', stderr: 'Not paired with a remote dudu host' };
  }
  return gatewayFetchJson<CommandResult>('/api/v1/hc/send', {
    method: 'POST',
    body: {
      terminal: normalizeHcTerminalTarget(terminal),
      text,
      force,
      wait,
    },
  });
}

export async function remoteHcKeys(terminal: string, keys: string[]): Promise<CommandResult> {
  if (!getActiveRemoteHost()) {
    return { code: 1, stdout: '', stderr: 'Not paired with a remote dudu host' };
  }
  return gatewayFetchJson<CommandResult>('/api/v1/hc/keys', {
    method: 'POST',
    body: {
      terminal: normalizeHcTerminalTarget(terminal),
      keys,
    },
  });
}

export async function remoteHcAnswerQuestion(
  request: HcAnswerQuestionRequest,
): Promise<HcAnswerQuestionResult> {
  if (!getActiveRemoteHost()) {
    throw new Error('Not paired with a remote dudu host');
  }
  return gatewayFetchJson<HcAnswerQuestionResult>('/api/v1/hc/answer-question', {
    method: 'POST',
    body: {
      ...request,
      terminal: normalizeHcTerminalTarget(request.terminal),
    },
  });
}

export function remotePmStopTurn(request: PmStopRequest): Promise<void> {
  return gatewayFetchJson('/api/v1/pm/stop-turn', { method: 'POST', body: request });
}

export async function remoteHcInterrupt(terminal: string): Promise<CommandResult> {
  if (!getActiveRemoteHost()) {
    return { code: 1, stdout: '', stderr: 'Not paired with a remote dudu host' };
  }
  return gatewayFetchJson<CommandResult>('/api/v1/hc/interrupt', {
    method: 'POST',
    body: {
      terminal: normalizeHcTerminalTarget(terminal),
    },
  });
}

export async function remoteHcSpawnWorkbenchShell(
  input: SpawnWorkbenchShellInput = {},
): Promise<HcTerminal> {
  if (!getActiveRemoteHost()) {
    throw new Error('Not paired with a remote dudu host');
  }
  return gatewayFetchJson<HcTerminal>('/api/v1/hc/workbench-shell/spawn', {
    method: 'POST',
    body: {
      cwd: input.cwd ?? null,
      machine: input.machine ?? null,
      project: input.project ?? null,
      ...(input.quickId ? { quickId: input.quickId } : {}),
    },
    timeoutMs: 30_000,
  });
}

export async function remoteHcVerifyWorkbenchShell(
  terminal: string,
  project?: string | null,
  machine?: string | null,
  quickId?: string | null,
): Promise<HcTerminal> {
  if (!getActiveRemoteHost()) {
    throw new Error('Not paired with a remote dudu host');
  }
  return gatewayFetchJson<HcTerminal>('/api/v1/hc/workbench-shell/verify', {
    method: 'POST',
    body: {
      terminal: normalizeHcTerminalTarget(terminal, machine),
      machine: machine ?? null,
      project: project ?? null,
      ...(quickId ? { quickId } : {}),
    },
    timeoutMs: 15_000,
  });
}

export async function remoteHcCloseWorkbenchShell(
  terminal: string,
  machine?: string | null,
  project?: string | null,
  quickId?: string | null,
): Promise<CommandResult> {
  if (!getActiveRemoteHost()) {
    return { code: 1, stdout: '', stderr: 'Not paired with a remote dudu host' };
  }
  return gatewayFetchJson<CommandResult>('/api/v1/hc/workbench-shell/close', {
    method: 'POST',
    body: {
      terminal: normalizeHcTerminalTarget(terminal, machine),
      machine: machine ?? null,
      project: project ?? null,
      ...(quickId ? { quickId } : {}),
    },
    timeoutMs: 20_000,
  });
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  return new Uint8Array(0);
}

export function remoteOpenWorkbenchPty(
  opts: OpenWorkbenchPtyOptions,
): Promise<WorkbenchPtyConnection> {
  const host = getActiveRemoteHost();
  if (!host) {
    return Promise.reject(new Error('Not paired with a remote dudu host'));
  }
  if (typeof WebSocket === 'undefined') {
    return Promise.reject(new Error('WebSocket is unavailable in this environment'));
  }

  const wsBase = toWebSocketBaseUrl(host.baseUrl);
  const wsUrl = `${wsBase}/api/v1/workbench/shell/ws`;
  const encoder = new TextEncoder();

  return new Promise<WorkbenchPtyConnection>((resolve, reject) => {
    let settled = false;
    let closedByClient = false;
    let ready = false;
    let exitEmitted = false;
    const pendingWrites: Uint8Array[] = [];
    let pendingResize: { cols: number; rows: number } | null = null;

    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
      socket.binaryType = 'arraybuffer';
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const connection: WorkbenchPtyConnection = {
      write(data: string | Uint8Array) {
        if (closedByClient) return;
        const bytes = typeof data === 'string' ? encoder.encode(data) : data;
        if (!bytes.length) return;
        if (!ready || socket.readyState !== 1) {
          pendingWrites.push(bytes);
          return;
        }
        try {
          socket.send(bytes);
        } catch {
          /* ignore send error on closing socket */
        }
      },
      resize(cols: number, rows: number) {
        if (closedByClient) return;
        const c = Math.max(10, Math.min(500, Math.round(cols)));
        const r = Math.max(3, Math.min(200, Math.round(rows)));
        if (!ready || socket.readyState !== 1) {
          pendingResize = { cols: c, rows: r };
          return;
        }
        try {
          socket.send(JSON.stringify({ type: 'resize', cols: c, rows: r }));
        } catch {
          /* ignore */
        }
      },
      close() {
        if (closedByClient) return;
        closedByClient = true;
        pendingWrites.length = 0;
        pendingResize = null;
        try {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'close' }));
          }
          socket.close();
        } catch {
          /* ignore */
        }
      },
    };

    const failBeforeReady = (msg: string) => {
      if (settled) return;
      settled = true;
      closedByClient = true;
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      reject(new Error(msg));
    };

    const emitExitOnce = (code: number | null) => {
      if (exitEmitted || closedByClient) return;
      exitEmitted = true;
      opts.onExit?.(code);
    };

    socket.onopen = () => {
      try {
        if (host.token) {
          socket.send(JSON.stringify({ type: 'auth', token: host.token }));
        }
        socket.send(
          JSON.stringify({
            type: 'open',
            terminal: opts.terminal
              ? normalizeHcTerminalTarget(opts.terminal, opts.machine)
              : '',
            machine: opts.machine ?? null,
            project: opts.project ?? null,
            ...(opts.quickId ? { quickId: opts.quickId } : {}),
            cols: opts.cols,
            rows: opts.rows,
            history: opts.history ?? 1000,
          }),
        );
      } catch (err) {
        failBeforeReady(err instanceof Error ? err.message : String(err));
      }
    };

    socket.onmessage = (ev) => {
      if (closedByClient) return;
      if (ev.data instanceof ArrayBuffer) {
        opts.onData(new Uint8Array(ev.data));
        return;
      }
      if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((buf) => {
          if (!closedByClient) opts.onData(new Uint8Array(buf));
        });
        return;
      }
      if (typeof ev.data !== 'string') return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      const kind = String(parsed.type ?? '');
      if (kind === 'ready') {
        ready = true;
        if (!settled) {
          settled = true;
          resolve(connection);
        }
        if (pendingResize) {
          const { cols, rows } = pendingResize;
          pendingResize = null;
          connection.resize(cols, rows);
        }
        if (pendingWrites.length > 0) {
          const batch = pendingWrites.splice(0, pendingWrites.length);
          for (const chunk of batch) {
            connection.write(chunk);
          }
        }
        return;
      }
      if (kind === 'data' && typeof parsed.dataBase64 === 'string') {
        opts.onData(decodeBase64Bytes(parsed.dataBase64));
        return;
      }
      if (kind === 'ping') {
        try {
          socket.send(JSON.stringify({ type: 'pong', ts: parsed.ts ?? Date.now() }));
        } catch {
          /* ignore */
        }
        return;
      }
      if (kind === 'exit') {
        const code = typeof parsed.code === 'number' ? parsed.code : null;
        emitExitOnce(code);
        return;
      }
      if (kind === 'error') {
        const msg =
          typeof parsed.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : 'Workbench PTY stream error';
        if (!settled) {
          failBeforeReady(msg);
        } else {
          opts.onError?.(msg);
        }
      }
    };

    socket.onerror = () => {
      if (!settled) {
        failBeforeReady('Failed to connect workbench PTY WebSocket');
      }
    };

    socket.onclose = (ev) => {
      if (!settled) {
        failBeforeReady(ev.reason || 'Workbench PTY WebSocket closed before ready');
      } else {
        emitExitOnce(null);
      }
    };
  });
}

export async function remoteWorkbenchListSessions(
  projectSlug?: string | null,
): Promise<WorkbenchMirrorSessionsResponse> {
  if (!getActiveRemoteHost()) {
    return { sessions: [] };
  }
  const cleanSlug = projectSlug?.trim();
  const qs = cleanSlug ? `?project=${encodeURIComponent(cleanSlug)}` : '';
  const res = await gatewayFetchJson<Partial<WorkbenchMirrorSessionsResponse>>(
    `/api/v1/workbench/sessions${qs}`,
    { method: 'GET' },
  );
  return {
    sessions: Array.isArray(res?.sessions) ? res.sessions : [],
    hostRole: Boolean(res?.hostRole),
  };
}

export async function remoteWorkbenchCaptureFrame(
  sessionId: string,
  opts?: { refresh?: boolean; includeSnapshot?: boolean },
): Promise<WorkbenchFramePayload> {
  if (!getActiveRemoteHost()) {
    throw new Error('Not paired with a remote dudu host');
  }
  return gatewayFetchJson<WorkbenchFramePayload>('/api/v1/workbench/frame', {
    method: 'POST',
    body: {
      sessionId,
      refresh: opts?.refresh ?? true,
      includeSnapshot: opts?.includeSnapshot ?? true,
    },
    timeoutMs: 20_000,
  });
}

export async function remoteWorkbenchSaveAnnotationImage(
  input: SaveAnnotationImageInput,
): Promise<StagedAttachment> {
  if (!getActiveRemoteHost()) {
    throw new Error('Not paired with a remote dudu host');
  }
  return gatewayFetchJson<StagedAttachment>('/api/v1/workbench/annotations/image', {
    method: 'POST',
    body: {
      projectSlug: input.projectSlug ?? null,
      sessionId: input.sessionId ?? null,
      pngBase64: input.pngBase64,
      machine: input.machine ?? null,
      terminal: input.terminal ?? null,
    },
    timeoutMs: ATTACHMENT_UPLOAD_TIMEOUT_MS,
  });
}

export async function remoteHcLabel(
  terminal: string,
  labels: string[],
  machine?: string | null,
): Promise<CommandResult> {
  if (!getActiveRemoteHost()) {
    return { code: 1, stdout: '', stderr: 'Not paired with a remote dudu host' };
  }
  return gatewayFetchJson<CommandResult>('/api/v1/hc/label', {
    method: 'POST',
    body: {
      terminal: normalizeHcTerminalTarget(terminal),
      machine: machine ?? null,
      labels,
    },
  });
}

export async function remoteHcAttachRemoteSpace(
  input: AttachRemoteSpaceInput,
): Promise<AttachRemoteSpaceResult> {
  if (!getActiveRemoteHost()) {
    throw new Error('Not paired with a remote dudu host');
  }
  return gatewayFetchJson<AttachRemoteSpaceResult>('/api/v1/hc/attach-space', {
    method: 'POST',
    body: {
      machine: input.machine,
      terminal: normalizeHcTerminalTarget(input.terminal),
      displayName: input.displayName,
      slug: input.slug ?? null,
      reuseSpaceId: input.reuseSpaceId ?? null,
    },
    timeoutMs: 30_000,
  });
}

export function remoteListDirs(path?: string, machine?: string | null): Promise<DirectoryListing> {
  return gatewayFetchJson('/api/v1/fs/dirs', {
    method: 'POST',
    body: { path: path ?? null, machine: machine ?? null },
    timeoutMs: 20_000,
  });
}

export function remoteListDirEntries(
  path: string,
  machine?: string | null,
): Promise<DirEntriesListing> {
  return gatewayFetchJson('/api/v1/fs/entries', {
    method: 'POST',
    body: { path, machine: machine ?? null },
    timeoutMs: 20_000,
  });
}

export async function remoteRepoFiles(
  repo: string,
  machine?: string | null,
  limit?: number,
): Promise<string[]> {
  if (!getActiveRemoteHost()) {
    return [];
  }
  const result = await gatewayFetchJson<string[] | { files?: string[] }>('/api/v1/repo/files', {
    method: 'POST',
    body: {
      repo,
      machine: machine ?? null,
      limit: limit ?? null,
    },
  });
  if (Array.isArray(result)) {
    return result;
  }
  return Array.isArray(result?.files) ? result.files : [];
}

export async function remoteReadLocalFileBase64(
  path: string,
  machine?: string | null,
  maxBytes?: number,
): Promise<LocalFileBase64> {
  if (!getActiveRemoteHost()) {
    return { mime: 'application/octet-stream', dataBase64: '', bytes: 0 };
  }
  return gatewayFetchJson<LocalFileBase64>('/api/v1/files/base64', {
    method: 'POST',
    body: {
      path,
      machine: machine ?? null,
      maxBytes: maxBytes ?? null,
    },
  });
}

// ---------------------------------------------------------------------------
// Browser File Base64 Encoding, Optional >5MB Canvas Downscale & Upload
// ---------------------------------------------------------------------------

function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    const chunkSize = 0x8000;
    const chunks: string[] = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, i + chunkSize);
      chunks.push(String.fromCharCode(...sub));
    }
    return btoa(chunks.join(''));
  }
  // Node fallback
  const nodeBuf = (globalThis as unknown as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } })
    .Buffer;
  if (nodeBuf) {
    return nodeBuf.from(bytes).toString('base64');
  }
  return '';
}

async function maybeDownscaleLargeImage(file: File): Promise<{ blob: Blob; mime: string; name: string }> {
  const mime = file.type || 'application/octet-stream';
  const isResizableRaster = /^image\/(jpeg|jpg|png|webp|heic|heif)$/i.test(mime);
  if (
    !isResizableRaster ||
    file.size <= IMAGE_DOWNSCALE_THRESHOLD_BYTES ||
    typeof createImageBitmap !== 'function' ||
    typeof document === 'undefined'
  ) {
    return { blob: file, mime, name: file.name || 'attachment' };
  }

  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;
    const maxSide = Math.max(width, height);
    const scale = maxSide > IMAGE_MAX_DIMENSION_PX ? IMAGE_MAX_DIMENSION_PX / maxSide : 0.85;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return { blob: file, mime, name: file.name || 'attachment' };
    }
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    bitmap.close?.();

    const compressed = await new Promise<Blob | null>((resolve) => {
      if (typeof canvas.toBlob !== 'function') {
        resolve(null);
        return;
      }
      canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.84);
    });

    if (compressed && compressed.size > 0 && compressed.size < file.size) {
      const baseName = (file.name || 'photo').replace(/\.[^.]+$/, '');
      return {
        blob: compressed,
        mime: 'image/jpeg',
        name: `${baseName}.jpg`,
      };
    }
  } catch {
    // Fall back to original file bytes on any canvas/bitmap error
  }

  return { blob: file, mime, name: file.name || 'attachment' };
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    const ab = await blob.arrayBuffer();
    return new Uint8Array(ab);
  }
  if (typeof FileReader !== 'undefined') {
    return new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(new Uint8Array(reader.result));
        } else {
          resolve(new Uint8Array(0));
        }
      };
      reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
      reader.readAsArrayBuffer(blob);
    });
  }
  const ab = await new Response(blob).arrayBuffer();
  return new Uint8Array(ab);
}

export async function readBrowserFileAsBase64(
  file: File,
): Promise<{ name: string; mime: string; bytes: number; isImage: boolean; dataBase64: string }> {
  const rawName = file.name || 'attachment';
  const rawMime = file.type || '';
  const isRawImage =
    /^image\//i.test(rawMime) ||
    /\.(png|jpe?g|gif|webp|svg|bmp|ico|heic|avif|tiff?)$/i.test(rawName);
  if (!isRawImage && Number(file.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
    throw new Error(
      `Attachment "${rawName}" exceeds the ${Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024))} MiB limit`,
    );
  }

  const prepared = await maybeDownscaleLargeImage(file);
  if (Number(prepared.blob.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
    throw new Error(
      `Attachment "${prepared.name || rawName}" exceeds the ${Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024))} MiB limit`,
    );
  }
  const rawBytes = await readBlobBytes(prepared.blob);
  if (rawBytes.byteLength > MAX_ATTACHMENT_UPLOAD_BYTES) {
    throw new Error(
      `Attachment "${prepared.name || rawName}" exceeds the ${Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024))} MiB limit`,
    );
  }
  const dataBase64 = uint8ArrayToBase64(rawBytes);
  const isImage =
    /^image\//i.test(prepared.mime) ||
    /\.(png|jpe?g|gif|webp|svg|bmp|ico|heic|avif|tiff?)$/i.test(prepared.name);

  return {
    name: prepared.name || 'attachment',
    mime: prepared.mime || 'application/octet-stream',
    bytes: rawBytes.byteLength,
    isImage,
    dataBase64,
  };
}

export async function remoteUploadBrowserFile(
  file: File,
  opts?: UploadBrowserFileOptions,
): Promise<StagedAttachment> {
  const encoded = await readBrowserFileAsBase64(file);
  const cleanMachine = opts?.machine?.trim() || null;
  const cleanTerminal = opts?.terminal
    ? normalizeHcTerminalTarget(opts.terminal, cleanMachine)
    : null;
  const response = await gatewayFetchJson<Partial<StagedAttachment> & Record<string, unknown>>(
    '/api/v1/attachments/upload',
    {
      method: 'POST',
      timeoutMs: ATTACHMENT_UPLOAD_TIMEOUT_MS,
      body: {
        name: encoded.name,
        fileName: encoded.name,
        mime: encoded.mime,
        contentType: encoded.mime,
        bytes: encoded.bytes,
        isImage: encoded.isImage,
        dataBase64: encoded.dataBase64,
        projectSlug: opts?.projectSlug ?? null,
        destDir: opts?.destDir ?? null,
        machine: cleanMachine,
        terminal: cleanTerminal || null,
      },
    },
  );

  return {
    path: String(response.path ?? encoded.name),
    name: String(response.name ?? encoded.name),
    bytes: typeof response.bytes === 'number' ? response.bytes : encoded.bytes,
    isImage: typeof response.isImage === 'boolean' ? response.isImage : encoded.isImage,
  };
}

// ---------------------------------------------------------------------------
// Multiplexed Cursor WebSocket Client & Lockscreen Wake Recovery
// ---------------------------------------------------------------------------

function hasStreamSubscribers(): boolean {
  return (
    hcEventListeners.size > 0 ||
    ledgerChangedListeners.size > 0 ||
    workbenchEventListeners.size > 0
  );
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

export function closeRemoteWebSocket(): void {
  clearReconnectTimer();
  heartbeat?.stop();
  heartbeat = null;
  const ws = activeWs;
  activeWs = null;
  wsConnectedHostId = null;
  wsConnectedBaseUrl = null;
  wsConnectedToken = null;
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {
      // Ignore close errors
    }
  }
}

function scheduleReconnect(): void {
  clearReconnectTimer();
  if (!isRemoteModeActive() || streamStatus === 'unauthorized' || !hasStreamSubscribers()) {
    return;
  }
  const host = getActiveRemoteHost();
  if (!host) {
    setConnectionStatus('offline');
    return;
  }

  setConnectionStatus('reconnecting');
  const delayMs = Math.min(BACKOFF_MAX_MS, BACKOFF_INITIAL_MS * Math.pow(2, reconnectAttempt));
  reconnectAttempt += 1;

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectRemoteWebSocket(false);
  }, delayMs);
}

function emitHcEvent(payload: RemoteHcStreamEventPayload): void {
  for (const fn of Array.from(hcEventListeners)) {
    try {
      fn(payload);
    } catch {
      // Ignore subscriber errors
    }
  }
}

function emitLedgerChanged(payload: LedgerChangedEvent): void {
  for (const fn of Array.from(ledgerChangedListeners)) {
    try {
      fn(payload);
    } catch {
      // Ignore subscriber errors
    }
  }
}

function emitWorkbenchEvent(payload: WorkbenchEventPayload): void {
  for (const fn of Array.from(workbenchEventListeners)) {
    try {
      fn(payload);
    } catch {
      // Ignore subscriber errors
    }
  }
}

function notifyWakeStateRefresh(): void {
  emitLedgerChanged({ kind: 'other', paths: [] });
  emitHcEvent({ method: 'missed', params: null });
}

function ensureLifecycleWakeListeners(): void {
  if (lifecycleListenersBound) return;
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  lifecycleListenersBound = true;

  const handleWakeOrOnline = () => {
    if (!isRemoteModeActive()) return;
    const host = getActiveRemoteHost();
    if (!host || streamStatus === 'unauthorized') return;

    if (!hasStreamSubscribers()) return;
    if (
      activeWs &&
      (activeWs.readyState === WebSocket.CONNECTING || activeWs.readyState === WebSocket.OPEN)
    ) {
      if (heartbeat?.wake() === false) return;
    } else {
      connectRemoteWebSocket(true);
    }
    notifyWakeStateRefresh();
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      handleWakeOrOnline();
    } else {
      heartbeat?.suspend();
    }
  });

  window.addEventListener('online', () => {
    if (document.visibilityState !== 'hidden') handleWakeOrOnline();
  });
  window.addEventListener('gateway-active', handleWakeOrOnline);
}

export function getLastGatewaySeq(hostId?: string): number {
  const id = hostId ?? getActiveHostId();
  return lastSeqByHost.get(id) ?? 0;
}

export function connectRemoteWebSocket(forceImmediate = false): void {
  if (!isRemoteModeActive()) {
    closeRemoteWebSocket();
    setConnectionStatus('local');
    return;
  }

  const host = getActiveRemoteHost();
  if (!host) {
    closeRemoteWebSocket();
    setConnectionStatus('offline');
    return;
  }

  if (!forceImmediate && (streamStatus === 'unauthorized' || reconnectTimer !== null)) {
    return;
  }

  if (typeof WebSocket === 'undefined') {
    return;
  }

  ensureLifecycleWakeListeners();

  // Reuse existing connecting/open socket for the exact same host, URL, and token
  if (
    activeWs &&
    wsConnectedHostId === host.id &&
    wsConnectedBaseUrl === host.baseUrl &&
    wsConnectedToken === host.token &&
    (activeWs.readyState === 0 || activeWs.readyState === 1)
  ) {
    return;
  }

  closeRemoteWebSocket();

  const wsBase = toWebSocketBaseUrl(host.baseUrl);
  const lastSeq = lastSeqByHost.get(host.id) ?? 0;
  const wsUrl = `${wsBase}/api/v1/ws?token=${encodeURIComponent(host.token)}&lastSeq=${lastSeq}`;

  setConnectionStatus(reconnectAttempt > 0 || streamStatus === 'reconnecting' ? 'reconnecting' : 'connecting');

  let socket: WebSocket;
  try {
    socket = new WebSocket(wsUrl);
  } catch {
    scheduleReconnect();
    return;
  }

  activeWs = socket;
  wsConnectedHostId = host.id;
  wsConnectedBaseUrl = host.baseUrl;
  wsConnectedToken = host.token;
  const socketEpoch = hostEpoch;
  const socketHostId = host.id;
  const isActiveSocket = (): boolean =>
    activeWs === socket && hostEpoch === socketEpoch && getActiveHostId() === socketHostId;

  const failSocket = (retryImmediately: boolean) => {
    if (!isActiveSocket()) return;
    closeRemoteWebSocket();
    if (retryImmediately && hasStreamSubscribers()) {
      setConnectionStatus('reconnecting');
      connectRemoteWebSocket(true);
    } else {
      scheduleReconnect();
    }
  };
  const socketHeartbeat = watchGatewaySocket(socket, failSocket);
  heartbeat = socketHeartbeat;

  socket.onopen = () => {
    if (!isActiveSocket()) return;
    socketHeartbeat.opened();
    const seq = lastSeqByHost.get(host.id) ?? 0;
    try {
      socket.send(
        JSON.stringify({
          type: 'auth',
          token: host.token,
          lastSeq: seq,
        }),
      );
    } catch {
      failSocket(false);
    }
  };

  const confirmStream = (businessFrame = false) => {
    if (businessFrame) socketHeartbeat.traffic();
    if (streamStatus === 'connected') return;
    reconnectAttempt = 0;
    socketHeartbeat.ready();
    touchHostConnectedAt(host.id);
    setConnectionStatus('connected');
  };

  const recordCursor = (seq: unknown, reset = false) => {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || !isActiveSocket()) return;
    if (reset || seq > getLastGatewaySeq(host.id)) lastSeqByHost.set(host.id, seq);
  };

  socket.onmessage = (event: MessageEvent) => {
    if (!isActiveSocket()) return;
    if (typeof event.data !== 'string') return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(event.data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const msgType = String(msg.type ?? msg.event ?? '');

    if (
      msgType === 'unauthorized' ||
      msg.code === 401 ||
      (msgType === 'error' &&
        /unauth|revoked|invalid.*token|forbidden/i.test(String(msg.message ?? msg.error ?? '')))
    ) {
      closeRemoteWebSocket();
      setConnectionStatus('unauthorized');
      return;
    }

    if (msgType === 'ping') {
      try {
        socket.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
        socketHeartbeat.traffic();
      } catch {
        failSocket(false);
      }
      return;
    }
    if (msgType === 'pong') {
      socketHeartbeat.pong(msg.ts);
      return;
    }

    if (msgType === 'auth_ok' || msgType === 'welcome' || msgType === 'ready') {
      confirmStream();
      if (msg.missed === true || msg.resync === true) {
        notifyWakeStateRefresh();
        recordCursor(msg.seq, true);
      } else if (lastSeq === 0 && getLastGatewaySeq(host.id) === 0) {
        // The gateway skips replay for a new subscription. Only then is ready.seq its baseline.
        recordCursor(msg.seq);
      }
      return;
    }

    if (msgType === 'missed' || msgType === 'resync') {
      confirmStream(true);
      notifyWakeStateRefresh();
      recordCursor(msg.seq, true);
      return;
    }

    const nested = msg.payload ?? msg.data;
    const inner = nested && typeof nested === 'object' ? nested as Record<string, unknown> : msg;
    if (msgType === 'hc_event' || msgType === 'hc://event') {
      const validEvent = typeof inner.method === 'string';
      if (validEvent) confirmStream(true);
      if (inner !== msg) {
        emitHcEvent(inner as RemoteHcStreamEventPayload);
      } else {
        emitHcEvent({
          method: typeof msg.method === 'string' ? msg.method : 'event',
          params: msg.params && typeof msg.params === 'object'
            ? msg.params as RemoteHcStreamEventPayload['params'] : null,
        });
      }
      if (validEvent) recordCursor(msg.seq);
      return;
    }

    if (msgType === 'ledger_changed' || msgType === 'ledger://changed') {
      const kindRaw = String(inner.kind ?? 'other');
      const kind: LedgerChangedEvent['kind'] =
        kindRaw === 'tasks' ||
        kindRaw === 'pms' ||
        kindRaw === 'projects' ||
        kindRaw === 'quick'
          ? kindRaw
          : 'other';
      const paths = Array.isArray(inner.paths) ? inner.paths.map(String) : [];
      const validEvent = typeof inner.kind === 'string';
      if (validEvent) confirmStream(true);
      emitLedgerChanged({ kind, paths });
      if (validEvent) recordCursor(msg.seq);
      return;
    }

    if (msgType === 'workbench_event' || msgType === 'workbench://event') {
      const op = typeof inner.op === 'string' ? inner.op.trim() : '';
      const sessionId =
        typeof inner.sessionId === 'string'
          ? inner.sessionId.trim()
          : typeof inner.session === 'string'
            ? inner.session.trim()
            : '';
      const validEvent = Boolean(op && sessionId);
      if (validEvent) {
        confirmStream(true);
        emitWorkbenchEvent({
          ...(inner as Record<string, unknown>),
          op,
          sessionId,
        } as WorkbenchEventPayload);
        recordCursor(msg.seq);
      }
    }
  };

  socket.onerror = () => {
    // Browser fires onclose immediately after onerror; handle transition in onclose
  };

  socket.onclose = (ev: CloseEvent) => {
    if (!isActiveSocket()) return;
    closeRemoteWebSocket();

    if (ev && (ev.code === 4001 || ev.code === 4401 || ev.code === 1008)) {
      setConnectionStatus('unauthorized');
      return;
    }

    if (streamStatus === 'unauthorized') {
      return;
    }

    if (hasStreamSubscribers() && isRemoteModeActive() && getActiveRemoteHost()) {
      scheduleReconnect();
    } else if (isRemoteModeActive()) {
      setConnectionStatus('offline');
    } else {
      setConnectionStatus('local');
    }
  };
}

export async function remoteOnHcEvent(
  handler: (payload: RemoteHcStreamEventPayload) => void,
): Promise<() => void> {
  hcEventListeners.add(handler);
  if (isRemoteModeActive() && getActiveRemoteHost()) {
    connectRemoteWebSocket(false);
  }
  return () => {
    hcEventListeners.delete(handler);
    if (!hasStreamSubscribers()) {
      closeRemoteWebSocket();
    }
  };
}

export async function remoteOnLedgerChanged(
  handler: (payload: LedgerChangedEvent) => void,
): Promise<() => void> {
  ledgerChangedListeners.add(handler);
  if (isRemoteModeActive() && getActiveRemoteHost()) {
    connectRemoteWebSocket(false);
  }
  return () => {
    ledgerChangedListeners.delete(handler);
    if (!hasStreamSubscribers()) {
      closeRemoteWebSocket();
    }
  };
}

export async function remoteOnWorkbenchEvent(
  handler: (payload: WorkbenchEventPayload) => void,
): Promise<() => void> {
  workbenchEventListeners.add(handler);
  if (isRemoteModeActive() && getActiveRemoteHost()) {
    connectRemoteWebSocket(false);
  }
  return () => {
    workbenchEventListeners.delete(handler);
    if (!hasStreamSubscribers()) {
      closeRemoteWebSocket();
    }
  };
}

/**
 * Resets in-memory state, cursors, and open sockets for isolated unit tests.
 */
export function resetRemoteBridgeForTests(): void {
  closeRemoteWebSocket();
  memoryStorage.clear();
  if (hasUsableLocalStorage()) {
    try {
      localStorage.removeItem(HOSTS_STORAGE_KEY);
      localStorage.removeItem(ACTIVE_HOST_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
  lastSeqByHost.clear();
  etagResponseCache.clear();
  connectionListeners.clear();
  hostChangeListeners.clear();
  hcEventListeners.clear();
  ledgerChangedListeners.clear();
  workbenchEventListeners.clear();
  hostEpoch = 0;
  reconnectAttempt = 0;
  clearHttpReachability();
  lastPublishedStatus = 'local';
  statusInitialized = false;
  streamStatus = 'local';
}

export const remoteGatewayBridge = {
  isAndroidPlatform,
  isIosOrMobilePlatform,
  defaultDeviceName,
  isRemoteModeActive,
  getWebGatewayOriginFallback,
  consumeWebPairParamsFromLocation,
  normalizeGatewayUrl,
  validateAndNormalizeGatewayUrl,
  normalizeHcTerminalTarget,
  parseDuduDeepLink,
  listRemoteHosts,
  getActiveHostId,
  getActiveHostEpoch,
  onActiveHostChange,
  getActiveRemoteHost,
  setActiveHostId,
  addOrUpdateRemoteHost,
  updateRemoteHost,
  removeRemoteHost,
  revokeRemoteHostToken,
  unpairAndRemoveRemoteHost,
  getConnectionStatus,
  onConnectionStatusChange,
  checkGatewayHealth,
  pairWithGateway,
  connectRemoteWebSocket,
  closeRemoteWebSocket,
  getLastGatewaySeq,
  appBootstrap: remoteAppBootstrap,
  pmState: remotePmState,
  pmTokens: remotePmTokens,
  pmRemoteStates: remotePmRemoteStates,
  pmProjectQuery: remotePmProjectQuery,
  pmQuickQuery: remotePmQuickQuery,
  pmHelperSession: remotePmHelperSession,
  pmApprovalGet: remotePmApprovalGet,
  pmApprovalDecide: remotePmApprovalDecide,
  pmExec: remotePmExec,
  pmSetupStatus: remotePmSetupStatus,
  pmSetupRun: remotePmSetupRun,
  hcTerminals: remoteHcTerminals,
  hcRead: remoteHcRead,
  hcSend: remoteHcSend,
  hcKeys: remoteHcKeys,
  hcAnswerQuestion: remoteHcAnswerQuestion,
  hcInterrupt: remoteHcInterrupt,
  hcSpawnWorkbenchShell: remoteHcSpawnWorkbenchShell,
  hcVerifyWorkbenchShell: remoteHcVerifyWorkbenchShell,
  hcCloseWorkbenchShell: remoteHcCloseWorkbenchShell,
  openWorkbenchPty: remoteOpenWorkbenchPty,
  pmStopTurn: remotePmStopTurn,
  hcLabel: remoteHcLabel,
  hcAttachRemoteSpace: remoteHcAttachRemoteSpace,
  listDirEntries: remoteListDirEntries,
  repoFiles: remoteRepoFiles,
  readLocalFileBase64: remoteReadLocalFileBase64,
  uploadBrowserFile: remoteUploadBrowserFile,
  onHcEvent: remoteOnHcEvent,
  onLedgerChanged: remoteOnLedgerChanged,
  onWorkbenchEvent: remoteOnWorkbenchEvent,
} as const;

export default remoteGatewayBridge;
