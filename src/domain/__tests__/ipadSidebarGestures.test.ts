// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canHorizontalScrollInDirection,
  computeSwipeSettleDurationMs,
  createRafCoalescer,
  IPAD_EDGE_HOT_ZONE_PX,
  IPAD_SETTLE_MAX_MS,
  IPAD_SETTLE_MIN_MS,
  isBlockedGestureStartTarget,
  isPointInLeftEdgeHotZone,
  isPointInRightEdgeHotZone,
  resolveGestureDirectionLock,
  rubberBandOvershoot,
  shouldCommitSidebarSwipe,
  SwipeVelocityTracker,
} from '../ipadSidebarGestures';

describe('ipadSidebarGestures domain physics & guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  describe('resolveGestureDirectionLock (8–10px slop, |dx| > |dy| * 1.4)', () => {
    it('stays pending below the lock slop threshold', () => {
      expect(resolveGestureDirectionLock(0, 0)).toBe('pending');
      expect(resolveGestureDirectionLock(8, 2)).toBe('pending');
      expect(resolveGestureDirectionLock(-8.5, 5)).toBe('pending');
      expect(resolveGestureDirectionLock(2, 8)).toBe('pending');
    });

    it('locks horizontal only when |dx| strictly exceeds |dy| * 1.4', () => {
      expect(resolveGestureDirectionLock(15, 10)).toBe('horizontal'); // 15 > 14
      expect(resolveGestureDirectionLock(-15, 10)).toBe('horizontal');
      expect(resolveGestureDirectionLock(10, 0)).toBe('horizontal');
    });

    it('locks vertical for vertical or ambiguous diagonal drags so scrolling is never hijacked', () => {
      expect(resolveGestureDirectionLock(14, 10)).toBe('vertical'); // 14 === 14, not strictly greater
      expect(resolveGestureDirectionLock(12, 10)).toBe('vertical');
      expect(resolveGestureDirectionLock(4, 24)).toBe('vertical');
      expect(resolveGestureDirectionLock(-6, -18)).toBe('vertical');
    });
  });

  describe('shouldCommitSidebarSwipe (flick velocity > 0.35 px/ms vs distance > 38%)', () => {
    it('commits a slow drag once progress reaches 38%', () => {
      expect(
        shouldCommitSidebarSwipe({
          progress: 0.39,
          travelPx: 94,
          panelWidth: 240,
          directionalVelocityPxMs: 0.05,
        }),
      ).toBe(true);
    });

    it('rebounds a slow drag below 38%', () => {
      expect(
        shouldCommitSidebarSwipe({
          progress: 0.35,
          travelPx: 84,
          panelWidth: 240,
          directionalVelocityPxMs: 0.12,
        }),
      ).toBe(false);
    });

    it('commits a brisk flick (> 0.35 px/ms) even at 20% distance', () => {
      expect(
        shouldCommitSidebarSwipe({
          progress: 0.2,
          travelPx: 48,
          panelWidth: 240,
          directionalVelocityPxMs: 0.42,
        }),
      ).toBe(true);
    });

    it('ignores micro-jitter flicks with tiny travel distance', () => {
      expect(
        shouldCommitSidebarSwipe({
          progress: 0.04,
          travelPx: 10,
          panelWidth: 240,
          directionalVelocityPxMs: 0.65,
        }),
      ).toBe(false);
    });

    it('cancels when user actively flicks back in the opposite direction even past 38%', () => {
      expect(
        shouldCommitSidebarSwipe({
          progress: 0.52,
          travelPx: 125,
          panelWidth: 240,
          directionalVelocityPxMs: -0.4,
        }),
      ).toBe(false);
    });
  });

  describe('computeSwipeSettleDurationMs (150–260ms dynamic inertia settle)', () => {
    it('stays strictly within [150, 260]ms and scales with remaining distance', () => {
      const farCommit = computeSwipeSettleDurationMs({
        progress: 0.15,
        commit: true,
        velocityPxMs: 0.1,
      });
      const nearCommit = computeSwipeSettleDurationMs({
        progress: 0.85,
        commit: true,
        velocityPxMs: 0.1,
      });
      expect(farCommit).toBeGreaterThanOrEqual(IPAD_SETTLE_MIN_MS);
      expect(farCommit).toBeLessThanOrEqual(IPAD_SETTLE_MAX_MS);
      expect(nearCommit).toBeGreaterThanOrEqual(IPAD_SETTLE_MIN_MS);
      expect(nearCommit).toBeLessThanOrEqual(IPAD_SETTLE_MAX_MS);
      expect(nearCommit).toBeLessThan(farCommit);
    });

    it('accelerates settle slightly when released with brisk flick velocity', () => {
      const slow = computeSwipeSettleDurationMs({
        progress: 0.25,
        commit: true,
        velocityPxMs: 0.1,
      });
      const fast = computeSwipeSettleDurationMs({
        progress: 0.25,
        commit: true,
        velocityPxMs: 1.2,
      });
      expect(fast).toBeLessThan(slow);
      expect(fast).toBeGreaterThanOrEqual(IPAD_SETTLE_MIN_MS);
    });
  });

  describe('edge hot zones with landscape safe-area insets', () => {
    const insets = { top: 0, right: 24, bottom: 20, left: 24 };

    it('includes safe-area inset in left/right edge reach and excludes center', () => {
      expect(isPointInLeftEdgeHotZone(24 + IPAD_EDGE_HOT_ZONE_PX, 320, 744, insets)).toBe(true);
      expect(isPointInLeftEdgeHotZone(24 + IPAD_EDGE_HOT_ZONE_PX + 1, 320, 744, insets)).toBe(false);

      expect(
        isPointInRightEdgeHotZone(1133 - 24 - IPAD_EDGE_HOT_ZONE_PX, 320, 1133, 744, insets),
      ).toBe(true);
      expect(
        isPointInRightEdgeHotZone(1133 - 24 - IPAD_EDGE_HOT_ZONE_PX - 1, 320, 1133, 744, insets),
      ).toBe(false);
    });

    it('guards bottom home-indicator / Quick Note corner strip', () => {
      expect(isPointInLeftEdgeHotZone(16, 735, 744, insets)).toBe(false);
      expect(isPointInRightEdgeHotZone(1120, 735, 1133, 744, insets)).toBe(false);
    });
  });

  describe('SwipeVelocityTracker & rubberBandOvershoot', () => {
    it('computes accurate velocity within sliding 100ms window and ignores sub-4ms spikes', () => {
      const tracker = new SwipeVelocityTracker(100);
      tracker.reset(10, 200, 1000);
      tracker.add(12, 200, 1001); // dt = 1ms (< 4ms)
      expect(tracker.velocity().vx).toBe(0);

      tracker.add(60, 200, 1080); // dx = 50, dt = 80ms -> 0.625 px/ms
      expect(tracker.velocity().vx).toBeCloseTo(0.625, 2);

      // Move past 100ms window so initial stale sample is pruned
      tracker.add(70, 200, 1130); // from (60, 1080) -> (70, 1130): 10/50 = 0.2 px/ms
      expect(tracker.velocity().vx).toBeCloseTo(0.2, 2);
    });

    it('applies asymptotic rubber-band damping past the linear knee', () => {
      expect(rubberBandOvershoot(0, 18, 6)).toBe(0);
      expect(rubberBandOvershoot(4, 18, 6)).toBe(4);
      const damped = rubberBandOvershoot(120, 18, 6);
      expect(damped).toBeGreaterThan(6);
      expect(damped).toBeLessThanOrEqual(18);
    });
  });

  describe('canHorizontalScrollInDirection (smart yield to pre / table / Mermaid)', () => {
    function makeScroller(opts: {
      tag?: string;
      overflowX?: string;
      scrollWidth: number;
      clientWidth: number;
      scrollLeft: number;
      attrs?: Record<string, string>;
    }): HTMLElement {
      const el = document.createElement(opts.tag ?? 'div');
      if (opts.overflowX !== undefined) el.style.overflowX = opts.overflowX;
      if (opts.attrs) {
        for (const [k, v] of Object.entries(opts.attrs)) el.setAttribute(k, v);
      }
      Object.defineProperty(el, 'scrollWidth', { value: opts.scrollWidth, configurable: true });
      Object.defineProperty(el, 'clientWidth', { value: opts.clientWidth, configurable: true });
      Object.defineProperty(el, 'scrollLeft', {
        value: opts.scrollLeft,
        writable: true,
        configurable: true,
      });
      return el;
    }

    it('yields on <pre> code block only when scroll room exists in the drag direction', () => {
      const root = document.createElement('div');
      const pre = makeScroller({ tag: 'pre', scrollWidth: 900, clientWidth: 400, scrollLeft: 0 });
      const code = document.createElement('code');
      pre.appendChild(code);
      root.appendChild(pre);
      document.body.appendChild(root);

      // At scrollLeft = 0: swiping left (dx < 0) scrolls content right -> must yield
      expect(canHorizontalScrollInDirection(code, root, -24)).toBe(true);
      // At scrollLeft = 0: swiping right (dx > 0) has NO room left -> sidebar gesture may proceed
      expect(canHorizontalScrollInDirection(code, root, 24)).toBe(false);

      // Scrolled midway (scrollLeft = 200): both directions have room -> yield both
      pre.scrollLeft = 200;
      expect(canHorizontalScrollInDirection(code, root, -24)).toBe(true);
      expect(canHorizontalScrollInDirection(code, root, 24)).toBe(true);

      // Scrolled to far right end (scrollLeft = 500): swiping left has NO room -> may proceed
      pre.scrollLeft = 500;
      expect(canHorizontalScrollInDirection(code, root, -24)).toBe(false);
      expect(canHorizontalScrollInDirection(code, root, 24)).toBe(true);
    });

    it('yields on wide <table> wrappers and Mermaid diagram containers', () => {
      const root = document.createElement('div');

      const tableWrap = makeScroller({
        tag: 'div',
        overflowX: 'auto',
        scrollWidth: 800,
        clientWidth: 360,
        scrollLeft: 40,
      });
      const td = document.createElement('td');
      tableWrap.appendChild(td);
      root.appendChild(tableWrap);

      const mermaidBlock = document.createElement('div');
      mermaidBlock.setAttribute('data-testid', 'mermaid-block');
      const mermaidCanvas = makeScroller({
        tag: 'div',
        scrollWidth: 1200,
        clientWidth: 420,
        scrollLeft: 0,
      });
      const svgChild = document.createElement('span');
      mermaidCanvas.appendChild(svgChild);
      mermaidBlock.appendChild(mermaidCanvas);
      root.appendChild(mermaidBlock);

      document.body.appendChild(root);

      expect(canHorizontalScrollInDirection(td, root, 20)).toBe(true);
      expect(canHorizontalScrollInDirection(td, root, -20)).toBe(true);
      expect(canHorizontalScrollInDirection(svgChild, root, -20)).toBe(true);
      expect(canHorizontalScrollInDirection(svgChild, root, 20)).toBe(false);
    });

    it('does not treat overflow-x: hidden elements as horizontal scrollers', () => {
      const root = document.createElement('div');
      const clipped = makeScroller({
        tag: 'div',
        overflowX: 'hidden',
        scrollWidth: 900,
        clientWidth: 400,
        scrollLeft: 50,
      });
      const inner = document.createElement('span');
      clipped.appendChild(inner);
      root.appendChild(clipped);
      document.body.appendChild(root);

      expect(canHorizontalScrollInDirection(inner, root, -20)).toBe(false);
      expect(canHorizontalScrollInDirection(inner, root, 20)).toBe(false);
    });
  });

  describe('isBlockedGestureStartTarget', () => {
    it('blocks resize grips, inputs, annotators, and data-no-gesture elements', () => {
      const grip = document.createElement('div');
      grip.className = 'panel-grip';
      const input = document.createElement('textarea');
      const normal = document.createElement('div');
      document.body.append(grip, input, normal);

      expect(isBlockedGestureStartTarget(grip)).toBe(true);
      expect(isBlockedGestureStartTarget(input)).toBe(true);
      expect(isBlockedGestureStartTarget(normal)).toBe(false);
    });
  });

  describe('createRafCoalescer', () => {
    it('coalesces rapid updates into a single rAF callback and flushes latest value on release', () => {
      const queue: FrameRequestCallback[] = [];
      let nextId = 1;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        queue.push(cb);
        return nextId++;
      });
      const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const applied: number[] = [];
      const coalescer = createRafCoalescer<number>((v) => applied.push(v));

      coalescer.schedule(10);
      coalescer.schedule(25);
      coalescer.schedule(42);
      expect(queue).toHaveLength(1);
      expect(applied).toEqual([]);

      queue.shift()!(16);
      expect(applied).toEqual([42]);

      // Schedule again then flush synchronously (e.g. pointerup / touchend)
      coalescer.schedule(80);
      coalescer.schedule(95);
      coalescer.flush();
      expect(applied).toEqual([42, 95]);
      expect(cancelSpy).toHaveBeenCalled();

      // Cancel drops pending value without applying
      coalescer.schedule(120);
      coalescer.cancel();
      expect(applied).toEqual([42, 95]);
    });
  });
});
