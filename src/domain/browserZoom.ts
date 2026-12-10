import type { WorkbenchFrameElement } from '../bridge/types';

export const BROWSER_ZOOM_STORAGE_KEY = 'dudu.workbenchBrowserZoom.v1';
export const BROWSER_ZOOM_STEPS = [
  0.5, 0.67, 0.75, 0.8, 0.85, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0,
] as const;
export const BROWSER_ZOOM_MIN = 0.35;
export const BROWSER_ZOOM_MAX = 2.0;
export const BROWSER_ZOOM_FIT_REFERENCE_WIDTH = 1280;
const MAX_STORED_ZOOM_ORIGINS = 64;

export type BrowserZoomMode = 'manual' | 'fit';
export type BrowserViewportPreset = 'auto' | '1280' | '390';

export type BrowserShortcutAction =
  | 'zoom_in'
  | 'zoom_out'
  | 'zoom_reset'
  | 'zoom_fit'
  | 'focus_address'
  | 'toggle_annotate'
  | 'reload'
  | 'hard_reload';

export interface StoredBrowserZoomPref {
  mode: BrowserZoomMode;
  zoom: number;
  viewport: BrowserViewportPreset;
  updatedAt: number;
}

export interface DisplayUrlParts {
  host: string;
  path: string;
  protocol: string;
}

export interface EffectiveViewportLayout {
  /** Zoom factor applied to native WKWebView (`setPageZoom`) or iframe CSS transform. */
  effectiveZoom: number;
  /** Optional explicit container width in CSS px when viewport is narrowed (e.g. 390px or wide 1280px). */
  frameWidthPx: number | null;
  /** True when the preview frame is horizontally centered inside a recessed canvas backdrop. */
  centered: boolean;
  /** Logical layout width used by iframe CSS inverse-scale compensation when in 1280px preset. */
  iframeLogicalWidthPx: number | null;
}

export function clampBrowserZoom(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return 1.0;
  const clamped = Math.min(BROWSER_ZOOM_MAX, Math.max(BROWSER_ZOOM_MIN, zoom));
  return Math.round(clamped * 100) / 100;
}

export function formatZoomPercent(zoom: number): string {
  return `${Math.round(clampBrowserZoom(zoom) * 100)}%`;
}

export function stepBrowserZoom(current: number, direction: 'in' | 'out'): number {
  const cur = clampBrowserZoom(current);
  const eps = 0.005;
  if (direction === 'in') {
    for (const step of BROWSER_ZOOM_STEPS) {
      if (step > cur + eps) return step;
    }
    return BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1];
  }
  for (let i = BROWSER_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (BROWSER_ZOOM_STEPS[i] < cur - eps) return BROWSER_ZOOM_STEPS[i];
  }
  return BROWSER_ZOOM_STEPS[0];
}

export function computeFitZoom(
  containerWidth: number,
  referenceWidth: number = BROWSER_ZOOM_FIT_REFERENCE_WIDTH,
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 1.0;
  const refW = Number.isFinite(referenceWidth) && referenceWidth > 0
    ? referenceWidth
    : BROWSER_ZOOM_FIT_REFERENCE_WIDTH;
  const ratio = Math.min(1.0, Math.max(BROWSER_ZOOM_MIN, containerWidth / refW));
  return Math.round(ratio * 100) / 100;
}

export function computeEffectiveViewportLayout(opts: {
  mode: BrowserZoomMode;
  manualZoom: number;
  viewport: BrowserViewportPreset;
  containerWidth: number;
}): EffectiveViewportLayout {
  const availW = Number.isFinite(opts.containerWidth) && opts.containerWidth > 0
    ? opts.containerWidth
    : 0;

  if (opts.viewport === '390') {
    const targetW = availW > 0 ? Math.min(390, Math.max(240, Math.round(availW))) : 390;
    const z = opts.mode === 'fit' ? 1.0 : clampBrowserZoom(opts.manualZoom);
    return {
      effectiveZoom: z,
      frameWidthPx: targetW,
      centered: true,
      iframeLogicalWidthPx: null,
    };
  }

  if (opts.viewport === '1280') {
    if (availW >= 1280) {
      return {
        effectiveZoom: opts.mode === 'fit' ? 1.0 : clampBrowserZoom(opts.manualZoom),
        frameWidthPx: 1280,
        centered: true,
        iframeLogicalWidthPx: 1280,
      };
    }
    // Side panel is narrower than 1280px: scale down proportionally so CSS layout width is 1280px.
    const fit1280 = availW > 0 ? computeFitZoom(availW, 1280) : 0.75;
    const z = opts.mode === 'fit' ? fit1280 : Math.min(clampBrowserZoom(opts.manualZoom), fit1280);
    return {
      effectiveZoom: clampBrowserZoom(z),
      frameWidthPx: null,
      centered: false,
      iframeLogicalWidthPx: 1280,
    };
  }

  // 'auto' responsive viewport
  const z =
    opts.mode === 'fit'
      ? computeFitZoom(availW, BROWSER_ZOOM_FIT_REFERENCE_WIDTH)
      : clampBrowserZoom(opts.manualZoom);
  return {
    effectiveZoom: z,
    frameWidthPx: null,
    centered: false,
    iframeLogicalWidthPx: opts.mode === 'fit' && availW > 0 && availW < 1280 ? 1280 : null,
  };
}

export function extractZoomOriginKey(rawUrl: string): string {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin.toLowerCase();
    }
    if (parsed.protocol === 'dudu-wb:') {
      return `dudu-wb://${parsed.host.toLowerCase()}`;
    }
    return '';
  } catch {
    return '';
  }
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return (globalThis as unknown as { localStorage?: Storage }).localStorage ?? null;
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return null;
}

function normalizeViewportPreset(raw: unknown): BrowserViewportPreset {
  if (raw === '1280' || raw === '390') return raw;
  return 'auto';
}

export function readStoredBrowserZoomMap(
  storage: Storage | null = getDefaultStorage(),
): Record<string, StoredBrowserZoomPref> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(BROWSER_ZOOM_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, StoredBrowserZoomPref> = {};
    for (const [origin, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const mode: BrowserZoomMode = obj.mode === 'fit' ? 'fit' : 'manual';
      const zoom = clampBrowserZoom(typeof obj.zoom === 'number' ? obj.zoom : 1.0);
      const viewport = normalizeViewportPreset(obj.viewport);
      const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
        ? obj.updatedAt
        : 0;
      out[origin] = { mode, zoom, viewport, updatedAt };
    }
    return out;
  } catch {
    return {};
  }
}

export function readBrowserZoomForUrl(
  rawUrl: string,
  storage: Storage | null = getDefaultStorage(),
): StoredBrowserZoomPref {
  const key = extractZoomOriginKey(rawUrl);
  if (!key) {
    return { mode: 'manual', zoom: 1.0, viewport: 'auto', updatedAt: 0 };
  }
  const map = readStoredBrowserZoomMap(storage);
  return (
    map[key] ?? {
      mode: 'manual',
      zoom: 1.0,
      viewport: 'auto',
      updatedAt: 0,
    }
  );
}

export function saveBrowserZoomForUrl(
  rawUrl: string,
  pref: { mode: BrowserZoomMode; zoom: number; viewport?: BrowserViewportPreset },
  storage: Storage | null = getDefaultStorage(),
): void {
  const key = extractZoomOriginKey(rawUrl);
  if (!key || !storage) return;
  try {
    const map = readStoredBrowserZoomMap(storage);
    const prev = map[key];
    const nextEntry: StoredBrowserZoomPref = {
      mode: pref.mode === 'fit' ? 'fit' : 'manual',
      zoom: clampBrowserZoom(pref.zoom),
      viewport: pref.viewport ?? prev?.viewport ?? 'auto',
      updatedAt: Date.now(),
    };
    // Keep storage clean when back to default 100% auto mode
    if (
      nextEntry.mode === 'manual' &&
      Math.abs(nextEntry.zoom - 1.0) < 0.005 &&
      nextEntry.viewport === 'auto'
    ) {
      delete map[key];
    } else {
      map[key] = nextEntry;
    }

    const keys = Object.keys(map);
    if (keys.length > MAX_STORED_ZOOM_ORIGINS) {
      keys
        .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
        .slice(0, keys.length - MAX_STORED_ZOOM_ORIGINS)
        .forEach((k) => {
          delete map[k];
        });
    }
    storage.setItem(BROWSER_ZOOM_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota or storage errors
  }
}

export function splitDisplayUrl(rawUrl: string): DisplayUrlParts {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    return { host: '', path: '', protocol: '' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'dudu-wb:') {
      const segments = parsed.pathname.split('/').filter(Boolean);
      const filePart = segments.length >= 3 ? `/${segments.slice(2).join('/')}` : parsed.pathname;
      return {
        host: 'local-preview',
        path: filePart === '/' ? '' : `${filePart}${parsed.search}${parsed.hash}`,
        protocol: parsed.protocol,
      };
    }
    const host = parsed.host || trimmed;
    const rawPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const path = rawPath === '/' ? '' : rawPath;
    return {
      host,
      path,
      protocol: parsed.protocol,
    };
  } catch {
    const stripped = trimmed.replace(/^https?:\/\//i, '');
    const slashIdx = stripped.indexOf('/');
    if (slashIdx === -1) {
      return { host: stripped, path: '', protocol: '' };
    }
    const host = stripped.slice(0, slashIdx);
    const rest = stripped.slice(slashIdx);
    return {
      host,
      path: rest === '/' ? '' : rest,
      protocol: '',
    };
  }
}

export function matchBrowserShortcutKeyEvent(
  e: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
): BrowserShortcutAction | null {
  if (e.altKey || !(e.metaKey || e.ctrlKey)) return null;
  const key = String(e.key || '');
  const code = String(e.code || '');

  if (key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd') {
    return 'zoom_in';
  }
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') {
    return 'zoom_out';
  }
  if (key === '0' || code === 'Digit0' || code === 'Numpad0') {
    return e.shiftKey ? 'zoom_fit' : 'zoom_reset';
  }
  const lower = key.toLowerCase();
  if (lower === 'l' && !e.shiftKey) {
    return 'focus_address';
  }
  if (lower === 'c' && e.shiftKey) {
    return 'toggle_annotate';
  }
  if (lower === 'r') {
    return e.shiftKey ? 'hard_reload' : 'reload';
  }
  return null;
}

export function findHoveredFrameElement(
  normX: number,
  normY: number,
  elements: readonly WorkbenchFrameElement[] | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
): WorkbenchFrameElement | null {
  if (!Array.isArray(elements) || elements.length === 0) return null;
  const vw = Math.max(1, Number(viewportWidth) || 1);
  const vh = Math.max(1, Number(viewportHeight) || 1);
  const px = Math.min(1, Math.max(0, normX)) * vw;
  const py = Math.min(1, Math.max(0, normY)) * vh;
  const pad = 2;

  let best: WorkbenchFrameElement | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const el of elements) {
    if (!el || !el.ref || !Number.isFinite(el.w) || !Number.isFinite(el.h) || el.w <= 0 || el.h <= 0) {
      continue;
    }
    if (
      px >= el.x - pad &&
      px <= el.x + el.w + pad &&
      py >= el.y - pad &&
      py <= el.y + el.h + pad
    ) {
      const area = el.w * el.h;
      if (area < bestArea) {
        bestArea = area;
        best = el;
      }
    }
  }
  return best;
}

export function elementToNormalizedBox(
  el: Pick<WorkbenchFrameElement, 'x' | 'y' | 'w' | 'h'>,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number; width: number; height: number } {
  const vw = Math.max(1, Number(viewportWidth) || 1);
  const vh = Math.max(1, Number(viewportHeight) || 1);
  const x1 = Math.min(1, Math.max(0, el.x / vw));
  const y1 = Math.min(1, Math.max(0, el.y / vh));
  const x2 = Math.min(1, Math.max(x1, (el.x + el.w) / vw));
  const y2 = Math.min(1, Math.max(y1, (el.y + el.h) / vh));
  return {
    left: x1,
    top: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  };
}
