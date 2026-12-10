import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Loader2,
  MapPin,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type {
  HcTerminal,
  PmRecord,
  WorkbenchFrameElement,
  WorkbenchFramePayload,
} from '../../bridge/types';
import {
  type AnnotationTool,
  clamp01,
  elementToNormalizedBox,
  findHoveredFrameElement,
  formatElementTag,
  type Lang,
  matchAnnotationElement,
  normalizeRectCoords,
  type SendWorkbenchAnnotationResult,
  sendWorkbenchAnnotationToPm,
  type WorkbenchAnnotationItem,
} from '../../domain';
import styles from './WorkbenchAnnotator.module.css';

export interface WorkbenchAnnotatorProps {
  frame: WorkbenchFramePayload;
  pm: PmRecord | null;
  pmTerm?: HcTerminal | null;
  source: 'desktop' | 'mirror';
  compact?: boolean;
  lang: Lang;
  onExit: () => void;
  onSent?: (res: SendWorkbenchAnnotationResult) => void;
  onInserted?: () => void;
}

interface DraftShape {
  tool: AnnotationTool;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function makeItemId(): string {
  return `ann-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function formatCompactElementBadge(
  el: WorkbenchFrameElement | null | undefined,
  boxPx?: { w: number; h: number },
): string {
  if (el) {
    const label = el.role || 'element';
    return `${label} · ${Math.round(el.w)}×${Math.round(el.h)}`;
  }
  if (boxPx) {
    return `${Math.round(boxPx.w)}×${Math.round(boxPx.h)}`;
  }
  return 'region';
}

function formatCardSelector(el: WorkbenchFrameElement | null | undefined, zh: boolean): string {
  if (!el) return zh ? '已选区域' : 'Selected region';
  const name = el.name?.trim();
  const base = el.role ? `${el.role}${el.ref ? ` (${el.ref})` : ''}` : el.ref;
  return name ? `${base} · ${name.slice(0, 28)}` : base;
}

export const WorkbenchAnnotator: React.FC<WorkbenchAnnotatorProps> = ({
  frame,
  pm,
  pmTerm = null,
  source,
  compact = false,
  lang,
  onExit,
  onSent,
}) => {
  const zh = lang === 'zh';
  const isDesktop = source === 'desktop';

  const [tool, setTool] = useState<AnnotationTool>('rect');
  const [items, setItems] = useState<WorkbenchAnnotationItem[]>([]);
  const [hoveredElement, setHoveredElement] = useState<WorkbenchFrameElement | null>(null);
  const [draft, setDraft] = useState<DraftShape | null>(null);
  const [commentText, setCommentText] = useState<string>('');
  const [busySending, setBusySending] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [statusBanner, setStatusBanner] = useState<string>('');

  const stageRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef<DraftShape | null>(null);
  draftRef.current = draft;

  const vw = Math.max(1, frame.viewportWidth || frame.width || 1);
  const vh = Math.max(1, frame.viewportHeight || frame.height || 1);

  const activeItem = items.length > 0 ? items[items.length - 1] : null;

  const handleUndo = useCallback(() => {
    setItems((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
    setStatusBanner('');
    setErrorMsg('');
  }, []);

  const handleClear = useCallback(() => {
    setItems([]);
    setDraft(null);
    setCommentText('');
    setStatusBanner('');
    setErrorMsg('');
  }, []);

  // Esc exits cleanly (first closes card if open on desktop, or exits selection mode)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onExit();
        return;
      }
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey && !inInput) {
        e.preventDefault();
        handleUndo();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleUndo, onExit]);

  const toNormalizedPoint = useCallback((clientX: number, clientY: number) => {
    const el = stageRef.current;
    if (!el) return { x: 0.5, y: 0.5 };
    const r = el.getBoundingClientRect();
    const w = Math.max(1, r.width);
    const h = Math.max(1, r.height);
    return {
      x: clamp01((clientX - r.left) / w),
      y: clamp01((clientY - r.top) / h),
    };
  }, []);

  const selectDesktopElementOrRect = useCallback(
    (shape: DraftShape, matchedOverride?: WorkbenchFrameElement | null) => {
      const matched =
        matchedOverride !== undefined
          ? matchedOverride
          : matchAnnotationElement(shape, frame.elements, vw, vh);
      let x1 = shape.x1;
      let y1 = shape.y1;
      let x2 = shape.x2;
      let y2 = shape.y2;
      if (matched && shape.tool === 'pin') {
        const box = elementToNormalizedBox(matched, vw, vh);
        x1 = box.left;
        y1 = box.top;
        x2 = box.left + box.width;
        y2 = box.top + box.height;
      }
      const nextItem: WorkbenchAnnotationItem = {
        id: makeItemId(),
        index: 1,
        tool: matched && shape.tool === 'pin' ? 'rect' : shape.tool,
        x1,
        y1,
        x2,
        y2,
        comment: '',
        matchedElement: matched,
      };
      setItems([nextItem]);
      setCommentText('');
      setStatusBanner('');
      setErrorMsg('');
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 10);
    },
    [frame.elements, vw, vh],
  );

  const commitMirrorShape = useCallback(
    (shape: DraftShape) => {
      const matched = matchAnnotationElement(shape, frame.elements, vw, vh);
      setItems((prev) => [
        ...prev,
        {
          id: makeItemId(),
          index: prev.length + 1,
          tool: shape.tool,
          x1: shape.x1,
          y1: shape.y1,
          x2: shape.x2,
          y2: shape.y2,
          comment: '',
          matchedElement: matched,
        },
      ]);
      setStatusBanner('');
      setErrorMsg('');
    },
    [frame.elements, vw, vh],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const pt = toNormalizedPoint(e.clientX, e.clientY);
      if (!isDesktop && tool === 'pin') {
        commitMirrorShape({ tool: 'pin', x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
        return;
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore in jsdom
      }
      const next: DraftShape = {
        tool: isDesktop ? 'rect' : tool,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
      };
      draftRef.current = next;
      setDraft(next);
    },
    [commitMirrorShape, isDesktop, toNormalizedPoint, tool],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const pt = toNormalizedPoint(e.clientX, e.clientY);
      const cur = draftRef.current;
      if (cur) {
        const next: DraftShape = { ...cur, x2: pt.x, y2: pt.y };
        draftRef.current = next;
        setDraft(next);
        return;
      }
      if (isDesktop && !activeItem) {
        const hit = findHoveredFrameElement(pt.x, pt.y, frame.elements, vw, vh);
        setHoveredElement((prev) => (prev?.ref === hit?.ref ? prev : hit));
      }
    },
    [activeItem, frame.elements, isDesktop, toNormalizedPoint, vh, vw],
  );

  const finalizeDraft = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const cur = draftRef.current;
      if (!cur) return;
      draftRef.current = null;
      setDraft(null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore
      }
      const pt = toNormalizedPoint(e.clientX, e.clientY);
      const finalShape: DraftShape = { ...cur, x2: pt.x, y2: pt.y };
      const dist = Math.hypot(finalShape.x2 - finalShape.x1, finalShape.y2 - finalShape.y1);

      if (isDesktop) {
        if (dist < 0.012) {
          // Single click: pick the exact hovered DOM element (or drop a clean pin at click point)
          const hit = findHoveredFrameElement(pt.x, pt.y, frame.elements, vw, vh);
          selectDesktopElementOrRect(
            { tool: 'pin', x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y },
            hit,
          );
          return;
        }
        selectDesktopElementOrRect(finalShape);
        return;
      }

      if (dist < 0.012) return;
      commitMirrorShape(finalShape);
    },
    [
      commitMirrorShape,
      frame.elements,
      isDesktop,
      selectDesktopElementOrRect,
      toNormalizedPoint,
      vh,
      vw,
    ],
  );

  const canSubmit = Boolean(pm) && !busySending && (items.length > 0 || Boolean(commentText.trim()));

  const handleSendToPm = useCallback(async () => {
    if (!pm || !canSubmit) return;
    setBusySending(true);
    setErrorMsg('');
    setStatusBanner('');
    try {
      const enrichedItems =
        isDesktop && items.length > 0
          ? items.map((it, idx) =>
              idx === items.length - 1 ? { ...it, comment: commentText.trim() } : it,
            )
          : items;
      const res = await sendWorkbenchAnnotationToPm({
        pm,
        pmTerm,
        frame,
        items: enrichedItems,
        generalNote: isDesktop ? '' : commentText.trim(),
        source,
        lang,
      });
      setStatusBanner(zh ? '已发送给 PM' : 'Sent to PM');
      onSent?.(res);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : zh ? '发送给 PM 失败' : 'Failed to send to PM',
      );
    } finally {
      setBusySending(false);
    }
  }, [pm, canSubmit, isDesktop, items, commentText, pmTerm, frame, source, lang, zh, onSent]);

  // Compute active highlight rectangle for desktop zero-chrome element picker
  const desktopHighlight = useMemo(() => {
    if (!isDesktop) return null;
    if (draft) {
      const r = normalizeRectCoords(draft);
      if (r.w < 0.004 && r.h < 0.004) return null;
      return {
        box: { left: r.x, top: r.y, width: r.w, height: r.h },
        label: formatCompactElementBadge(null, { w: r.w * vw, h: r.h * vh }),
        locked: false,
      };
    }
    if (activeItem) {
      if (activeItem.matchedElement) {
        const box = elementToNormalizedBox(activeItem.matchedElement, vw, vh);
        return {
          box,
          label: formatCompactElementBadge(activeItem.matchedElement),
          locked: true,
        };
      }
      const r = normalizeRectCoords(activeItem);
      const w = Math.max(0.02, r.w);
      const h = Math.max(0.02, r.h);
      return {
        box: {
          left: Math.min(1 - w, Math.max(0, r.x)),
          top: Math.min(1 - h, Math.max(0, r.y)),
          width: w,
          height: h,
        },
        label: formatCompactElementBadge(null, { w: r.w * vw, h: r.h * vh }),
        locked: true,
      };
    }
    if (hoveredElement) {
      return {
        box: elementToNormalizedBox(hoveredElement, vw, vh),
        label: formatCompactElementBadge(hoveredElement),
        locked: false,
      };
    }
    return null;
  }, [isDesktop, draft, activeItem, hoveredElement, vw, vh]);

  // Smart in-place positioning for the minimalist white/dark feedback card (never clips edges or overlaps tag)
  const floatingCardStyle = useMemo<React.CSSProperties>(() => {
    if (!desktopHighlight || !activeItem) return {};
    const { box } = desktopHighlight;
    const placeAbove = box.top + box.height > 0.52;
    const anchorRight = box.left + box.width * 0.5 > 0.5;
    const horiz: React.CSSProperties = anchorRight
      ? { right: 12 }
      : { left: `max(12px, ${(box.left * 100).toFixed(2)}%)` };

    if (placeAbove) {
      const bottomPct = (1 - box.top) * 100;
      return {
        ...horiz,
        bottom: `min(calc(100% - 140px), calc(${bottomPct.toFixed(2)}% + 26px))`,
      };
    }
    const topPct = (box.top + box.height) * 100;
    return {
      ...horiz,
      top: `min(calc(100% - 140px), calc(${topPct.toFixed(2)}% + 10px))`,
    };
  }, [desktopHighlight, activeItem]);

  if (isDesktop) {
    const selectorTitle = formatCardSelector(activeItem?.matchedElement, zh);
    return (
      <div
        data-testid="workbench-annotator"
        data-annotate-source="desktop"
        className={styles.root}
      >
        <div className={styles.desktopStageWrap}>
          <div
            ref={stageRef}
            data-testid="annotate-canvas-stage"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerLeave={() => {
              if (!activeItem) setHoveredElement(null);
            }}
            onPointerUp={finalizeDraft}
            onPointerCancel={() => {
              draftRef.current = null;
              setDraft(null);
            }}
            className={styles.stage}
          >
            <img
              src={frame.imageDataUrl}
              alt={frame.title || frame.url}
              draggable={false}
              data-testid="annotate-frame-img"
              className={styles.stageImg}
            />

            {/* 1.5px Crisp Blue Highlight Box (Aligned at Any Zoom Level) */}
            {desktopHighlight && (
              <div
                data-testid="annotate-element-highlight"
                data-locked={desktopHighlight.locked ? 'true' : 'false'}
                className={`${styles.elementHighlight} ${
                  desktopHighlight.locked ? styles.elementHighlightLocked : ''
                }`}
                style={{
                  left: `${(desktopHighlight.box.left * 100).toFixed(3)}%`,
                  top: `${(desktopHighlight.box.top * 100).toFixed(3)}%`,
                  width: `${(desktopHighlight.box.width * 100).toFixed(3)}%`,
                  height: `${(desktopHighlight.box.height * 100).toFixed(3)}%`,
                }}
              >
                <span
                  data-testid="annotate-element-tag"
                  className={`${styles.elementTag} ${
                    desktopHighlight.box.top < 0.06 ? styles.elementTagBelow : ''
                  }`}
                >
                  {desktopHighlight.label}
                </span>
              </div>
            )}

            {/* In-Place Minimalist Floating Feedback Card */}
            {activeItem && (
              <div
                data-testid="annotate-inline-card"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className={styles.floatingCard}
                style={floatingCardStyle}
              >
                <div className={styles.cardHeader}>
                  <span
                    data-testid="annotate-selected-selector"
                    title={formatElementTag(activeItem.matchedElement) || selectorTitle}
                    className={styles.cardSelector}
                  >
                    {selectorTitle}
                  </span>
                  <button
                    type="button"
                    data-testid="annotate-exit-btn"
                    onClick={onExit}
                    className={styles.cardCancelBtn}
                  >
                    {zh ? 'Esc 取消' : 'Esc Cancel'}
                  </button>
                </div>

                <textarea
                  ref={textareaRef}
                  data-testid="annotate-comment-input-1"
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendToPm();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      onExit();
                    }
                  }}
                  placeholder={
                    zh
                      ? '输入修改说明，按 Enter 直接发送给 PM…'
                      : 'Describe the change, press Enter to send to PM…'
                  }
                  className={styles.cardTextarea}
                />

                {errorMsg && <div className={styles.cardError}>{errorMsg}</div>}
                {statusBanner && (
                  <div data-testid="annotate-success-banner" className={styles.cardSuccess}>
                    <Check size={12} strokeWidth={2} />
                    <span>{statusBanner}</span>
                  </div>
                )}

                <div className={styles.cardFooter}>
                  <span className={styles.cardMetaHint}>
                    {zh ? '附带 DOM 节点与截图' : 'Includes DOM node & screenshot'}
                  </span>
                  <button
                    type="button"
                    data-testid="annotate-send-btn"
                    disabled={!canSubmit}
                    onClick={() => void handleSendToPm()}
                    className={styles.cardSendBtn}
                  >
                    {busySending ? (
                      <Loader2 size={12} className="spinner" />
                    ) : null}
                    <span>{zh ? '发送给 PM ↵' : 'Send to PM ↵'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Mirror Mode (Web / iOS Read-Only Mirror)
  const mirrorTools: Array<{ id: AnnotationTool; label: string; icon: React.ReactNode }> = [
    { id: 'rect', label: zh ? '框选' : 'Box', icon: <Square size={12.5} strokeWidth={1.5} /> },
    { id: 'arrow', label: zh ? '箭头' : 'Arrow', icon: <ArrowUpRight size={13} strokeWidth={1.5} /> },
    { id: 'pin', label: zh ? '点标' : 'Pin', icon: <MapPin size={12.5} strokeWidth={1.5} /> },
  ];

  const allShapesForOverlay = [
    ...items.map((it) => ({ ...it, isDraft: false })),
    ...(draft ? [{ id: '__draft__', index: items.length + 1, ...draft, isDraft: true }] : []),
  ];

  return (
    <div
      data-testid="workbench-annotator"
      data-annotate-source="mirror"
      className={styles.root}
    >
      <div data-testid="annotate-toolbar" className={styles.mirrorToolbar}>
        <div role="group" aria-label={zh ? '批注工具' : 'Annotation tools'} className={styles.mirrorSeg}>
          {mirrorTools.map((entry) => {
            const active = tool === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                data-testid={`annotate-tool-${entry.id}`}
                aria-pressed={active}
                onClick={() => setTool(entry.id)}
                className={`${styles.mirrorSegBtn} ${active ? styles.mirrorSegBtnActive : ''}`}
              >
                {entry.icon}
                <span>{entry.label}</span>
              </button>
            );
          })}
        </div>

        <div className={styles.mirrorActionGroup}>
          <button
            type="button"
            data-testid="annotate-undo-btn"
            disabled={items.length === 0}
            onClick={handleUndo}
            aria-label={zh ? '撤销' : 'Undo'}
            className={styles.mirrorGhostBtn}
          >
            <Undo2 size={13} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            data-testid="annotate-clear-btn"
            disabled={items.length === 0}
            onClick={handleClear}
            aria-label={zh ? '清空' : 'Clear'}
            className={styles.mirrorGhostBtn}
          >
            <Trash2 size={12.5} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            data-testid="annotate-exit-btn"
            onClick={onExit}
            aria-label={zh ? '退出批注' : 'Exit annotation'}
            className={styles.mirrorGhostBtn}
          >
            <X size={13} strokeWidth={1.5} />
            {!compact && <span>{zh ? '退出' : 'Exit'}</span>}
          </button>
        </div>
      </div>

      <div className={styles.mirrorStageWrap}>
        <div
          ref={stageRef}
          data-testid="annotate-canvas-stage"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finalizeDraft}
          onPointerCancel={() => {
            draftRef.current = null;
            setDraft(null);
          }}
          className={styles.mirrorStageFrame}
        >
          <img
            src={frame.imageDataUrl}
            alt={frame.title || frame.url}
            draggable={false}
            data-testid="annotate-frame-img"
            className={styles.stageImg}
          />
          <svg
            viewBox="0 0 1000 1000"
            preserveAspectRatio="none"
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              pointerEvents: 'none',
            }}
          >
            {allShapesForOverlay.map((shape) => {
              if (shape.tool === 'rect') {
                const r = normalizeRectCoords(shape);
                return (
                  <rect
                    key={shape.id}
                    x={r.x * 1000}
                    y={r.y * 1000}
                    width={r.w * 1000}
                    height={r.h * 1000}
                    fill="color-mix(in srgb, var(--accent) 10%, transparent)"
                    stroke="var(--accent)"
                    strokeWidth={1.5}
                    strokeDasharray={shape.isDraft ? '5 4' : undefined}
                    vectorEffect="non-scaling-stroke"
                  />
                );
              }
              if (shape.tool === 'arrow') {
                const x1 = shape.x1 * 1000;
                const y1 = shape.y1 * 1000;
                const x2 = shape.x2 * 1000;
                const y2 = shape.y2 * 1000;
                const angle = Math.atan2(y2 - y1, x2 - x1);
                const headLen = 26;
                const d = `M ${x1} ${y1} L ${x2} ${y2} M ${x2} ${y2} L ${x2 - headLen * Math.cos(angle - Math.PI / 6)} ${y2 - headLen * Math.sin(angle - Math.PI / 6)} M ${x2} ${y2} L ${x2 - headLen * Math.cos(angle + Math.PI / 6)} ${y2 - headLen * Math.sin(angle + Math.PI / 6)}`;
                return (
                  <path
                    key={shape.id}
                    d={d}
                    fill="none"
                    stroke="var(--accent)"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    vectorEffect="non-scaling-stroke"
                  />
                );
              }
              return null;
            })}
          </svg>
          {items.map((item) => {
            const pos =
              item.tool === 'rect'
                ? (() => {
                    const r = normalizeRectCoords(item);
                    return { x: r.x, y: r.y };
                  })()
                : { x: item.x1, y: item.y1 };
            return (
              <span
                key={item.id}
                data-testid={`annotate-badge-${item.index}`}
                className={styles.mirrorBadge}
                style={{ left: `${pos.x * 100}%`, top: `${pos.y * 100}%` }}
              >
                #{item.index}
              </span>
            );
          })}
        </div>
      </div>

      <div className={styles.mirrorTray}>
        {errorMsg && <div className={styles.cardError}>{errorMsg}</div>}
        {statusBanner && (
          <div data-testid="annotate-success-banner" className={styles.cardSuccess}>
            <Check size={12} strokeWidth={2} />
            <span>{statusBanner}</span>
          </div>
        )}
        <div className={styles.mirrorFooterRow}>
          <input
            type="text"
            data-testid="annotate-comment-input-1"
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleSendToPm();
              }
            }}
            placeholder={zh ? '补充批注说明…' : 'Add feedback note…'}
            className={styles.mirrorNoteInput}
          />
          <button
            type="button"
            data-testid="annotate-send-btn"
            disabled={!canSubmit}
            onClick={() => void handleSendToPm()}
            className={styles.cardSendBtn}
          >
            {busySending ? <Loader2 size={12} className="spinner" /> : null}
            <span>{zh ? '发送给 PM ↵' : 'Send to PM ↵'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};

export default WorkbenchAnnotator;
