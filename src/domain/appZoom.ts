export const APP_ZOOM_STORAGE_KEY = 'dudu.appZoom.v1';
export const APP_ZOOM_MIN = 0.5;
export const APP_ZOOM_MAX = 2.0;
export const APP_ZOOM_DEFAULT = 1.0;
export const APP_ZOOM_STEPS = [
  0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 2.0,
] as const;

export type AppZoomAction = 'in' | 'out' | 'reset';

export function clampAppZoom(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return APP_ZOOM_DEFAULT;
  const clamped = Math.min(APP_ZOOM_MAX, Math.max(APP_ZOOM_MIN, zoom));
  return Math.round(clamped * 100) / 100;
}

export function formatAppZoomPercent(zoom: number): string {
  return `${Math.round(clampAppZoom(zoom) * 100)}%`;
}

export function stepAppZoom(current: number, direction: 'in' | 'out'): number {
  const cur = clampAppZoom(current);
  const eps = 0.005;
  if (direction === 'in') {
    for (const step of APP_ZOOM_STEPS) {
      if (step > cur + eps) return step;
    }
    return APP_ZOOM_STEPS[APP_ZOOM_STEPS.length - 1];
  }
  for (let i = APP_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (APP_ZOOM_STEPS[i] < cur - eps) return APP_ZOOM_STEPS[i];
  }
  return APP_ZOOM_STEPS[0];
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

export function readStoredAppZoom(storage: Storage | null = getDefaultStorage()): number {
  if (!storage) return APP_ZOOM_DEFAULT;
  try {
    const raw = storage.getItem(APP_ZOOM_STORAGE_KEY);
    if (!raw) return APP_ZOOM_DEFAULT;
    const parsed = Number(raw);
    return clampAppZoom(parsed);
  } catch {
    return APP_ZOOM_DEFAULT;
  }
}

export function saveStoredAppZoom(
  zoom: number,
  storage: Storage | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    const clamped = clampAppZoom(zoom);
    if (Math.abs(clamped - APP_ZOOM_DEFAULT) < 0.005) {
      storage.removeItem(APP_ZOOM_STORAGE_KEY);
    } else {
      storage.setItem(APP_ZOOM_STORAGE_KEY, String(clamped));
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

export function isMacDesktopPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = String(navigator.platform || '');
  const ua = String(navigator.userAgent || '');
  if (/iphone|ipad|ipod|android/i.test(ua)) return false;
  return /mac/i.test(platform) || /macintosh|mac os x/i.test(ua);
}

export function isTerminalKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    classList?: { contains?: (cls: string) => boolean };
    closest?: (selector: string) => unknown;
  };
  if (el.classList && typeof el.classList.contains === 'function') {
    if (el.classList.contains('xterm') || el.classList.contains('xterm-helper-textarea')) {
      return true;
    }
  }
  if (typeof el.closest === 'function') {
    if (el.closest('.xterm, [data-testid="workbench-terminal-view"]')) {
      return true;
    }
  }
  return false;
}

export type AppZoomKeyEventLike = Pick<
  KeyboardEvent,
  'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'
> & {
  defaultPrevented?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: EventTarget | null;
  getModifierState?: (keyArg: string) => boolean;
};

/**
 * Match desktop application zoom shortcuts:
 * - macOS: ⌘= / ⌘+ (Shift+=) / ⌘Numpad+, ⌘- / ⌘Numpad-, ⌘0 / ⌘Numpad0
 * - Windows/Linux: Ctrl+= / Ctrl++ / Ctrl+Numpad+, Ctrl+- / Ctrl+Numpad-, Ctrl+0 / Ctrl+Numpad0
 *
 * Conflict guards:
 * - Never fires if already handled (`defaultPrevented`), during IME composition, or with Alt/AltGraph.
 * - On macOS, requires `metaKey && !ctrlKey` so terminal `Ctrl+-` (undo / 0x1f) is untouched.
 * - On Windows/Linux, ignores events originating inside an xterm terminal so `Ctrl+-` / `Ctrl+0`
 *   remain available to interactive shell / vim / emacs / tmux sessions.
 */
export function matchAppZoomShortcut(
  e: AppZoomKeyEventLike,
  isMac: boolean = isMacDesktopPlatform(),
): AppZoomAction | null {
  if (e.defaultPrevented) return null;
  if (e.isComposing || e.keyCode === 229) return null;
  if (e.altKey) return null;
  if (typeof e.getModifierState === 'function' && e.getModifierState('AltGraph')) {
    return null;
  }

  const hasPrimaryModifier = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!hasPrimaryModifier) return null;

  if (!isMac && isTerminalKeyboardTarget(e.target ?? null)) {
    return null;
  }

  const key = String(e.key ?? '');
  const code = String(e.code ?? '');

  if (key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd') {
    return 'in';
  }
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') {
    return 'out';
  }
  if (!e.shiftKey && (key === '0' || code === 'Digit0' || code === 'Numpad0')) {
    return 'reset';
  }
  return null;
}

export function formatAppZoomShortcuts(isMac: boolean): {
  zoomIn: string;
  zoomOut: string;
  zoomReset: string;
} {
  if (isMac) {
    return {
      zoomIn: '⌘ = / ⌘ +',
      zoomOut: '⌘ -',
      zoomReset: '⌘ 0',
    };
  }
  return {
    zoomIn: 'Ctrl+= / Ctrl++',
    zoomOut: 'Ctrl+-',
    zoomReset: 'Ctrl+0',
  };
}
