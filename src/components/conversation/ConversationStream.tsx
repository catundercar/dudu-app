import { useConversationScroll } from '../shared/useConversationScroll';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertCircle,
  ArrowDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownRight,
  CornerRightUp,
  File as FileIcon,
  Loader2,
  Quote,
  RotateCcw,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, PmRecord, TaskRecord } from '../../bridge/types';
import {
  age,
  applyIncidentProgressDowngrade,
  buildConversationTurns,
  clock,
  type ConversationTurn,
  type DecisionPart,
  detectLiveProgressAfterIncident,
  fileName,
  formatHcErrorMessage,
  formatQuoteScopeLabel,
  type IncidentLiveProgressKind,
  type IncidentTimelineBlock,
  isApiErrorMessageText,
  isImagePath,
  type Lang,
  normalizeQuote,
  type PmReplyPart,
  projectDisplayName,
  type QuestionCardPart,
  quickProjectSlugForPm,
  type QuoteItem,
  type ReminderTimelineBlock,
  t,
  terminalFor,
  terminalLiveStatus,
  type ThreadSpawnRow,
  type TimelineBlock,
  todayDateString,
  type UserMessageBlock,
  visibleUserDeliveryStage,
} from '../../domain';
import { copyTextToClipboard } from '../../domain/clipboard';
import { useApp } from '../../state/AppContext';
import { useMessageContextMenu } from './useMessageContextMenu';
import { FloatingQuoteToolbar } from './FloatingQuoteToolbar';
import type { InlineRemarkAnchorRect } from './InlineQuoteRemarkPopover';
import { useLocalImageSrc } from './localImageCache';
import { ApiErrorMessageCard } from './ApiErrorMessageCard';
import { SystemNoticePill } from './SystemNoticePill';
import { ChatMarkdown } from './ChatMarkdown';
import { ConversationLoading } from './ConversationLoading';
import { QuestionCard, ReminderCard } from '../shared';
import { parseAnnotatedQuoteMessage } from './quoteStack';

export interface ConversationStreamProps {
  pm: PmRecord;
  blocks: TimelineBlock[];
  tasks: TaskRecord[];
  terminals: HcTerminal[];
  isPmWorking: boolean;
  statusNotice?: React.ReactNode;
  waitingForReply?: boolean;
  pmTurnInfo?: Record<string, unknown> | null;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  earlierLoadedCount: number;
  loadingInitial?: boolean;
  readError?: string | null;
  padX?: number;
  highlightedKey?: string | null;
  scrollRequest?: { key: string; nonce: number } | null;
  onLoadEarlier: () => void;
  onToggleReplyFold: (replyKey: string) => void;
  onAddQuote: (quote: QuoteItem, anchorRect?: InlineRemarkAnchorRect | null) => void;
  activeRemarkAnchorKey?: string | null;
  inlineRemarkOpen?: boolean;
  onStreamScrollDelta?: (deltaY: number) => void;
  onAnswerQuestion: (question: QuestionCardPart, option: string, optionIndex: number) => void;
  onStartCustomAnswer?: (question: QuestionCardPart) => void;
  onRetryPending: (userBlock: UserMessageBlock) => void;
  onDismissFailedPending?: (userBlock: UserMessageBlock) => void;
  lang?: Lang;
}


export function DuduAvatar({ size = 28, working = false }: { size?: number; working?: boolean }) {
  return (
    <div
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        minWidth: size,
        minHeight: size,
        borderRadius: 'var(--radius-pill)',
        backgroundColor: 'var(--surface)',
        border: working
          ? '1px solid color-mix(in srgb, var(--working) 48%, var(--border))'
          : '1px solid var(--border)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--foreground)',
        flexShrink: 0,
        boxShadow: 'var(--shadow-card)',
      }}
    >
      <svg
        width={Math.round(size * 0.6)}
        height={Math.round(size * 0.6)}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3.5 10.5v3.75a4.25 4.25 0 0 0 8.5 0V10.5" />
        <path d="M12 10.5v3.75a4.25 4.25 0 0 0 8.5 0V10.5" />
        <circle cx="7.75" cy="5.4" r="1.7" fill="currentColor" stroke="none" />
        <circle cx="16.25" cy="5.4" r="1.7" fill="currentColor" stroke="none" />
      </svg>
    </div>
  );
}

function UserAttachmentChip({
  filePath,
  pm,
}: {
  filePath: string;
  pm: PmRecord;
}) {
  const { setLightboxImage, mergedState, bootstrap } = useApp();
  const isImg = isImagePath(filePath);
  const ledgerHome = mergedState.home || bootstrap?.ledgerHome || '~/.dudu';
  const { src } = useLocalImageSrc(isImg ? filePath : null, {
    repo: pm.repo,
    ledgerHome,
    slug: pm.slug,
    machine: pm.machine,
  });

  if (isImg && src) {
    return (
      <button
        type="button"
        onClick={() =>
          setLightboxImage({
            src,
            path: filePath,
            machine: pm.machine ?? null,
            alt: fileName(filePath),
          })
        }
        title={fileName(filePath)}
        style={{
          padding: 0,
          borderRadius: 'var(--radius-lg)',
          overflow: 'hidden',
          border: '1px solid var(--border)',
          backgroundColor: 'var(--surface)',
          cursor: 'zoom-in',
          display: 'block',
        }}
      >
        <img
          src={src}
          alt={fileName(filePath)}
          style={{
            maxWidth: 210,
            maxHeight: 140,
            display: 'block',
            objectFit: 'cover',
          }}
        />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void tauriBridge.revealInFinder(filePath)}
      title={filePath}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 9px',
        borderRadius: 'var(--radius-lg)',
        backgroundColor: 'var(--surface)',
        border: '1px solid var(--border)',
        fontSize: 12,
        color: 'var(--foreground)',
      }}
    >
      <FileIcon size={12.5} style={{ color: 'var(--muted)' }} />
      <span
        className="font-mono"
        style={{
          maxWidth: 180,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {fileName(filePath)}
      </span>
    </button>
  );
}

function formatPmTurnLiveHint(
  pmTurnInfo: Record<string, unknown> | null | undefined,
  lang: Lang,
): string {
  if (!pmTurnInfo || typeof pmTurnInfo !== 'object') return '';
  const startedMs = Number(pmTurnInfo.started_ms ?? pmTurnInfo.startedAt ?? 0);
  const elapsedMs = startedMs > 0 ? Math.max(0, Date.now() - startedMs) : 0;
  const dur = elapsedMs >= 4000 ? age(elapsedMs, lang) : '';
  const activity = pmTurnInfo.activity as { kind?: string; tool?: string; summary?: string } | undefined;
  const toolSummary = String(
    activity?.summary || activity?.tool || pmTurnInfo.tool_summary || pmTurnInfo.tool || '',
  ).trim();

  if (toolSummary) {
    return dur
      ? t(lang, 'pmTurnTool', toolSummary, dur)
      : lang === 'zh'
        ? `正在运行 ${toolSummary}`
        : `Running ${toolSummary}`;
  }
  if (dur) {
    return t(lang, 'pmTurnThinking', dur);
  }
  return '';
}

export const ConversationStream: React.FC<ConversationStreamProps> = ({
  pm,
  blocks,
  tasks,
  terminals,
  isPmWorking,
  statusNotice,
  waitingForReply,
  pmTurnInfo = null,
  hasEarlier,
  loadingEarlier,
  earlierLoadedCount,
  loadingInitial = false,
  readError = null,
  padX = 24,
  highlightedKey = null,
  scrollRequest = null,
  onLoadEarlier,
  onToggleReplyFold,
  onAddQuote,
  activeRemarkAnchorKey = null,
  inlineRemarkOpen = false,
  onStreamScrollDelta,
  onAnswerQuestion,
  onStartCustomAnswer,
  onRetryPending,
  onDismissFailedPending,
  lang: langProp,
}) => {
  const app = useApp();
  const lang = langProp ?? app.lang;
  const messageMenu = useMessageContextMenu(lang, onAddQuote);
  const today = todayDateString();

  const { scrollRef, scrollToBottom, handleContentChange, recordScroll, isScrolledAway, unseenNewCount } = useConversationScroll();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const prevProjectRef = useRef<string>('');
  const prevMessageKeys = useRef<Set<string>>(new Set());
  const prependAnchorRef = useRef<{
    count: number;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);

  const [localFlashKey, setLocalFlashKey] = useState<string | null>(null);
  const [unfoldedIncidents, setUnfoldedIncidents] = useState<Set<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const activeHighlightKey = highlightedKey || localFlashKey;

  // Build lookup of raw markdown by event key for FloatingQuoteToolbar (`locateQuoteRange`)
  const turns = useMemo(() => buildConversationTurns(blocks), [blocks]);
  const rawTextByEventKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const blk of blocks) {
      if (blk.kind === 'user') {
        map.set(blk.key, blk.text || blk.rawText);
      }
    }
    for (const turn of turns) {
      if (turn.reply) {
        map.set(turn.reply.key, turn.reply.text);
      }
      for (const act of turn.activities) {
        if (act.kind === 'question') {
          map.set(act.key, act.text);
        }
      }
    }
    return map;
  }, [blocks, turns]);

  const jumpToItemKey = useCallback((targetKey: string) => {
    const el = scrollRef.current;
    if (!el || !targetKey) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(targetKey)
        : targetKey.replace(/"/g, '\\"');
    const node =
      el.querySelector<HTMLElement>(`[data-item-key="${escaped}"]`) ||
      el.querySelector<HTMLElement>(`[data-event-key="${escaped}"]`) ||
      el.querySelector<HTMLElement>(`[data-thread-id="${escaped.replace(/^thread:/, '')}"]`);

    if (node) {
      if (typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      setLocalFlashKey(targetKey);
      window.setTimeout(() => {
        setLocalFlashKey((cur) => (cur === targetKey ? null : cur));
      }, 1500);
    }
  }, []);

  // Respond to external scroll requests (Bell 🔔 cycle, Search hit Enter, Composer quote click)
  useEffect(() => {
    if (!scrollRequest?.key) return;
    const id = window.requestAnimationFrame(() => {
      jumpToItemKey(scrollRequest.key);
    });
    return () => window.cancelAnimationFrame(id);
  }, [scrollRequest, jumpToItemKey]);

  // Preserve exact scroll position (`scrollHeight` delta) when prepending earlier history!
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = prependAnchorRef.current;
    if (!el || !anchor) return;
    if (earlierLoadedCount > anchor.count) {
      const delta = el.scrollHeight - anchor.scrollHeight;
      if (delta > 0) {
        el.scrollTop = anchor.scrollTop + delta;
      }
      prependAnchorRef.current = null;
    }
  }, [earlierLoadedCount, blocks.length]);

  const handleLoadEarlierClick = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = {
        count: earlierLoadedCount,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    }
    onLoadEarlier();
  }, [earlierLoadedCount, onLoadEarlier]);

  // Auto-follow on project switch & tail growth when near bottom
  const messageKeys = useMemo(() => blocks.flatMap(block => {
    if (block.kind === 'user') return [block.msgId ? `user-id:${block.msgId}` : block.key];
    if (block.kind === 'turn') return block.parts.flatMap(part =>
      part.kind === 'about' || part.kind === 'typing' ? [] : [part.key]);
    return block.kind === 'incident' || block.kind === 'system_notice' || block.kind === 'reminder' ? [block.key] : [];
  }), [blocks]);

  useLayoutEffect(() => {
    const previous = prevMessageKeys.current;
    prevMessageKeys.current = new Set(messageKeys);
    if (prevProjectRef.current !== pm.name) {
      prevProjectRef.current = pm.name;
      scrollToBottom();
      return;
    }

    // Only the suffix after the last known message is new. Loading older history
    // or updating a reply in place must not add unread messages.
    let added = 0;
    for (let i = messageKeys.length - 1; i >= 0 && !previous.has(messageKeys[i]); i--) {
      added++;
    }
    const userJustSent = added > 0 && blocks.some(block =>
      block.kind === 'user' && block.key.startsWith('pending:') &&
      !previous.has(block.msgId ? `user-id:${block.msgId}` : block.key));
    if (added || !prependAnchorRef.current) handleContentChange(added, userJustSent);
  }, [pm.name, messageKeys, blocks, isPmWorking, scrollToBottom, handleContentChange]);

  // Keep pinned to bottom when images load if already near bottom
  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || !scroller || typeof ResizeObserver === 'undefined') return;

    let prevHeight = content.offsetHeight;
    const ro = new ResizeObserver(() => {
      const nextHeight = content.offsetHeight;
      if (nextHeight !== prevHeight && !prependAnchorRef.current) handleContentChange();
      prevHeight = nextHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [handleContentChange]);


  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const deltaY = recordScroll();
    if (deltaY !== 0) {
      onStreamScrollDelta?.(deltaY);
    }
  }, [recordScroll, onStreamScrollDelta]);

  const handleCopyMessage = useCallback(async (key: string, textToCopy: string) => {
    const clean = String(textToCopy ?? '').trim();
    if (!clean) return;
    const ok = await copyTextToClipboard(clean);
    if (!ok) return;
    setCopiedKey(key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? null : cur));
      copyTimerRef.current = null;
    }, 1500);
  }, []);

  const renderCopyButton = (key: string, textToCopy: string, testId: string) => {
    const isCopied = copiedKey === key;
    const label = isCopied ? t(lang, 'copied') : t(lang, 'copy');
    return (
      <button
        type="button"
        data-testid={testId}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handleCopyMessage(key, textToCopy)}
        title={label}
        aria-label={label}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3.5,
          padding: '1px 6px',
          borderRadius: 'var(--radius-sm)',
          fontSize: 11,
          color: isCopied ? 'var(--done)' : 'var(--dim)',
          backgroundColor: 'transparent',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.color = isCopied ? 'var(--done)' : 'var(--foreground)';
          e.currentTarget.style.backgroundColor = 'var(--hover)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.color = isCopied ? 'var(--done)' : 'var(--dim)';
          e.currentTarget.style.backgroundColor = 'transparent';
        }}
      >
        {isCopied ? <Check size={10.5} /> : <Copy size={10.5} />}
        <span>{label}</span>
      </button>
    );
  };

  const handleWholeReplyQuote = useCallback(
    (reply: PmReplyPart, e: React.MouseEvent<HTMLButtonElement>) => {
      const built = normalizeQuote(
        {
          id: `${reply.key}#full`,
          sourceEventKey: reply.key,
          author: 'PM',
          time: clock(reply.atMs ?? reply.at, today),
          fullText: reply.text,
          scope: 'message',
          scopeLabel: formatQuoteScopeLabel('message', undefined, lang),
        },
        lang,
      );
      if (built) {
        const rect = e.currentTarget.getBoundingClientRect();
        onAddQuote(built, {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: rect.height,
        });
      }
    },
    [today, lang, onAddQuote],
  );

  const isThreadLiveWorking = useCallback(
    (row: ThreadSpawnRow): boolean => {
      if (row.closed || row.cleanup || row.waiting || row.offline) return false;
      const taskRec = tasks.find((tk) => tk.id === row.task);
      const term = terminalFor(
        taskRec ?? { type: 'task', id: row.task, machine: pm.machine },
        terminals,
        pm.machine,
      );
      if (term) {
        return terminalLiveStatus(term) === 'working';
      }
      return row.tone === 'running';
    },
    [tasks, terminals, pm.machine],
  );

  const renderUserBubble = (
    b: UserMessageBlock,
    isLatestUser: boolean,
    hasFollowingPmReply: boolean,
  ) => {
    const isHighlighted = activeHighlightKey === b.key;
    const stage = visibleUserDeliveryStage(b, isLatestUser, hasFollowingPmReply);
    const bubbleOpacity = b.pending ? 0.65 : (stage === 'queued' || stage === 'pmWaitingPickup') ? 0.8 : 1;
    const annotated = parseAnnotatedQuoteMessage(b.rawText);
    const userCopyPayload = (b.text || b.rawText || '').trim();
    const userTimeStr = b.atMs || b.at ? clock(b.atMs ?? b.at, today) : '';

    const renderQuoteCard = (q: QuoteItem) => (
      <button
        key={q.id}
        type="button"
        data-testid="desktop-bubble-quote-card"
        onClick={() => q.sourceEventKey && jumpToItemKey(q.sourceEventKey)}
        title={q.sourceEventKey ? t(lang, 'quoteJump') : q.fullText}
        style={{
          width: '100%',
          textAlign: 'left',
          padding: '6px 9px',
          borderRadius: 'var(--radius-lg)',
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'stretch',
          gap: 7,
          cursor: q.sourceEventKey ? 'pointer' : 'default',
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 2.5,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--accent)',
            flexShrink: 0,
          }}
        />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          <span
            style={{
              fontSize: 11,
              color: 'var(--muted)',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <span>↩</span>
            <span>
              {[q.author || 'PM', q.time, q.scopeLabel].filter(Boolean).join(' · ')}
            </span>
          </span>
          <span
            style={{
              fontSize: 12,
              color: 'var(--foreground)',
              opacity: 0.9,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {q.preview || q.fullText}
          </span>
        </span>
      </button>
    );

    return (
      <div
        key={b.key}
        data-item-key={b.key}
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-end',
          gap: 5,
          width: '100%',
        }}
      >
        <div
          onContextMenu={e => messageMenu(e, b.key, b.rawText)}
          data-event-key={b.key}
          data-quote-author={lang === 'zh' ? '你' : 'You'}
          data-quote-time={b.atMs || b.at ? clock(b.atMs ?? b.at, today) : ''}
          style={{
            maxWidth: '72%',
            borderRadius: '18px 18px 6px 18px',
            backgroundColor: 'var(--raised)',
            border: b.failed
              ? '1px solid color-mix(in srgb, var(--ansi1) 50%, var(--border))'
              : isHighlighted
                ? '1px solid var(--accent)'
                : '1px solid var(--border-subtle)',
            boxShadow: isHighlighted
              ? '0 0 0 3px var(--selected)'
              : 'var(--shadow-card)',
            padding: '10px 14px',
            opacity: bubbleOpacity,
            transition: 'opacity 180ms ease, border-color 220ms ease, box-shadow 220ms ease',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          {/* Paired Multi-Quote Annotated Segments OR Standard Quote Cards + Body */}
          {annotated.isAnnotated ? (
            <div
              data-testid={`desktop-annotated-quotes-${b.key}`}
              style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              {annotated.answerPrefix ? (
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--muted)' }}>
                  {annotated.answerPrefix}
                </div>
              ) : null}
              {annotated.segments.map((seg) => (
                <div
                  key={seg.quote.id}
                  data-testid="desktop-annotated-quote-segment"
                  style={{ display: 'flex', flexDirection: 'column', gap: 5 }}
                >
                  {renderQuoteCard(seg.quote)}
                  {seg.reply ? (
                    <ChatMarkdown
                      markdown={seg.reply}
                      pm={pm}
                      tasks={tasks}
                      lang={lang}
                      onJumpToEvent={jumpToItemKey}
                    />
                  ) : null}
                </div>
              ))}
              {annotated.overallText ? (
                <div
                  style={{
                    paddingTop: 8,
                    borderTop: '1px solid var(--border-subtle)',
                  }}
                >
                  <ChatMarkdown
                    markdown={annotated.overallText}
                    pm={pm}
                    tasks={tasks}
                    lang={lang}
                    onJumpToEvent={jumpToItemKey}
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <>
              {/* Structured Quoted Blocks (`splitQuotedMessage`) */}
              {b.quotes.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  {b.quotes.map((q) => renderQuoteCard(q))}
                </div>
              ) : null}

              {/* User Message Body with `@` / `#` Mention Chips */}
              {b.text ? (
                <ChatMarkdown
                  markdown={b.text}
                  pm={pm}
                  tasks={tasks}
                  lang={lang}
                  onJumpToEvent={jumpToItemKey}
                />
              ) : null}
            </>
          )}

          {/* Attachment Thumbnails */}
          {b.files.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {b.files.map((fp) => (
                <UserAttachmentChip key={fp} filePath={fp} pm={pm} />
              ))}
            </div>
          ) : null}
        </div>

        {/* Status / Timestamp / Retry Row */}
        {b.failed ? (
          (() => {
            const failedText = formatHcErrorMessage(b.failed, b.failed);
            return (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: 11.5,
                  color: 'var(--ansi1)',
                  maxWidth: '72%',
                  minWidth: 0,
                }}
              >
                <AlertCircle size={12.5} style={{ flexShrink: 0 }} aria-hidden="true" />
                <span
                  title={failedText}
                  style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {failedText}
                </span>
                <button
                  type="button"
                  data-testid={`retry-send-${b.key}`}
                  onClick={() => onRetryPending(b)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'color-mix(in srgb, var(--ansi1) 15%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--ansi1) 36%, transparent)',
                    color: 'var(--ansi1)',
                    fontWeight: 600,
                    fontSize: 11,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <RotateCcw size={11} style={{ flexShrink: 0 }} aria-hidden="true" />
                  <span>{t(lang, 'retrySend')}</span>
                </button>
                {onDismissFailedPending ? (
                  <button
                    type="button"
                    data-testid={`dismiss-send-${b.key}`}
                    onClick={() => onDismissFailedPending(b)}
                    aria-label={t(lang, 'close')}
                    title={t(lang, 'close')}
                    style={{
                      color: 'var(--muted)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            );
          })()
        ) : stage ? (
          <div
            className="no-drag"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 11,
              color: stage === 'pmEndpointGone' ? 'var(--ansi1)' : 'var(--muted)',
              paddingRight: 2,
            }}
          >
            {userTimeStr ? (
              <>
                <span className="tabular-nums">{userTimeStr}</span>
                <span aria-hidden="true" style={{ opacity: 0.6 }}>·</span>
              </>
            ) : null}
            <span>{t(lang, stage)}</span>
            {userCopyPayload
              ? renderCopyButton(b.key, userCopyPayload, `copy-user-message-btn-${b.key}`)
              : null}
          </div>
        ) : b.pending ? (
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11,
              color: 'var(--dim)',
            }}
          >
            <span>{t(lang, 'sending')}</span>
          </div>
        ) : userTimeStr || userCopyPayload ? (
          <div
            className="no-drag"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              paddingRight: 2,
            }}
          >
            {userTimeStr ? (
              <span
                className="tabular-nums"
                style={{
                  fontSize: 11,
                  color: 'var(--dim)',
                }}
              >
                {userTimeStr}
              </span>
            ) : null}
            {userCopyPayload
              ? renderCopyButton(b.key, userCopyPayload, `copy-user-message-btn-${b.key}`)
              : null}
          </div>
        ) : null}
      </div>
    );
  };

  const renderThreadRow = (row: ThreadSpawnRow) => {
    const rowItemKey = `thread:${row.task}`;
    const isHighlighted =
      activeHighlightKey === rowItemKey || activeHighlightKey === row.task;
    const liveWorking = isThreadLiveWorking(row);

    const statusColor =
      row.tone === 'blocked'
        ? 'var(--blocked)'
        : row.tone === 'review'
          ? 'var(--ansi5)'
          : liveWorking
            ? 'var(--working)'
            : row.closed
              ? 'var(--done)'
              : 'var(--dim)';

    return (
      <button
        key={row.task}
        type="button"
        data-quote-author="PM"
        onContextMenu={e => messageMenu(e, rowItemKey, [row.numTag, row.title, row.latest].filter(Boolean).join(' '),
          () => app.openThreadInPanel(row.task, { title: row.title }))}
        data-thread-id={row.task}
        data-item-key={rowItemKey}
        onClick={() => app.openThreadInPanel(row.task, { title: row.title })}
        className="transition-craft"
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '7px 10px',
          borderRadius: 'var(--radius-lg)',
          backgroundColor: isHighlighted ? 'var(--selected)' : 'var(--surface)',
          border: isHighlighted
            ? '1px solid var(--accent)'
            : row.waiting
              ? '1px solid color-mix(in srgb, var(--blocked) 38%, var(--border))'
              : '1px solid var(--border-subtle)',
          boxShadow: isHighlighted ? '0 0 0 3px var(--selected)' : 'none',
          textAlign: 'left',
        }}
        onMouseEnter={(e) => {
          if (!isHighlighted) e.currentTarget.style.backgroundColor = 'var(--raised)';
        }}
        onMouseLeave={(e) => {
          if (!isHighlighted) e.currentTarget.style.backgroundColor = 'var(--surface)';
        }}
      >
        <CornerDownRight size={13} style={{ color: 'var(--dim)', flexShrink: 0 }} />

        {row.numTag ? (
          <span
            className="font-mono tabular-nums"
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--muted)',
              flexShrink: 0,
            }}
          >
            {row.numTag}
          </span>
        ) : null}

        <span
          style={{
            fontSize: 13,
            fontWeight: 500,
            color: row.closed ? 'var(--muted)' : 'var(--foreground)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
            minWidth: 0,
          }}
        >
          {row.title}
        </span>

        {row.latest ? (
          <span
            style={{
              fontSize: 11.5,
              color: 'var(--dim)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              maxWidth: 210,
            }}
          >
            {row.latest}
          </span>
        ) : null}

        {liveWorking ? (
          <span
            className="breathing-dots"
            style={{ color: 'var(--working)', flexShrink: 0, marginLeft: 4 }}
            title={t(lang, 'working')}
          >
            <span />
            <span />
            <span />
          </span>
        ) : (
          <span
            title={t(lang, row.status || 'idle')}
            style={{
              width: 7,
              height: 7,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: statusColor,
              flexShrink: 0,
              marginLeft: 4,
            }}
          />
        )}
      </button>
    );
  };

  const renderQuestionCard = (q: QuestionCardPart) => (
    <QuestionCard
      key={q.key}
      question={q}
      onContextMenu={e => messageMenu(e, q.key, q.text || q.title, () => app.openThreadInPanel(q.task, { title: q.title }))}
      pm={pm}
      tasks={tasks}
      lang={lang}
      variant="desktop"
      highlighted={activeHighlightKey === q.key}
      today={today}
      onSelectOption={onAnswerQuestion}
      onStartCustomAnswer={onStartCustomAnswer}
      onOpenThread={(taskId, title) => app.openThreadInPanel(taskId, { title })}
      onJumpToEvent={jumpToItemKey}
    />
  );

  const renderDecisionPart = (dec: DecisionPart) => {
    const isHighlighted = activeHighlightKey === dec.key;
    return (
      <div
        key={dec.key}
        data-item-key={dec.key}
        title={dec.quote ? t(lang, 'memQuote', dec.quote) : undefined}
        style={{
          display: 'inline-flex',
          alignItems: 'flex-start',
          gap: 7,
          padding: '6px 10px',
          borderRadius: 'var(--radius-lg)',
          backgroundColor: isHighlighted
            ? 'var(--selected)'
            : 'color-mix(in srgb, var(--done) 8%, var(--surface))',
          border: isHighlighted
            ? '1px solid var(--accent)'
            : '1px solid color-mix(in srgb, var(--done) 24%, var(--border-subtle))',
          fontSize: 12.5,
          color: 'var(--foreground)',
          maxWidth: '100%',
        }}
      >
        <CheckCircle2
          size={14}
          style={{ color: 'var(--done)', flexShrink: 0, marginTop: 2 }}
        />
        <span style={{ lineHeight: 1.45 }}>
          <strong style={{ fontWeight: 600, marginRight: 6 }}>{t(lang, 'decision')}</strong>
          {dec.text}
        </span>
      </div>
    );
  };

  const renderTurnBlock = (turn: ConversationTurn) => {
    const reply = turn.reply;
    const isReplyApiError = Boolean(reply && isApiErrorMessageText(reply.text));
    const isReplyHighlighted = Boolean(reply && activeHighlightKey === reply.key);
    const firstTime =
      reply?.atMs ??
      turn.activities[0]?.atMs ??
      reply?.at ??
      turn.activities[0]?.at ??
      '';
    const timeStr = clock(firstTime, today);

    return (
      <div
        key={turn.key}
        data-item-key={turn.key}
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 12,
          width: '100%',
        }}
      >
        <div style={{ paddingTop: 2 }}>
          <DuduAvatar size={28} />
        </div>

        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          {/* Upward Thread Hook Headers (`↱ #12 Task title`) */}
          {turn.aboutThreads.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {turn.aboutThreads.map((ref) => (
                <button
                  key={ref.key}
                  type="button"
                  onClick={() => app.openThreadInPanel(ref.task, { title: ref.title })}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4.5,
                    padding: '2px 8px',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 11.5,
                    color: 'var(--muted)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border-subtle)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.color = 'var(--foreground)';
                    e.currentTarget.style.backgroundColor = 'var(--raised)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.color = 'var(--muted)';
                    e.currentTarget.style.backgroundColor = 'var(--surface)';
                  }}
                >
                  <CornerRightUp size={11.5} />
                  {ref.numTag ? (
                    <span className="font-mono" style={{ color: 'var(--accent)', fontWeight: 600 }}>
                      {ref.numTag}
                    </span>
                  ) : null}
                  <span
                    style={{
                      maxWidth: 260,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {ref.title}
                  </span>
                </button>
              ))}
            </div>
          ) : null}

          {/* Coordinator Reply (`PmReplyPart`) with Smart Folding */}
          {reply ? (
            <div
              onContextMenu={e => {
                const ref = turn.aboutThreads.length === 1 ? turn.aboutThreads[0] : undefined;
                messageMenu(e, reply.key, reply.text, ref && (() => app.openThreadInPanel(ref.task, { title: ref.title })));
              }}
              data-event-key={reply.key}
              data-item-key={reply.key}
              data-quote-author="PM"
              data-quote-time={timeStr}
              style={{
                borderRadius: 'var(--radius-xl)',
                padding: isReplyHighlighted ? '6px 8px' : '1px 0',
                backgroundColor: isReplyHighlighted ? 'var(--selected)' : 'transparent',
                boxShadow: isReplyHighlighted ? '0 0 0 2px var(--accent)' : 'none',
                transition: 'background-color 220ms ease, box-shadow 220ms ease',
              }}
            >
              {reply.folded && !isReplyApiError ? (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <p
                    className="selectable-text"
                    style={{
                      margin: 0,
                      fontSize: 13.5,
                      lineHeight: 1.6,
                      color: 'var(--muted)',
                    }}
                  >
                    {reply.lead}
                  </p>
                  <div>
                    <button
                      type="button"
                      onClick={() => onToggleReplyFold(reply.key)}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '2px 8px',
                        borderRadius: 'var(--radius-md)',
                        fontSize: 11.5,
                        color: 'var(--accent)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <ChevronDown size={12.5} />
                      <span>{t(lang, 'unfold')}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {isReplyApiError ? (
                    <ApiErrorMessageCard text={reply.text} variant="desktop" />
                  ) : (
                    <ChatMarkdown
                      markdown={reply.decoratedText || reply.text}
                      pm={pm}
                      tasks={tasks}
                      lang={lang}
                      alreadyDecorated={Boolean(reply.decoratedText)}
                      quoteContext={{
                        eventKey: reply.key,
                        rawMarkdown: reply.text,
                        author: 'PM',
                        time: timeStr,
                        activeRemarkAnchorKey,
                        onAddQuote,
                      }}
                      onJumpToEvent={jumpToItemKey}
                    />
                  )}

                  {/* Subtle Reply Footer: Timestamp + Copy + Whole Quote + Fold back */}
                  <div
                    className="no-drag"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      marginTop: 1,
                    }}
                  >
                    {timeStr ? (
                      <span className="tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
                        {timeStr}
                      </span>
                    ) : null}

                    {reply.text.trim()
                      ? renderCopyButton(reply.key, reply.text, `copy-message-btn-${reply.key}`)
                      : null}

                    <button
                      type="button"
                      data-testid={`quote-message-btn-${reply.key}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => handleWholeReplyQuote(reply, e)}
                      title={t(lang, 'quoteWholeMessage')}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3.5,
                        padding: '1px 6px',
                        borderRadius: 'var(--radius-sm)',
                        fontSize: 11,
                        color:
                          activeRemarkAnchorKey === reply.key ? 'var(--accent)' : 'var(--dim)',
                        backgroundColor:
                          activeRemarkAnchorKey === reply.key ? 'var(--selected)' : 'transparent',
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.color = 'var(--foreground)';
                        e.currentTarget.style.backgroundColor = 'var(--hover)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.color =
                          activeRemarkAnchorKey === reply.key ? 'var(--accent)' : 'var(--dim)';
                        e.currentTarget.style.backgroundColor =
                          activeRemarkAnchorKey === reply.key ? 'var(--selected)' : 'transparent';
                      }}
                    >
                      <Quote size={10.5} />
                      <span>{t(lang, 'quoteMessage')}</span>
                    </button>

                    {reply.canFold ? (
                      <button
                        type="button"
                        onClick={() => onToggleReplyFold(reply.key)}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          padding: '1px 6px',
                          borderRadius: 'var(--radius-sm)',
                          fontSize: 11,
                          color: 'var(--dim)',
                        }}
                      >
                        <ChevronUp size={12} />
                        <span>{t(lang, 'fold')}</span>
                      </button>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          ) : null}

          {/* Turn Activities: Inline Thread Spawn Rows, Interactive Question Cards, Decisions */}
          {turn.activities.map((act) => {
            if (act.kind === 'threads') {
              return (
                <div
                  key={act.key}
                  style={{ display: 'flex', flexDirection: 'column', gap: 5 }}
                >
                  {act.rows.map((row) => renderThreadRow(row))}
                </div>
              );
            }
            if (act.kind === 'question') {
              return renderQuestionCard(act);
            }
            if (act.kind === 'decision') {
              return renderDecisionPart(act);
            }
            return null;
          })}
        </div>
      </div>
    );
  };

  const renderIncidentBlock = (inc: IncidentTimelineBlock) => {
    const isExpanded = unfoldedIncidents.has(inc.key);
    const toneColor =
      inc.tone === 'alert'
        ? 'var(--blocked)'
        : inc.tone === 'resolved' || inc.tone === 'resumed'
          ? 'var(--done)'
          : inc.tone === 'recovering'
            ? 'var(--accent)'
            : 'var(--dim)';

    return (
      <div
        key={inc.key}
        data-item-key={inc.key}
        data-incident-tone={inc.tone}
        onClick={() => {
          if (inc.folded) {
            setUnfoldedIncidents((prev) => {
              const next = new Set(prev);
              if (next.has(inc.key)) next.delete(inc.key);
              else next.add(inc.key);
              return next;
            });
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 12px',
          borderRadius: 'var(--radius-lg)',
          backgroundColor:
            inc.tone === 'alert'
              ? 'color-mix(in srgb, var(--blocked) 10%, var(--surface))'
              : 'var(--surface)',
          border: '1px solid var(--border-subtle)',
          fontSize: 12,
          color: inc.folded && !isExpanded ? 'var(--dim)' : 'var(--muted)',
          cursor: inc.folded ? 'pointer' : 'default',
        }}
      >
        {inc.tone === 'recovering' ? (
          <Loader2 size={13} className="spin-icon" style={{ color: toneColor, flexShrink: 0 }} />
        ) : inc.tone === 'resolved' || inc.tone === 'resumed' || inc.tone === 'muted' ? (
          <CheckCircle2 size={13} style={{ color: toneColor, flexShrink: 0 }} />
        ) : (
          <AlertCircle size={13} style={{ color: toneColor, flexShrink: 0 }} />
        )}
        <span style={{ flex: 1, minWidth: 0 }}>
          {inc.label}
          {isExpanded && inc.detail && !inc.label.includes(inc.detail) ? ` — ${inc.detail}` : ''}
        </span>
        {inc.count > 1 ? (
          <span className="font-mono tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
            ×{inc.count}
          </span>
        ) : null}
      </div>
    );
  };

  const liveWorkingHint = waitingForReply ? t(lang, 'pmAwaitingReply') : formatPmTurnLiveHint(pmTurnInfo, lang);
  const visibleBlocks = useMemo(() => {
    const raw = blocks.filter((b) => b.kind !== 'typing');
    let latestRecoveringIdx = -1;
    for (let i = raw.length - 1; i >= 0; i--) {
      const b = raw[i];
      if (b.kind === 'incident' && b.tone === 'recovering' && String(b.status || '').toLowerCase() === 'recovering') {
        latestRecoveringIdx = i;
        break;
      }
    }
    if (latestRecoveringIdx < 0 && !raw.some((b) => b.kind === 'incident' && b.tone === 'recovering')) {
      return raw;
    }
    return raw.map((blk, idx) => {
      if (blk.kind !== 'incident' || blk.tone !== 'recovering') return blk;
      let progress: IncidentLiveProgressKind = 'none';
      for (let j = idx + 1; j < raw.length; j++) {
        const later = raw[j];
        if (later.kind !== 'turn') continue;
        if (later.reply) {
          progress = 'replied';
          break;
        }
        if (later.activities.length > 0) {
          progress = 'working';
        }
      }
      if (progress !== 'replied' && idx === latestRecoveringIdx) {
        const live = detectLiveProgressAfterIncident(pmTurnInfo, pm?.turn2, blk.atMs);
        if (live === 'replied' || (live === 'working' && progress === 'none')) {
          progress = live;
        }
      }
      return progress === 'none' ? blk : applyIncidentProgressDowngrade(blk, progress, lang);
    });
  }, [blocks, pmTurnInfo, pm?.turn2, lang]);
  const { lastUserIdx, lastPmReplyIdx } = useMemo(() => {
    let u = -1;
    let r = -1;
    for (let i = 0; i < visibleBlocks.length; i++) {
      const blk = visibleBlocks[i];
      if (blk.kind === 'user' && !blk.pending && !blk.key.startsWith('pending:')) u = i;
      else if (blk.kind === 'turn' && blk.reply) r = i;
    }
    return { lastUserIdx: u, lastPmReplyIdx: r };
  }, [visibleBlocks]);

  return (
    <div
      style={{
        position: 'relative',
        flex: 1,
        minHeight: 0,
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Native Selection Floating Quote Toolbar */}
      <FloatingQuoteToolbar
        containerRef={scrollRef}
        rawTextByEventKey={rawTextByEventKey}
        lang={lang}
        disabled={inlineRemarkOpen}
        onAddQuote={onAddQuote}
      />

      {/* Scrollable Stream Viewport */}
      <div
        data-message-stream=""
        ref={scrollRef}
        data-testid="conversation-scroll"
        onScroll={handleScroll}
        style={{
          flex: 1,
          minHeight: 0,
          width: '100%',
          overflowY: 'auto',
          overflowX: 'hidden',
          padding: `14px ${padX}px 22px`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
        }}
      >
        <div
          ref={contentRef}
          style={{
            width: '100%',
            maxWidth: 680,
            display: 'flex',
            flexDirection: 'column',
            gap: 22,
          }}
        >
          {/* Load Earlier Pagination Button */}
          {hasEarlier ? (
            <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 4 }}>
              <button
                type="button"
                data-testid="load-earlier-btn"
                disabled={loadingEarlier}
                onClick={handleLoadEarlierClick}
                className="transition-craft"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  height: 28,
                  padding: '0 14px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  fontSize: 12,
                  color: 'var(--muted)',
                  opacity: loadingEarlier ? 0.68 : 1,
                }}
                onMouseEnter={(e) => {
                  if (!loadingEarlier) {
                    e.currentTarget.style.backgroundColor = 'var(--raised)';
                    e.currentTarget.style.color = 'var(--foreground)';
                  }
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'var(--surface)';
                  e.currentTarget.style.color = 'var(--muted)';
                }}
              >
                {loadingEarlier ? <Loader2 size={12.5} className="spin-icon" /> : null}
                <span>{lang === 'zh' ? '加载更早记录' : 'Load earlier'}</span>
              </button>
            </div>
          ) : null}

          {/* Read Error Notice */}
          {readError && visibleBlocks.length === 0 ? (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-xl)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border)',
                color: 'var(--muted)',
                fontSize: 12.5,
                textAlign: 'center',
              }}
            >
              {t(lang, 'readError')}: {readError}
            </div>
          ) : null}

          {/* Empty Project Greeting */}
          {loadingInitial && visibleBlocks.length === 0 && !readError && <ConversationLoading lang={lang} />}
          {!loadingInitial && !hasEarlier && visibleBlocks.length === 0 && !isPmWorking && !readError ? (
            <div
              style={{
                padding: '72px 20px 40px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
                textAlign: 'center',
                color: 'var(--muted)',
              }}
            >
              <DuduAvatar size={40} />
              <div style={{ fontSize: 14.5, fontWeight: 600, color: 'var(--foreground)' }}>
                {projectDisplayName(pm) || pm.name}
              </div>
              <div style={{ fontSize: 13, color: 'var(--dim)', maxWidth: 380 }}>
                {t(lang, 'empty')}
              </div>
            </div>
          ) : null}

          {/* Timeline Blocks */}
          {visibleBlocks.map((block, idx) => {
            if (block.kind === 'day') {
              return (
                <div
                  key={block.key}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    width: '100%',
                    margin: '2px 0',
                  }}
                >
                  <div style={{ flex: 1, height: 1, backgroundColor: 'var(--border-subtle)' }} />
                  <span
                    style={{
                      fontSize: 11.5,
                      fontWeight: 500,
                      color: 'var(--dim)',
                      padding: '0 4px',
                    }}
                  >
                    {block.label}
                  </span>
                  <div style={{ flex: 1, height: 1, backgroundColor: 'var(--border-subtle)' }} />
                </div>
              );
            }

            if (block.kind === 'user') {
              return renderUserBubble(block, idx === lastUserIdx, lastPmReplyIdx > idx);
            }

            if (block.kind === 'turn') {
              return renderTurnBlock(block);
            }

            if (block.kind === 'incident') {
              return renderIncidentBlock(block);
            }

            if (block.kind === 'system_notice') {
              return <SystemNoticePill key={block.key} notice={block} variant="desktop" />;
            }

            if (block.kind === 'reminder') {
              const rem: ReminderTimelineBlock = block;
              return (
                <div key={rem.key} style={{ display: 'flex', justifyContent: 'flex-start' }}>
                  <ReminderCard
                    reminder={rem}
                    projectSlug={quickProjectSlugForPm(pm)}
                    machine={pm.machine || null}
                    lang={lang}
                    variant="desktop"
                    onContinueQuick={(qId) => app.openQuickWorkspace({ quickId: qId })}
                    onOpenThread={(taskId) => {
                      const hit = tasks.find((tk) => tk.id === taskId || tk.sourceId === taskId);
                      app.openThreadInPanel(hit?.id || taskId, { title: hit?.title || taskId });
                    }}
                    onMutated={() => {
                      if (pm.machine) void app.refreshRemote();
                      else void app.refreshAll();
                    }}
                  />
                </div>
              );
            }

            return null;
          })}

          {statusNotice}
          {isPmWorking ? (
            <div
              data-testid="pm-working-footer"
              className="animate-fade-in"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                paddingTop: 2,
              }}
            >
              <DuduAvatar size={28} working />
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '7px 12px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--muted)',
                  fontSize: 12,
                }}
              >
                <span className="breathing-dots" style={{ color: 'var(--working)' }}>
                  <span />
                  <span />
                  <span />
                </span>
                {liveWorkingHint ? <span>{liveWorkingHint}</span> : null}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {/* Floating "↓ 新消息 / Jump to bottom" Pill when scrolled up */}
      {isScrolledAway || unseenNewCount > 0 ? (
        <div
          style={{
            position: 'absolute',
            left: '50%',
            bottom: 12,
            transform: 'translateX(-50%)',
            zIndex: 30,
            pointerEvents: 'auto',
          }}
        >
          <button
            type="button"
            data-testid="jump-to-bottom-btn"
            onClick={scrollToBottom}
            className="animate-fade-in transition-craft"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 30,
              padding: '0 13px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: unseenNewCount > 0 ? 'var(--accent)' : 'var(--raised)',
              color: unseenNewCount > 0 ? 'var(--accent-fg)' : 'var(--foreground)',
              border: unseenNewCount > 0 ? 'none' : '1px solid var(--border)',
              boxShadow: 'var(--shadow-float)',
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            <ArrowDown size={13} />
            <span>
              {unseenNewCount > 0
                ? lang === 'zh'
                  ? `新消息 (${unseenNewCount})`
                  : `New messages (${unseenNewCount})`
                : lang === 'zh'
                  ? '回到底部'
                  : 'Jump to bottom'}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
};

export {
  TranscriptConversationStream,
  type TranscriptConversationStreamProps,
} from './TranscriptConversationStream';

export default ConversationStream;
