// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord, WorkbenchFrameElement, WorkbenchFramePayload } from '../../bridge/types';
import {
  formatAnnotationFeedbackMessage,
  insertWorkbenchAnnotationToComposer,
  matchAnnotationElement,
  renderAnnotatedFramePng,
  sendWorkbenchAnnotationToPm,
  WORKBENCH_ANNOTATION_INSERT_EVENT,
  WORKBENCH_ANNOTATION_SENT_EVENT,
  type WorkbenchAnnotationItem,
} from '../workbenchAnnotation';

const SAMPLE_ELEMENTS: WorkbenchFrameElement[] = [
  { ref: '@e1', role: 'region', name: 'Toolbar', x: 0, y: 0, w: 1000, h: 100 },
  { ref: '@e2', role: 'button', name: 'Publish', x: 800, y: 20, w: 120, h: 40 },
  { ref: '@e3', role: 'textbox', name: 'Title', x: 100, y: 150, w: 400, h: 50 },
];

const COMPOSITED_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAADZc7J/AAAADklEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const SAMPLE_FRAME: WorkbenchFramePayload = {
  sessionId: 'wb_demo1',
  projectSlug: 'dudu',
  url: 'http://localhost:5173/editor',
  title: 'Editor',
  epoch: 3,
  width: 1000,
  height: 500,
  viewportWidth: 1000,
  viewportHeight: 500,
  capturedAtMs: 1796119000000,
  masked: true,
  stale: false,
  mimeType: 'image/png',
  imageDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  elements: SAMPLE_ELEMENTS,
};

const SAMPLE_PM: PmRecord = {
  name: 'pm-dudu',
  slug: 'dudu',
  project: 'dudu',
  display_name: 'dudu',
  repo: '/workspace/dudu',
  status: 'idle',
};

function installMockCanvasAndImage(mode: 'ok' | 'timeout' | 'onerror' = 'ok') {
  const ctxSpy = {
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    lineCap: 'round',
    lineJoin: 'round',
    lineWidth: 2,
    fillStyle: '',
    strokeStyle: '',
    font: '',
    textAlign: 'center',
    textBaseline: 'middle',
  };

  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctxSpy as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(COMPOSITED_DATA_URL);

  const OrigImage = globalThis.Image;
  class MockImage {
    naturalWidth = 1000;
    naturalHeight = 500;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_val: string) {
      if (mode === 'ok') {
        queueMicrotask(() => this.onload?.());
      } else if (mode === 'onerror') {
        queueMicrotask(() => this.onerror?.());
      }
      // mode === 'timeout': intentionally never fires onload/onerror
    }
  }
  vi.stubGlobal('Image', MockImage);

  return {
    ctxSpy,
    restore: () => {
      vi.stubGlobal('Image', OrigImage);
    },
  };
}

describe('workbenchAnnotation domain helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('matches smallest enclosing element for pin and arrow tip, and highest overlap for rect', () => {
    // Pin inside Publish button (which is nested inside Toolbar region) -> picks @e2 (smaller area)
    const pinHit = matchAnnotationElement(
      { tool: 'pin', x1: 0.85, y1: 0.08, x2: 0.85, y2: 0.08 },
      SAMPLE_ELEMENTS,
      1000,
      500,
    );
    expect(pinHit?.ref).toBe('@e2');

    // Arrow pointing from empty space to Title textbox -> matches tip (x2, y2)
    const arrowHit = matchAnnotationElement(
      { tool: 'arrow', x1: 0.05, y1: 0.9, x2: 0.25, y2: 0.35 },
      SAMPLE_ELEMENTS,
      1000,
      500,
    );
    expect(arrowHit?.ref).toBe('@e3');

    // Rect tightly enclosing Publish button -> picks @e2
    const rectHit = matchAnnotationElement(
      { tool: 'rect', x1: 0.79, y1: 0.03, x2: 0.93, y2: 0.13 },
      SAMPLE_ELEMENTS,
      1000,
      500,
    );
    expect(rectHit?.ref).toBe('@e2');

    // Empty area -> null
    const miss = matchAnnotationElement(
      { tool: 'pin', x1: 0.9, y1: 0.9, x2: 0.9, y2: 0.9 },
      SAMPLE_ELEMENTS,
      1000,
      500,
    );
    expect(miss).toBeNull();
  });

  it('formats structured D4 Markdown feedback with coordinates, matched refs, comments, and snapshot hint', () => {
    const items: WorkbenchAnnotationItem[] = [
      {
        id: 'a1',
        index: 1,
        tool: 'rect',
        x1: 0.8,
        y1: 0.04,
        x2: 0.92,
        y2: 0.12,
        comment: '按钮文字换浅色',
        matchedElement: SAMPLE_ELEMENTS[1],
      },
      {
        id: 'a2',
        index: 2,
        tool: 'pin',
        x1: 0.2,
        y1: 0.35,
        x2: 0.2,
        y2: 0.35,
        comment: '输入框宽度拉宽',
      },
    ];

    const msgZh = formatAnnotationFeedbackMessage({
      frame: SAMPLE_FRAME,
      items,
      generalNote: '整体间距再紧凑一点',
      source: 'mirror',
      lang: 'zh',
    });
    expect(msgZh).toContain('[工作台批注反馈 · 移动端/Web 只读镜像]');
    expect(msgZh).toContain('Editor (http://localhost:5173/editor)');
    expect(msgZh).toContain('`wb_demo1`');
    expect(msgZh).toContain('#1 框选 (800, 20, 120×40) · `[ref=@e2] button "Publish"`：按钮文字换浅色');
    expect(msgZh).toContain('#2 点标 (200, 175) · `[ref=@e3] textbox "Title"`：输入框宽度拉宽');
    expect(msgZh).toContain('补充说明：整体间距再紧凑一点');
    expect(msgZh).toContain('pm.py workbench snapshot wb_demo1');

    const msgEn = formatAnnotationFeedbackMessage({
      frame: SAMPLE_FRAME,
      items: [items[0]],
      source: 'desktop',
      lang: 'en',
    });
    expect(msgEn).toContain('[Workbench Visual Feedback]');
    expect(msgEn).toContain('#1 Rect (800, 20, 120×40)');
    expect(msgEn).toContain('pm.py workbench snapshot wb_demo1');
  });

  it('composites annotated PNG on Canvas, falls back to --client-msg-id when needed, and dispatches events for send & insert', async () => {
    const { ctxSpy } = installMockCanvasAndImage('ok');
    const saveSpy = vi.spyOn(tauriBridge, 'workbenchSaveAnnotationImage').mockResolvedValue({
      path: '/Users/user/.dudu/projects/dudu/attachments/wb-annotate-wb_demo1-1.png',
      name: 'wb-annotate-wb_demo1-1.png',
      bytes: 1234,
      isImage: true,
    });

    const execSpy = vi
      .spyOn(tauriBridge, 'pmExec')
      .mockResolvedValueOnce({ code: 2, stdout: '', stderr: 'unrecognized arguments: --msg-id' })
      .mockResolvedValueOnce({ code: 0, stdout: 'ok', stderr: '' });

    const sentEvents: unknown[] = [];
    const onSent = (ev: Event) => sentEvents.push((ev as CustomEvent).detail);
    window.addEventListener(WORKBENCH_ANNOTATION_SENT_EVENT, onSent);

    const items: WorkbenchAnnotationItem[] = [
      {
        id: 'a1',
        index: 1,
        tool: 'pin',
        x1: 0.85,
        y1: 0.08,
        x2: 0.85,
        y2: 0.08,
        comment: '改对齐',
        matchedElement: SAMPLE_ELEMENTS[1],
      },
    ];

    const res = await sendWorkbenchAnnotationToPm({
      pm: SAMPLE_PM,
      frame: SAMPLE_FRAME,
      items,
      source: 'desktop',
      lang: 'zh',
    });

    window.removeEventListener(WORKBENCH_ANNOTATION_SENT_EVENT, onSent);

    expect(ctxSpy.drawImage).toHaveBeenCalledTimes(1);
    expect(ctxSpy.arc).toHaveBeenCalled();
    expect(saveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        pngBase64: COMPOSITED_DATA_URL,
      }),
    );
    expect(execSpy).toHaveBeenCalledTimes(2);
    expect(execSpy.mock.calls[1][0]).toContain('--client-msg-id');
    expect(res.wireText).toContain('/Users/user/.dudu/projects/dudu/attachments/wb-annotate-wb_demo1-1.png');
    expect(res.wireText).toContain('[ref=@e2] button "Publish"');
    expect(sentEvents.length).toBe(1);

    const insertEvents: unknown[] = [];
    const onInsert = (ev: Event) => insertEvents.push((ev as CustomEvent).detail);
    window.addEventListener(WORKBENCH_ANNOTATION_INSERT_EVENT, onInsert);

    await insertWorkbenchAnnotationToComposer({
      pm: SAMPLE_PM,
      frame: SAMPLE_FRAME,
      items,
      source: 'mirror',
      lang: 'zh',
    });

    window.removeEventListener(WORKBENCH_ANNOTATION_INSERT_EVENT, onInsert);
    expect(insertEvents.length).toBe(1);
  });

  it('fails closed and refuses to send raw unannotated image when Canvas 2D is unavailable or image decode times out', async () => {
    const items: WorkbenchAnnotationItem[] = [
      {
        id: 'a1',
        index: 1,
        tool: 'rect',
        x1: 0.1,
        y1: 0.1,
        x2: 0.4,
        y2: 0.4,
        comment: '框选区域需修复',
      },
    ];

    // 1. Canvas 2D unavailable -> renderAnnotatedFramePng & sendWorkbenchAnnotationToPm MUST reject
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const saveSpy = vi.spyOn(tauriBridge, 'workbenchSaveAnnotationImage');
    const execSpy = vi.spyOn(tauriBridge, 'pmExec');

    await expect(renderAnnotatedFramePng(SAMPLE_FRAME, items)).rejects.toThrow(/Canvas 2D/i);
    await expect(
      sendWorkbenchAnnotationToPm({
        pm: SAMPLE_PM,
        frame: SAMPLE_FRAME,
        items,
        source: 'desktop',
        lang: 'zh',
      }),
    ).rejects.toThrow(/Canvas 2D/i);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // 2. Image decode times out -> MUST reject (never silently send unannotated frame)
    vi.restoreAllMocks();
    installMockCanvasAndImage('timeout');
    await expect(
      renderAnnotatedFramePng(SAMPLE_FRAME, items, { timeoutMs: 60 }),
    ).rejects.toThrow(/Timed out/i);

    // 3. When items is empty (general note only), raw masked frame is valid without Canvas
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    await expect(renderAnnotatedFramePng(SAMPLE_FRAME, [])).resolves.toBe(
      SAMPLE_FRAME.imageDataUrl,
    );
  });
});
