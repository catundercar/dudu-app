import { describe, expect, it } from 'vitest';
import {
  APP_ZOOM_DEFAULT,
  APP_ZOOM_MAX,
  APP_ZOOM_MIN,
  APP_ZOOM_STORAGE_KEY,
  clampAppZoom,
  formatAppZoomPercent,
  formatAppZoomShortcuts,
  matchAppZoomShortcut,
  readStoredAppZoom,
  saveStoredAppZoom,
  stepAppZoom,
} from '../appZoom';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('domain/appZoom', () => {
  it('clamps, rounds, and formats zoom percentages within [50%, 200%]', () => {
    expect(clampAppZoom(1.0)).toBe(1.0);
    expect(clampAppZoom(0.2)).toBe(APP_ZOOM_MIN);
    expect(clampAppZoom(3.5)).toBe(APP_ZOOM_MAX);
    expect(clampAppZoom(1.236)).toBe(1.24);
    expect(clampAppZoom(0)).toBe(APP_ZOOM_DEFAULT);
    expect(clampAppZoom(-1)).toBe(APP_ZOOM_DEFAULT);
    expect(clampAppZoom(Number.NaN)).toBe(APP_ZOOM_DEFAULT);
    expect(clampAppZoom(Number.POSITIVE_INFINITY)).toBe(APP_ZOOM_DEFAULT);

    expect(formatAppZoomPercent(0.8)).toBe('80%');
    expect(formatAppZoomPercent(1.0)).toBe('100%');
    expect(formatAppZoomPercent(1.5)).toBe('150%');
  });

  it('steps in 10% increments and stops at bounds', () => {
    expect(stepAppZoom(1.0, 'in')).toBe(1.1);
    expect(stepAppZoom(1.1, 'in')).toBe(1.2);
    expect(stepAppZoom(1.9, 'in')).toBe(2.0);
    expect(stepAppZoom(2.0, 'in')).toBe(2.0);

    expect(stepAppZoom(1.0, 'out')).toBe(0.9);
    expect(stepAppZoom(0.6, 'out')).toBe(0.5);
    expect(stepAppZoom(0.5, 'out')).toBe(0.5);

    // Non-grid stored value snaps cleanly to next/previous 10% step
    expect(stepAppZoom(1.15, 'in')).toBe(1.2);
    expect(stepAppZoom(1.15, 'out')).toBe(1.1);
  });

  it('persists zoom level in storage and removes entry when reset to 100%', () => {
    const storage = createMemoryStorage();
    expect(readStoredAppZoom(storage)).toBe(1.0);

    saveStoredAppZoom(1.3, storage);
    expect(storage.getItem(APP_ZOOM_STORAGE_KEY)).toBe('1.3');
    expect(readStoredAppZoom(storage)).toBe(1.3);

    saveStoredAppZoom(0.25, storage);
    expect(readStoredAppZoom(storage)).toBe(0.5);

    saveStoredAppZoom(1.0, storage);
    expect(storage.getItem(APP_ZOOM_STORAGE_KEY)).toBeNull();
    expect(readStoredAppZoom(storage)).toBe(1.0);

    storage.setItem(APP_ZOOM_STORAGE_KEY, 'not-a-number');
    expect(readStoredAppZoom(storage)).toBe(1.0);
  });

  it('matches macOS zoom shortcuts including Shift+= and numpad keys, while leaving Ctrl+- alone', () => {
    const mac = { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };
    expect(matchAppZoomShortcut({ ...mac, key: '=', code: 'Equal' }, true)).toBe('in');
    expect(matchAppZoomShortcut({ ...mac, key: '+', code: 'Equal', shiftKey: true }, true)).toBe('in');
    expect(matchAppZoomShortcut({ ...mac, key: '+', code: 'NumpadAdd' }, true)).toBe('in');
    expect(matchAppZoomShortcut({ ...mac, key: '-', code: 'Minus' }, true)).toBe('out');
    expect(matchAppZoomShortcut({ ...mac, key: '-', code: 'NumpadSubtract' }, true)).toBe('out');
    expect(matchAppZoomShortcut({ ...mac, key: '0', code: 'Digit0' }, true)).toBe('reset');
    expect(matchAppZoomShortcut({ ...mac, key: '0', code: 'Numpad0' }, true)).toBe('reset');

    // Shift+0 should not trigger reset (e.g. Browser fit uses Cmd+Shift+0)
    expect(matchAppZoomShortcut({ ...mac, key: ')', code: 'Digit0', shiftKey: true }, true)).toBeNull();

    // Ctrl+- on macOS must stay free for terminal undo (0x1f)
    expect(
      matchAppZoomShortcut(
        { metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, key: '-', code: 'Minus' },
        true,
      ),
    ).toBeNull();
    // Cmd+Ctrl+- is also ignored
    expect(
      matchAppZoomShortcut(
        { metaKey: true, ctrlKey: true, shiftKey: false, altKey: false, key: '-', code: 'Minus' },
        true,
      ),
    ).toBeNull();
  });

  it('matches Windows/Linux Ctrl zoom shortcuts and protects AltGr, IME, defaultPrevented, and xterm targets', () => {
    const win = { metaKey: false, ctrlKey: true, shiftKey: false, altKey: false };
    expect(matchAppZoomShortcut({ ...win, key: '=', code: 'Equal' }, false)).toBe('in');
    expect(matchAppZoomShortcut({ ...win, key: '+', code: 'Equal', shiftKey: true }, false)).toBe('in');
    expect(matchAppZoomShortcut({ ...win, key: '+', code: 'NumpadAdd' }, false)).toBe('in');
    expect(matchAppZoomShortcut({ ...win, key: '-', code: 'Minus' }, false)).toBe('out');
    expect(matchAppZoomShortcut({ ...win, key: '-', code: 'NumpadSubtract' }, false)).toBe('out');
    expect(matchAppZoomShortcut({ ...win, key: '0', code: 'Digit0' }, false)).toBe('reset');
    expect(matchAppZoomShortcut({ ...win, key: '0', code: 'Numpad0' }, false)).toBe('reset');

    // AltGr / Alt+Ctrl must not trigger zoom
    expect(matchAppZoomShortcut({ ...win, altKey: true, key: '0', code: 'Digit0' }, false)).toBeNull();
    expect(
      matchAppZoomShortcut(
        { ...win, key: '0', code: 'Digit0', getModifierState: (m) => m === 'AltGraph' },
        false,
      ),
    ).toBeNull();

    // IME composing & already-handled events must not trigger zoom
    expect(matchAppZoomShortcut({ ...win, key: '=', code: 'Equal', isComposing: true }, false)).toBeNull();
    expect(matchAppZoomShortcut({ ...win, key: '=', code: 'Equal', keyCode: 229 }, false)).toBeNull();
    expect(
      matchAppZoomShortcut({ ...win, key: '=', code: 'Equal', defaultPrevented: true }, false),
    ).toBeNull();

    // Terminal targets on Windows/Linux keep Ctrl+- / Ctrl+0 for PTY apps
    const xtermTarget = {
      classList: { contains: (cls: string) => cls === 'xterm-helper-textarea' },
    } as unknown as EventTarget;
    expect(
      matchAppZoomShortcut({ ...win, key: '-', code: 'Minus', target: xtermTarget }, false),
    ).toBeNull();
    // On macOS, Cmd+- still zooms even when terminal has focus (Ctrl+- is what PTY uses)
    expect(
      matchAppZoomShortcut(
        { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, key: '-', code: 'Minus', target: xtermTarget },
        true,
      ),
    ).toBe('out');
  });

  it('formats platform shortcut hints cleanly', () => {
    expect(formatAppZoomShortcuts(true)).toEqual({
      zoomIn: '⌘ = / ⌘ +',
      zoomOut: '⌘ -',
      zoomReset: '⌘ 0',
    });
    expect(formatAppZoomShortcuts(false)).toEqual({
      zoomIn: 'Ctrl+= / Ctrl++',
      zoomOut: 'Ctrl+-',
      zoomReset: 'Ctrl+0',
    });
  });
});
