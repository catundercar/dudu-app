import tauriBridge from '../bridge/tauri';
import type {
  HcTerminal,
  PmRecord,
  StagedAttachment,
  WorkbenchFrameElement,
  WorkbenchFramePayload,
} from '../bridge/types';
import { buildOutgoingMessage, type AttachmentItem } from './composer';
import type { Lang } from './i18n';
import { resolveProjectSlug } from './projectWorkspace';

export type AnnotationTool = 'rect' | 'arrow' | 'pin';

/**
 * Normalized annotation geometry in `[0, 1]` coordinates relative to the captured frame
 * image so responsive resizing and Retina DPR never drift.
 *
 * - `rect`: box spanning `(min(x1,x2), min(y1,y2))` to `(max(x1,x2), max(y1,y2))`
 * - `arrow`: line from tail `(x1, y1)` pointing to head `(x2, y2)`
 * - `pin`: single marker at `(x1, y1)` (with `x2 === x1, y2 === y1`)
 */
export interface WorkbenchAnnotationItem {
  id: string;
  index: number;
  tool: AnnotationTool;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  comment: string;
  matchedElement?: WorkbenchFrameElement | null;
}

export interface AnnotationComposerInsertDetail {
  projectSlug: string;
  pmName: string;
  text: string;
  attachment: AttachmentItem;
}

export interface AnnotationSentEventDetail {
  projectSlug: string;
  pmName: string;
  staged: StagedAttachment;
  text: string;
}

export const WORKBENCH_ANNOTATION_INSERT_EVENT = 'dudu:composer-insert-annotation';
export const WORKBENCH_ANNOTATION_SENT_EVENT = 'dudu:workbench-annotation-sent';

/**
 * High-contrast canvas stroke / badge colors (kept in domain layer for offscreen PNG
 * compositing; UI components themselves strictly use CSS theme tokens).
 */
const CANVAS_STROKE_COLOR = '#E5484D';
const CANVAS_HALO_COLOR = '#FFFFFF';
const CANVAS_FILL_TINT = 'rgba(229, 72, 77, 0.14)';
const MAX_COMPOSITE_DIM_PX = 2560;

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

export function normalizeRectCoords(item: Pick<WorkbenchAnnotationItem, 'x1' | 'y1' | 'x2' | 'y2'>): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  const x1 = clamp01(item.x1);
  const y1 = clamp01(item.y1);
  const x2 = clamp01(item.x2);
  const y2 = clamp01(item.y2);
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const right = Math.max(x1, x2);
  const bottom = Math.max(y1, y2);
  return {
    x: left,
    y: top,
    w: right - left,
    h: bottom - top,
  };
}

/**
 * Converts a normalized annotation into viewport CSS pixel coordinates.
 */
export function annotationToViewportPixels(
  item: Pick<WorkbenchAnnotationItem, 'tool' | 'x1' | 'y1' | 'x2' | 'y2'>,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number; w: number; h: number; x2: number; y2: number } {
  const vw = Math.max(1, Number(viewportWidth) || 1);
  const vh = Math.max(1, Number(viewportHeight) || 1);
  if (item.tool === 'rect') {
    const r = normalizeRectCoords(item);
    return {
      x: Math.round(r.x * vw),
      y: Math.round(r.y * vh),
      w: Math.round(r.w * vw),
      h: Math.round(r.h * vh),
      x2: Math.round((r.x + r.w) * vw),
      y2: Math.round((r.y + r.h) * vh),
    };
  }
  const px1 = Math.round(clamp01(item.x1) * vw);
  const py1 = Math.round(clamp01(item.y1) * vh);
  const px2 = Math.round(clamp01(item.x2) * vw);
  const py2 = Math.round(clamp01(item.y2) * vh);
  return {
    x: px1,
    y: py1,
    w: Math.abs(px2 - px1),
    h: Math.abs(py2 - py1),
    x2: px2,
    y2: py2,
  };
}

/**
 * Matches a user-drawn annotation against the semantic snapshot elements captured alongside
 * the frame, returning the most specific semantic element (`@eN`, role, name) if one hits.
 */
export function matchAnnotationElement(
  item: Pick<WorkbenchAnnotationItem, 'tool' | 'x1' | 'y1' | 'x2' | 'y2'>,
  elements: readonly WorkbenchFrameElement[] | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
): WorkbenchFrameElement | null {
  if (!Array.isArray(elements) || elements.length === 0) return null;
  const vw = Math.max(1, Number(viewportWidth) || 1);
  const vh = Math.max(1, Number(viewportHeight) || 1);

  const valid = elements.filter(
    (el) =>
      el &&
      typeof el.ref === 'string' &&
      el.ref.trim().length > 0 &&
      Number.isFinite(el.w) &&
      Number.isFinite(el.h) &&
      el.w > 0 &&
      el.h > 0,
  );
  if (valid.length === 0) return null;

  if (item.tool === 'pin' || item.tool === 'arrow') {
    // For arrow, match the arrowhead tip `(x2, y2)`; for pin, `(x1, y1)`.
    const targetX = clamp01(item.tool === 'arrow' ? item.x2 : item.x1) * vw;
    const targetY = clamp01(item.tool === 'arrow' ? item.y2 : item.y1) * vh;
    const pad = 4;

    let best: WorkbenchFrameElement | null = null;
    let bestArea = Number.POSITIVE_INFINITY;
    for (const el of valid) {
      if (
        targetX >= el.x - pad &&
        targetX <= el.x + el.w + pad &&
        targetY >= el.y - pad &&
        targetY <= el.y + el.h + pad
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

  // Rectangle match: pick element with strongest overlap (IoU + containment bias), breaking ties by smaller area.
  const rect = normalizeRectCoords(item);
  const rx1 = rect.x * vw;
  const ry1 = rect.y * vh;
  const rx2 = (rect.x + rect.w) * vw;
  const ry2 = (rect.y + rect.h) * vh;
  const rectArea = Math.max(1, (rx2 - rx1) * (ry2 - ry1));

  let best: WorkbenchFrameElement | null = null;
  let bestScore = 0;
  let bestArea = Number.POSITIVE_INFINITY;

  for (const el of valid) {
    const ex1 = el.x;
    const ey1 = el.y;
    const ex2 = el.x + el.w;
    const ey2 = el.y + el.h;

    const ix1 = Math.max(rx1, ex1);
    const iy1 = Math.max(ry1, ey1);
    const ix2 = Math.min(rx2, ex2);
    const iy2 = Math.min(ry2, ey2);
    if (ix2 <= ix1 || iy2 <= iy1) continue;

    const interArea = (ix2 - ix1) * (iy2 - iy1);
    const elArea = Math.max(1, el.w * el.h);
    const unionArea = rectArea + elArea - interArea;
    const iou = unionArea > 0 ? interArea / unionArea : 0;
    const containment = interArea / elArea;
    const score = iou * 0.7 + containment * 0.3;

    if (score > bestScore + 1e-4 || (Math.abs(score - bestScore) <= 1e-4 && elArea < bestArea)) {
      bestScore = score;
      bestArea = elArea;
      best = el;
    }
  }

  return bestScore >= 0.08 ? best : null;
}

export function formatElementTag(el: WorkbenchFrameElement | null | undefined): string {
  if (!el || !el.ref) return '';
  const name = el.name?.trim();
  const cleanName = name ? ` "${name.replace(/\s+/g, ' ').slice(0, 64)}"` : '';
  return `[ref=${el.ref}] ${el.role || 'element'}${cleanName}`;
}

export interface FormatAnnotationMessageOptions {
  frame: WorkbenchFramePayload;
  items: readonly WorkbenchAnnotationItem[];
  generalNote?: string;
  source?: 'desktop' | 'mirror';
  lang?: Lang;
}

/**
 * Formats a D4 structured Markdown feedback message containing page context, coordinates,
 * matched semantic element refs, numbered annotation notes, and a follow-up snapshot hint.
 */
export function formatAnnotationFeedbackMessage(opts: FormatAnnotationMessageOptions): string {
  const { frame, items, generalNote, source = 'desktop', lang = 'zh' } = opts;
  const zh = lang === 'zh';
  const vw = Math.max(1, frame.viewportWidth || frame.width || 1);
  const vh = Math.max(1, frame.viewportHeight || frame.height || 1);

  const lines: string[] = [];
  if (zh) {
    lines.push(
      source === 'mirror'
        ? '[工作台批注反馈 · 移动端/Web 只读镜像]'
        : '[工作台批注反馈]',
    );
  } else {
    lines.push(
      source === 'mirror'
        ? '[Workbench Visual Feedback · Read-Only Mirror]'
        : '[Workbench Visual Feedback]',
    );
  }

  const title = frame.title?.trim();
  lines.push(
    zh
      ? `- 页面：${title ? `${title} (${frame.url})` : frame.url}`
      : `- Page: ${title ? `${title} (${frame.url})` : frame.url}`,
  );
  lines.push(
    zh
      ? `- 会话：\`${frame.sessionId}\` · 视口 ${vw}×${vh} · epoch ${frame.epoch}${frame.stale ? ' (缓存帧)' : ''}`
      : `- Session: \`${frame.sessionId}\` · Viewport ${vw}×${vh} · epoch ${frame.epoch}${frame.stale ? ' (cached frame)' : ''}`,
  );

  if (items.length > 0) {
    lines.push('');
    lines.push(zh ? '批注明细：' : 'Annotations:');
    for (const item of items) {
      const px = annotationToViewportPixels(item, vw, vh);
      const shapeLabel =
        item.tool === 'rect'
          ? zh
            ? `框选 (${px.x}, ${px.y}, ${px.w}×${px.h})`
            : `Rect (${px.x}, ${px.y}, ${px.w}×${px.h})`
          : item.tool === 'arrow'
            ? zh
              ? `箭头 (${px.x}, ${px.y}) → (${px.x2}, ${px.y2})`
              : `Arrow (${px.x}, ${px.y}) -> (${px.x2}, ${px.y2})`
            : zh
              ? `点标 (${px.x}, ${px.y})`
              : `Pin (${px.x}, ${px.y})`;

      const matched =
        item.matchedElement ??
        matchAnnotationElement(item, frame.elements, vw, vh);
      const refSuffix = matched ? ` · \`${formatElementTag(matched)}\`` : '';
      const comment = item.comment.trim();
      const commentPart = comment
        ? comment
        : zh
          ? '（见图中对应编号位置）'
          : '(see numbered marker in screenshot)';

      lines.push(`- #${item.index} ${shapeLabel}${refSuffix}：${commentPart}`);
    }
  }

  const trimmedNote = generalNote?.trim();
  if (trimmedNote) {
    lines.push('');
    lines.push(zh ? `补充说明：${trimmedNote}` : `Additional note: ${trimmedNote}`);
  }

  lines.push('');
  lines.push(
    zh
      ? `提示：如需精确定位 DOM 或交互，可运行 \`pm.py workbench snapshot ${frame.sessionId}\`。`
      : `Hint: run \`pm.py workbench snapshot ${frame.sessionId}\` to inspect live refs before acting.`,
  );

  return lines.join('\n');
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  num: number,
  radius: number,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = CANVAS_STROKE_COLOR;
  ctx.fill();
  ctx.lineWidth = Math.max(2, radius * 0.18);
  ctx.strokeStyle = CANVAS_HALO_COLOR;
  ctx.stroke();

  ctx.fillStyle = CANVAS_HALO_COLOR;
  ctx.font = `700 ${Math.round(radius * 1.15)}px -apple-system, BlinkMacSystemFont, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`#${num}`, cx, cy + 0.5);
  ctx.restore();
}

function drawAnnotationsOnContext(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  items: readonly WorkbenchAnnotationItem[],
): void {
  const scale = Math.max(1, Math.min(width, height) / 720);
  const strokeW = Math.max(2.5, 3 * scale);
  const badgeR = Math.max(13, 14 * scale);

  for (const item of items) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (item.tool === 'rect') {
      const r = normalizeRectCoords(item);
      const x = r.x * width;
      const y = r.y * height;
      const w = r.w * width;
      const h = r.h * height;

      ctx.fillStyle = CANVAS_FILL_TINT;
      ctx.fillRect(x, y, w, h);

      ctx.strokeStyle = CANVAS_HALO_COLOR;
      ctx.lineWidth = strokeW + 2.5;
      ctx.strokeRect(x, y, w, h);

      ctx.strokeStyle = CANVAS_STROKE_COLOR;
      ctx.lineWidth = strokeW;
      ctx.strokeRect(x, y, w, h);

      const bx = Math.min(width - badgeR - 2, Math.max(badgeR + 2, x));
      const by = Math.min(height - badgeR - 2, Math.max(badgeR + 2, y));
      drawBadge(ctx, bx, by, item.index, badgeR);
    } else if (item.tool === 'arrow') {
      const x1 = clamp01(item.x1) * width;
      const y1 = clamp01(item.y1) * height;
      const x2 = clamp01(item.x2) * width;
      const y2 = clamp01(item.y2) * height;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.max(14, 16 * scale);
      const headAngle = Math.PI / 6;

      const drawArrowPath = () => {
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - headLen * Math.cos(angle - headAngle), y2 - headLen * Math.sin(angle - headAngle));
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - headLen * Math.cos(angle + headAngle), y2 - headLen * Math.sin(angle + headAngle));
      };

      ctx.strokeStyle = CANVAS_HALO_COLOR;
      ctx.lineWidth = strokeW + 3;
      drawArrowPath();
      ctx.stroke();

      ctx.strokeStyle = CANVAS_STROKE_COLOR;
      ctx.lineWidth = strokeW;
      drawArrowPath();
      ctx.stroke();

      const bx = Math.min(width - badgeR - 2, Math.max(badgeR + 2, x1));
      const by = Math.min(height - badgeR - 2, Math.max(badgeR + 2, y1));
      drawBadge(ctx, bx, by, item.index, badgeR);
    } else {
      const cx = clamp01(item.x1) * width;
      const cy = clamp01(item.y1) * height;
      drawBadge(ctx, cx, cy, item.index, badgeR);
    }

    ctx.restore();
  }
}

/**
 * Composites the captured frame image + drawn annotations onto an offscreen canvas
 * and returns a `data:image/png;base64,...` string.
 */
export async function renderAnnotatedFramePng(
  frame: WorkbenchFramePayload,
  items: readonly WorkbenchAnnotationItem[],
  opts?: { timeoutMs?: number },
): Promise<string> {
  if (!frame.imageDataUrl) {
    throw new Error('Frame image data is missing');
  }
  // When there are no visual shapes drawn on the frame (e.g. general note only),
  // the original masked frame PNG is exact without needing Canvas compositing.
  if (items.length === 0) {
    return frame.imageDataUrl;
  }

  // Fail-closed whenever user annotations exist: NEVER silently send the unannotated image.
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new Error('Canvas rendering is unavailable; cannot composite annotated screenshot');
  }

  let probeCtx: CanvasRenderingContext2D | null = null;
  try {
    const probeCanvas = document.createElement('canvas');
    probeCtx = probeCanvas.getContext('2d');
  } catch {
    probeCtx = null;
  }
  if (!probeCtx) {
    throw new Error('Canvas 2D context is unavailable; cannot composite annotated screenshot');
  }

  const timeoutMs = Math.max(50, opts?.timeoutMs ?? 4000);

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finishOk = (val: string) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(val);
    };
    const finishErr = (message: string) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(new Error(message));
    };

    const timer = window.setTimeout(
      () => finishErr('Timed out decoding frame image for annotation compositing'),
      timeoutMs,
    );

    const img = new Image();
    img.onload = () => {
      try {
        const natW = Math.max(1, img.naturalWidth || frame.width || 1280);
        const natH = Math.max(1, img.naturalHeight || frame.height || 720);
        const maxSide = Math.max(natW, natH);
        const downscale = maxSide > MAX_COMPOSITE_DIM_PX ? MAX_COMPOSITE_DIM_PX / maxSide : 1;
        const outW = Math.max(1, Math.round(natW * downscale));
        const outH = Math.max(1, Math.round(natH * downscale));

        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finishErr('Canvas 2D context is unavailable; cannot composite annotated screenshot');
          return;
        }
        ctx.drawImage(img, 0, 0, outW, outH);
        drawAnnotationsOnContext(ctx, outW, outH, items);
        const outUrl = canvas.toDataURL('image/png');
        if (!outUrl || !outUrl.startsWith('data:image/png;base64,')) {
          finishErr('Canvas failed to export annotated PNG');
          return;
        }
        finishOk(outUrl);
      } catch (err) {
        finishErr(
          err instanceof Error
            ? `Failed to composite annotated screenshot: ${err.message}`
            : 'Failed to composite annotated screenshot',
        );
      }
    };
    img.onerror = () => finishErr('Failed to decode frame image for annotation compositing');
    img.src = frame.imageDataUrl;
  });
}

export interface SendWorkbenchAnnotationOptions {
  pm: PmRecord;
  pmTerm?: HcTerminal | null;
  frame: WorkbenchFramePayload;
  items: readonly WorkbenchAnnotationItem[];
  generalNote?: string;
  source?: 'desktop' | 'mirror';
  lang?: Lang;
}

export interface SendWorkbenchAnnotationResult {
  staged: StagedAttachment;
  text: string;
  wireText: string;
}

function generateAnnotationMsgId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `wb-ann-${Date.now()}-${rand}`;
}

export async function persistAnnotatedFrame(
  opts: Pick<SendWorkbenchAnnotationOptions, 'pm' | 'pmTerm' | 'frame' | 'items'>,
): Promise<StagedAttachment> {
  const projectSlug = resolveProjectSlug(opts.pm);
  const pngDataUrl = await renderAnnotatedFramePng(opts.frame, opts.items);
  return await tauriBridge.workbenchSaveAnnotationImage({
    projectSlug: projectSlug || null,
    sessionId: opts.frame.sessionId,
    pngBase64: pngDataUrl,
    machine: opts.pm.machine ?? null,
    terminal: opts.pmTerm?.address ?? opts.pm.terminal ?? null,
  });
}

/**
 * D4 One-Click Feedback: composites the annotated PNG, persists it safely in the project's
 * attachments directory, builds structured Markdown + attachment wire text, and sends it
 * directly to the current project PM.
 */
export async function sendWorkbenchAnnotationToPm(
  opts: SendWorkbenchAnnotationOptions,
): Promise<SendWorkbenchAnnotationResult> {
  const projectSlug = resolveProjectSlug(opts.pm);
  if (!projectSlug) {
    throw new Error(opts.lang === 'zh' ? '当前没有选中的项目 PM' : 'No active project PM selected');
  }

  const staged = await persistAnnotatedFrame(opts);
  const text = formatAnnotationFeedbackMessage({
    frame: opts.frame,
    items: opts.items,
    generalNote: opts.generalNote,
    source: opts.source ?? 'desktop',
    lang: opts.lang ?? 'zh',
  });
  const wireText = buildOutgoingMessage(text, [], [staged.path], {
    lang: opts.lang ?? 'zh',
  });
  const clientMsgId = generateAnnotationMsgId();

  let res = await tauriBridge.pmExec(
    ['project', 'send', projectSlug, '--msg-id', clientMsgId, `--text=${wireText}`],
    opts.pm.machine ?? null,
    opts.pm.repo || null,
  );

  if (
    res.code !== 0 &&
    /unrecognized arguments?:\s*--msg-id/i.test(`${res.stderr || ''}\n${res.stdout || ''}`)
  ) {
    res = await tauriBridge.pmExec(
      ['project', 'send', projectSlug, '--client-msg-id', clientMsgId, `--text=${wireText}`],
      opts.pm.machine ?? null,
      opts.pm.repo || null,
    );
  }

  if (res.code !== 0 && opts.pmTerm && opts.pmTerm.state === 'live') {
    const hcRes = await tauriBridge.hcSend(opts.pmTerm.address, wireText, false, false);
    if (hcRes.code !== 0) {
      throw new Error(hcRes.stderr || hcRes.stdout || res.stderr || res.stdout || 'Send failed');
    }
  } else if (res.code !== 0) {
    throw new Error(res.stderr || res.stdout || 'Failed to send annotation to PM');
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<AnnotationSentEventDetail>(WORKBENCH_ANNOTATION_SENT_EVENT, {
        detail: {
          projectSlug,
          pmName: opts.pm.name,
          staged,
          text,
        },
      }),
    );
  }

  return { staged, text, wireText };
}

/**
 * Secondary D4 flow: composites & persists the annotated PNG and inserts the structured
 * text + image attachment into the current project's message composer for further editing.
 */
export async function insertWorkbenchAnnotationToComposer(
  opts: SendWorkbenchAnnotationOptions,
): Promise<StagedAttachment> {
  const projectSlug = resolveProjectSlug(opts.pm);
  const staged = await persistAnnotatedFrame(opts);
  const text = formatAnnotationFeedbackMessage({
    frame: opts.frame,
    items: opts.items,
    generalNote: opts.generalNote,
    source: opts.source ?? 'desktop',
    lang: opts.lang ?? 'zh',
  });

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<AnnotationComposerInsertDetail>(WORKBENCH_ANNOTATION_INSERT_EVENT, {
        detail: {
          projectSlug,
          pmName: opts.pm.name,
          text,
          attachment: {
            path: staged.path,
            name: staged.name,
            bytes: staged.bytes,
            isImage: true,
          },
        },
      }),
    );
  }

  return staged;
}
