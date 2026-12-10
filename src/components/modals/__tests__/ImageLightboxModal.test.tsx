import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider, useApp, type LightboxTarget } from '../../../state/AppContext';
import tauriBridge from '../../../bridge/tauri';
import { ImageLightboxModal } from '../ImageLightboxModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function createTouchPoint(clientX: number, clientY: number, identifier = 0): Touch {
  return {
    identifier,
    clientX,
    clientY,
    screenX: clientX,
    screenY: clientY,
    pageX: clientX,
    pageY: clientY,
    radiusX: 0,
    radiusY: 0,
    rotationAngle: 0,
    force: 1,
    target: document.body,
  } as unknown as Touch;
}

function dispatchTouchEvent(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  touches: Touch[],
): Event {
  const evt = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(evt, 'touches', { value: touches, configurable: true });
  Object.defineProperty(evt, 'changedTouches', { value: touches, configurable: true });
  target.dispatchEvent(evt);
  return evt;
}

function LightboxHarness({
  initialImage,
  onStateChange,
}: {
  initialImage: LightboxTarget | null;
  onStateChange?: (current: LightboxTarget | null) => void;
}) {
  const { lightboxImage, setLightboxImage } = useApp();
  const initializedRef = React.useRef(false);

  React.useEffect(() => {
    if (!initializedRef.current) {
      initializedRef.current = true;
      setLightboxImage(initialImage);
    }
  }, [initialImage, setLightboxImage]);

  React.useEffect(() => {
    onStateChange?.(lightboxImage);
  }, [lightboxImage, onStateChange]);

  return <ImageLightboxModal />;
}

describe('ImageLightboxModal gestures & close interactions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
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

  let mountKey = 0;

  async function mountLightbox(
    initialImage: LightboxTarget = {
      src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      alt: 'screenshot.png',
    },
  ) {
    mountKey += 1;
    let latest: LightboxTarget | null = initialImage;
    await act(async () => {
      root.render(
        <AppProvider key={mountKey}>
          <LightboxHarness
            initialImage={initialImage}
            onStateChange={(cur) => {
              latest = cur;
            }}
          />
        </AppProvider>,
      );
    });

    const img = container.querySelector('img') as HTMLImageElement;
    expect(img).toBeTruthy();

    // Simulate natural image dimensions loaded (800x600)
    Object.defineProperty(img, 'naturalWidth', { value: 800, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 600, configurable: true });
    await act(async () => {
      img.dispatchEvent(new Event('load', { bubbles: true }));
    });

    const dialog = () => container.querySelector('[role="dialog"]') as HTMLDivElement | null;
    const viewport = () =>
      container.querySelector('[data-lightbox-backdrop="true"]') as HTMLDivElement | null;

    return {
      img,
      dialog,
      viewport,
      getLatest: () => latest,
    };
  }

  it('hides desktop actions on mobile and anchors a pinch to its moving midpoint', async () => {
    vi.spyOn(tauriBridge, 'isIosOrMobilePlatform').mockReturnValue(true);
    const { img, viewport } = await mountLightbox({ src: 'data:image/png;base64,AA==', path: '/media/image-a.png' });
    expect(container.querySelector('[aria-label="Reveal in Finder"]')).toBeNull();
    const scroller = viewport()!;
    const canvas = img.parentElement!;
    const oldX = (100 - parseFloat(canvas.style.paddingLeft)) / parseFloat(img.style.width);
    const oldY = (90 - parseFloat(canvas.style.paddingTop)) / parseFloat(img.style.height);
    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(80, 90), createTouchPoint(120, 90, 1)]);
      dispatchTouchEvent(img, 'touchmove', [createTouchPoint(65, 95), createTouchPoint(145, 95, 1)]);
    });
    expect(scroller.scrollLeft).toBeCloseTo(parseFloat(canvas.style.paddingLeft) + oldX * parseFloat(img.style.width) - 105, 0);
    expect(scroller.scrollTop).toBeCloseTo(parseFloat(canvas.style.paddingTop) + oldY * parseFloat(img.style.height) - 95, 0);
  });

  it('closes on single click anywhere on the image after double-tap debounce, and immediately on backdrop', async () => {
    const { img, dialog, getLatest } = await mountLightbox();

    await act(async () => {
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 200, clientY: 200 }));
    });

    // Still open during the double-tap debounce window
    expect(dialog()).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(260);
    });

    expect(dialog()).toBeNull();
    expect(getLatest()).toBeNull();

    // Backdrop click outside the image closes immediately
    const second = await mountLightbox();
    await act(async () => {
      second.viewport()!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(second.dialog()).toBeNull();
  });

  it('toggles between fit and 2x zoom on double click without accidentally closing', async () => {
    const { img, dialog } = await mountLightbox();

    const getZoomPercent = () => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        /^\d+%$/.test(b.textContent?.trim() || ''),
      );
      return Number((btn?.textContent || '').replace('%', ''));
    };

    const initialPercent = getZoomPercent();

    // Simulate mouse double-click sequence: click(1) -> click(2) -> dblclick
    await act(async () => {
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 220, clientY: 180 }));
      vi.advanceTimersByTime(80);
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2, clientX: 220, clientY: 180 }));
      img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 220, clientY: 180 }));
      vi.advanceTimersByTime(300);
    });

    // Must remain open and be zoomed to ~2x of fit
    expect(dialog()).toBeTruthy();
    const zoomedPercent = getZoomPercent();
    expect(zoomedPercent).toBeGreaterThan(initialPercent);
    expect(zoomedPercent).toBe(Math.round(initialPercent * 2));

    // Second double-click restores fit
    await act(async () => {
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 220, clientY: 180 }));
      vi.advanceTimersByTime(60);
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2, clientX: 220, clientY: 180 }));
      img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 220, clientY: 180 }));
      vi.advanceTimersByTime(300);
    });

    expect(dialog()).toBeTruthy();
    expect(getZoomPercent()).toBe(initialPercent);
  });

  it('does not close when dragging the image with mouse', async () => {
    const { img, dialog, viewport } = await mountLightbox();
    const vp = viewport()!;

    await act(async () => {
      vp.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 200, clientY: 200 }));
      vp.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 240, clientY: 240 }));
      vp.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 240, clientY: 240 }));
      img.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, clientX: 240, clientY: 240 }));
      vi.advanceTimersByTime(300);
    });

    expect(dialog()).toBeTruthy();
  });

  it('supports touch single-tap close and touch double-tap zoom without closing', async () => {
    const { img, dialog } = await mountLightbox();

    const getZoomPercent = () => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        /^\d+%$/.test(b.textContent?.trim() || ''),
      );
      return Number((btn?.textContent || '').replace('%', ''));
    };

    const fitPercent = getZoomPercent();

    // Touch double-tap on image
    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(180, 220)]);
      dispatchTouchEvent(img, 'touchend', []);
      vi.advanceTimersByTime(100);
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(184, 222)]);
      dispatchTouchEvent(img, 'touchend', []);
      vi.advanceTimersByTime(300);
    });

    expect(dialog()).toBeTruthy();
    expect(getZoomPercent()).toBe(Math.round(fitPercent * 2));

    // Touch single-tap closes after debounce
    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(180, 220)]);
      dispatchTouchEvent(img, 'touchend', []);
      vi.advanceTimersByTime(260);
    });

    expect(dialog()).toBeNull();
  });

  it('supports iOS pull-down to dismiss past threshold and snaps back below threshold', async () => {
    const { img, dialog } = await mountLightbox();

    // Small pull below threshold (45px slowly) -> snaps back, stays open
    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(180, 150)]);
      vi.advanceTimersByTime(250);
      dispatchTouchEvent(img, 'touchmove', [createTouchPoint(182, 195)]);
    });

    expect(dialog()?.dataset.pullState).toBe('dragging');

    await act(async () => {
      dispatchTouchEvent(img, 'touchend', []);
    });

    expect(dialog()?.dataset.pullState).toBe('snapping-back');

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(dialog()).toBeTruthy();
    expect(dialog()?.dataset.pullState).toBe('idle');

    // Large pull past threshold (140px) -> dismisses and closes
    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(180, 150)]);
      dispatchTouchEvent(img, 'touchmove', [createTouchPoint(185, 290)]);
    });

    expect(dialog()?.dataset.pullState).toBe('dragging');
    expect(img.style.transform).toContain('translate3d(');

    await act(async () => {
      dispatchTouchEvent(img, 'touchend', []);
    });

    expect(dialog()?.dataset.pullState).toBe('dismissing');

    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    expect(dialog()).toBeNull();
  });

  it('intercepts pull-down dismiss when 2-finger pinch-zoom starts and blocks pull-down while zoomed', async () => {
    const { img, dialog } = await mountLightbox();

    // Start pulling down, then put 2nd finger down to pinch-zoom
    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(180, 150, 0)]);
      dispatchTouchEvent(img, 'touchmove', [createTouchPoint(180, 210, 0)]);
    });
    expect(dialog()?.dataset.pullState).toBe('dragging');

    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [
        createTouchPoint(150, 210, 0),
        createTouchPoint(250, 210, 1),
      ]);
      dispatchTouchEvent(img, 'touchmove', [
        createTouchPoint(100, 210, 0),
        createTouchPoint(300, 210, 1),
      ]);
    });

    // Pull-down must have been aborted immediately
    expect(dialog()?.dataset.pullState).toBe('idle');

    // Release both fingers -> stays open and zoomed
    await act(async () => {
      dispatchTouchEvent(img, 'touchend', [createTouchPoint(100, 210, 0)]);
      dispatchTouchEvent(img, 'touchend', []);
      vi.advanceTimersByTime(300);
    });

    expect(dialog()).toBeTruthy();

    // Now while zoomed, downward single-finger drag should NOT trigger pull-down dismiss
    await act(async () => {
      dispatchTouchEvent(img, 'touchstart', [createTouchPoint(180, 150, 0)]);
      dispatchTouchEvent(img, 'touchmove', [createTouchPoint(180, 320, 0)]);
      dispatchTouchEvent(img, 'touchend', []);
      vi.advanceTimersByTime(300);
    });

    expect(dialog()).toBeTruthy();
    expect(dialog()?.dataset.pullState).toBe('idle');
  });

  it('keeps Esc key and close button working', async () => {
    const { dialog } = await mountLightbox();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();

    // Re-mount and test close button
    const second = await mountLightbox();
    const closeBtn = container.querySelector('button[aria-label="Close"], button[aria-label="关闭"]') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();

    await act(async () => {
      closeBtn.click();
    });
    expect(second.dialog()).toBeNull();
  });
});
