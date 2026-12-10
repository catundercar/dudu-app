import { describe, expect, it } from 'vitest';
import {
  BROWSER_ZOOM_STORAGE_KEY,
  clampBrowserZoom,
  computeEffectiveViewportLayout,
  computeFitZoom,
  elementToNormalizedBox,
  extractZoomOriginKey,
  findHoveredFrameElement,
  formatZoomPercent,
  matchBrowserShortcutKeyEvent,
  readBrowserZoomForUrl,
  saveBrowserZoomForUrl,
  splitDisplayUrl,
  stepBrowserZoom,
} from '../browserZoom';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('browserZoom domain engine', () => {
  it('clamps, formats, steps zoom cleanly and calculates Fit ratios for narrow sidebars', () => {
    expect(clampBrowserZoom(0.1)).toBe(0.35);
    expect(clampBrowserZoom(4.2)).toBe(2.0);
    expect(clampBrowserZoom(Number.NaN)).toBe(1.0);
    expect(formatZoomPercent(0.85)).toBe('85%');
    expect(formatZoomPercent(1.25)).toBe('125%');

    expect(stepBrowserZoom(1.0, 'out')).toBe(0.9);
    expect(stepBrowserZoom(0.9, 'out')).toBe(0.85);
    expect(stepBrowserZoom(0.85, 'in')).toBe(0.9);
    expect(stepBrowserZoom(1.0, 'in')).toBe(1.1);
    expect(stepBrowserZoom(2.0, 'in')).toBe(2.0);
    expect(stepBrowserZoom(0.5, 'out')).toBe(0.5);

    expect(computeFitZoom(640, 1280)).toBe(0.5);
    expect(computeFitZoom(480, 1280)).toBe(0.38);
    expect(computeFitZoom(320, 1280)).toBe(0.35);
    expect(computeFitZoom(1440, 1280)).toBe(1.0);
  });

  it('persists per-origin zoom and viewport preferences in localStorage independently', () => {
    const storage = createMemoryStorage();
    expect(extractZoomOriginKey('http://localhost:5173/settings/workbench?a=1')).toBe(
      'http://localhost:5173',
    );
    expect(extractZoomOriginKey('https://Docs.Example.com/guide')).toBe(
      'https://docs.example.com',
    );

    saveBrowserZoomForUrl(
      'http://localhost:5173/settings',
      { mode: 'manual', zoom: 0.85, viewport: 'auto' },
      storage,
    );
    saveBrowserZoomForUrl(
      'http://localhost:3000/dashboard',
      { mode: 'fit', zoom: 0.75, viewport: '1280' },
      storage,
    );

    // Same origin different path inherits saved preference
    expect(readBrowserZoomForUrl('http://localhost:5173/other/page', storage)).toMatchObject({
      mode: 'manual',
      zoom: 0.85,
      viewport: 'auto',
    });
    expect(readBrowserZoomForUrl('http://localhost:3000/home', storage)).toMatchObject({
      mode: 'fit',
      zoom: 0.75,
      viewport: '1280',
    });

    // Resetting an origin back to 100% auto prunes its entry cleanly
    saveBrowserZoomForUrl(
      'http://localhost:5173/settings',
      { mode: 'manual', zoom: 1.0, viewport: 'auto' },
      storage,
    );
    const raw = JSON.parse(storage.getItem(BROWSER_ZOOM_STORAGE_KEY) || '{}') as Record<
      string,
      unknown
    >;
    expect(raw['http://localhost:5173']).toBeUndefined();
    expect(raw['http://localhost:3000']).toBeDefined();
  });

  it('computes effective layout for auto, 1280, and 390 viewport presets', () => {
    // 390px centered narrow mobile viewport
    expect(
      computeEffectiveViewportLayout({
        mode: 'manual',
        manualZoom: 1.0,
        viewport: '390',
        containerWidth: 560,
      }),
    ).toEqual({
      effectiveZoom: 1.0,
      frameWidthPx: 390,
      centered: true,
      iframeLogicalWidthPx: null,
    });

    // 1280px desktop preset inside a 640px side panel scales proportionally to 50%
    expect(
      computeEffectiveViewportLayout({
        mode: 'fit',
        manualZoom: 1.0,
        viewport: '1280',
        containerWidth: 640,
      }),
    ).toEqual({
      effectiveZoom: 0.5,
      frameWidthPx: null,
      centered: false,
      iframeLogicalWidthPx: 1280,
    });

    // Auto responsive preset with manual 85% zoom
    expect(
      computeEffectiveViewportLayout({
        mode: 'manual',
        manualZoom: 0.85,
        viewport: 'auto',
        containerWidth: 520,
      }),
    ).toEqual({
      effectiveZoom: 0.85,
      frameWidthPx: null,
      centered: false,
      iframeLogicalWidthPx: null,
    });
  });

  it('splits URL into clean host + path without http:// prefix or trailing slash noise', () => {
    expect(splitDisplayUrl('http://localhost:5173/settings/workbench')).toEqual({
      host: 'localhost:5173',
      path: '/settings/workbench',
      protocol: 'http:',
    });
    expect(splitDisplayUrl('http://localhost:5173/')).toEqual({
      host: 'localhost:5173',
      path: '',
      protocol: 'http:',
    });
    expect(splitDisplayUrl('https://cursor.com/docs/browser?v=2#zoom')).toEqual({
      host: 'cursor.com',
      path: '/docs/browser?v=2#zoom',
      protocol: 'https:',
    });
    expect(splitDisplayUrl('dudu-wb://localhost/session/wb_12/report.html')).toEqual({
      host: 'local-preview',
      path: '/report.html',
      protocol: 'dudu-wb:',
    });
  });

  it('matches browser-panel shortcuts accurately for zoom, address focus, annotate, and reload', () => {
    const base = { altKey: false, ctrlKey: false, metaKey: true, shiftKey: false };
    expect(matchBrowserShortcutKeyEvent({ ...base, key: '=', code: 'Equal' })).toBe('zoom_in');
    expect(matchBrowserShortcutKeyEvent({ ...base, key: '+', code: 'Equal', shiftKey: true })).toBe(
      'zoom_in',
    );
    expect(matchBrowserShortcutKeyEvent({ ...base, key: '-', code: 'Minus' })).toBe('zoom_out');
    expect(matchBrowserShortcutKeyEvent({ ...base, key: '0', code: 'Digit0' })).toBe('zoom_reset');
    expect(
      matchBrowserShortcutKeyEvent({ ...base, key: '0', code: 'Digit0', shiftKey: true }),
    ).toBe('zoom_fit');
    expect(matchBrowserShortcutKeyEvent({ ...base, key: 'l', code: 'KeyL' })).toBe('focus_address');
    expect(
      matchBrowserShortcutKeyEvent({ ...base, key: 'C', code: 'KeyC', shiftKey: true }),
    ).toBe('toggle_annotate');
    expect(matchBrowserShortcutKeyEvent({ ...base, key: 'r', code: 'KeyR' })).toBe('reload');
    expect(
      matchBrowserShortcutKeyEvent({ ...base, key: 'R', code: 'KeyR', shiftKey: true }),
    ).toBe('hard_reload');
    // Plain Cmd+C (copy) MUST NOT trigger toggle_annotate
    expect(matchBrowserShortcutKeyEvent({ ...base, key: 'c', code: 'KeyC' })).toBeNull();
  });

  it('keeps hovered element hit-testing and highlight box normalized accurately at non-100% zoom', () => {
    // At 75% WKWebView pageZoom in a 600x450 panel, CSS viewport is 800x600.
    const zoomedElements = [
      { ref: '@e1', role: 'region', name: 'Card', x: 40, y: 40, w: 720, h: 400 },
      { ref: '@e2', role: 'button', name: 'Save', x: 640, y: 480, w: 120, h: 36 },
    ];
    // Pointer at normalized (0.85, 0.83) -> CSS (680, 498) -> hits @e2 (640..760, 480..516)
    const hit75 = findHoveredFrameElement(0.85, 0.83, zoomedElements, 800, 600);
    expect(hit75?.ref).toBe('@e2');
    const box75 = elementToNormalizedBox(hit75!, 800, 600);
    expect(box75.left).toBeCloseTo(640 / 800, 4);
    expect(box75.top).toBeCloseTo(480 / 600, 4);
    expect(box75.width).toBeCloseTo(120 / 800, 4);
    expect(box75.height).toBeCloseTo(36 / 600, 4);

    // At 125% WKWebView pageZoom in a 600x450 panel, CSS viewport is 480x360.
    const zoomed125Elements = [
      { ref: '@e5', role: 'button', name: 'Confirm', x: 240, y: 180, w: 96, h: 36 },
    ];
    const hit125 = findHoveredFrameElement(0.55, 0.55, zoomed125Elements, 480, 360);
    expect(hit125?.ref).toBe('@e5');
    const box125 = elementToNormalizedBox(hit125!, 480, 360);
    expect(box125.left).toBeCloseTo(0.5, 4);
    expect(box125.top).toBeCloseTo(0.5, 4);
    expect(box125.width).toBeCloseTo(0.2, 4);
    expect(box125.height).toBeCloseTo(0.1, 4);
  });
});
