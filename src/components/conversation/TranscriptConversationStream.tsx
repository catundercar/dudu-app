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
  Copy,
  History,
  Loader2,
  Quote,
} from 'lucide-react';
import type { PmRecord, TaskRecord } from '../../bridge/types';
import {
  formatQuoteScopeLabel,
  isApiErrorMessageText,
  type Lang,
  normalizeQuote,
  type QuoteItem,
  type SessionAssistantPart,
  type SessionTurn,
  splitQuotedMessage,
  t,
} from '../../domain';
import { copyTextToClipboard } from '../../domain/clipboard';
import { UserAttachmentThumb } from '../shared/AttachmentChips';
import { useConversationScroll } from '../shared/useConversationScroll';
import { ApiErrorMessageCard } from './ApiErrorMessageCard';
import { ChatMarkdown } from './ChatMarkdown';
import { FloatingQuoteToolbar } from './FloatingQuoteToolbar';
import type { InlineRemarkAnchorRect } from './InlineQuoteRemarkPopover';
import { parseAnnotatedQuoteMessage } from './quoteStack';
import { ThinkingCard } from './ThinkingCard';
import { ToolCallsCard } from './ToolCallsCard';
import { useMessageContextMenu } from './useMessageContextMenu';

const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function cleanTerminalAnsi(raw: string): string {
  return String(raw ?? '').replace(ANSI_CSI_RE, '');
}

export interface TranscriptConversationStreamProps {
  scrollScopeKey: string;
  turns: SessionTurn[];
  pm: PmRecord | null;
  tasks?: TaskRecord[];
  enableBareThreads?: boolean;
  baseRoot?: 'repo' | 'docs' | 'research' | 'local';
  baseDir?: string | null;
  machine?: string | null;
  lang: Lang;
  density?: 'desktop' | 'compact';
  isWorking?: boolean;
  hasEarlier?: boolean;
  loadingEarlier?: boolean;
  earlierLoadedCount?: number;
  onLoadEarlier?: () => void;
  loadingInitial?: boolean;
  error?: string | null;
  emptyState?: React.ReactNode;
  expandedTools: Record<string, boolean>;
  onToggleTool: (partKey: string) => void;
  renderInlineQuestion?: (
    turn: Extract<SessionTurn, { role: 'assistant' }>,
    part: Extract<SessionAssistantPart, { kind: 'question' }>,
    isLastAssistant: boolean,
  ) => React.ReactNode;
  onAddQuote?: (quote: QuoteItem, anchorRect?: InlineRemarkAnchorRect | null) => void;
  activeRemarkAnchorKey?: string | null;
  inlineRemarkOpen?: boolean;
  quoteEnabled?: boolean;
  onStreamScrollDelta?: (deltaY: number) => void;
  onOpenLocalFile?: (diskPath: string, title?: string) => void;
  highlightTerms?: string[];
  highlightedKey?: string | null;
  scrollRequest?: { key: string; nonce: number } | null;
  tailNotice?: React.ReactNode;
  tailQuestion?: React.ReactNode;
  terminalRawText?: string | null;
  streamTestId?: string;
  toolsTestIdPrefix?: string;
  thinkingTestIdPrefix?: string;
  userAttachmentsTestIdPrefix?: string;
  bubbleQuoteCardTestId?: string;
  turnActionsTestIdPrefix?: string;
  scrollBottomTestId?: string;
  turnsErrorTestId?: string;
  loadEarlierTestId?: string;
  padX?: number;
  maxWidth?: number | string;
  userBubbleMaxWidth?: string;
  agentLabel?: string;
}

export const TranscriptConversationStream: React.FC<TranscriptConversationStreamProps> = ({
  scrollScopeKey,
  turns,
  pm,
  tasks = [],
  enableBareThreads = false,
  baseRoot,
  baseDir = null,
  machine = null,
  lang,
  density = 'desktop',
  isWorking = false,
  hasEarlier = false,
  loadingEarlier = false,
  earlierLoadedCount = 0,
  onLoadEarlier,
  loadingInitial = false,
  error = null,
  emptyState = null,
  expandedTools,
  onToggleTool,
  renderInlineQuestion,
  onAddQuote,
  activeRemarkAnchorKey = null,
  inlineRemarkOpen = false,
  quoteEnabled = false,
  onStreamScrollDelta,
  onOpenLocalFile,
  highlightTerms,
  highlightedKey = null,
  scrollRequest = null,
  tailNotice = null,
  tailQuestion = null,
  terminalRawText = null,
  streamTestId = 'transcript-stream',
  toolsTestIdPrefix = 'quick-tools',
  thinkingTestIdPrefix = 'quick-thinking',
  userAttachmentsTestIdPrefix = 'quick-user-attachments',
  bubbleQuoteCardTestId = 'desktop-quick-bubble-quote-card',
  turnActionsTestIdPrefix = 'desktop-quick-turn-actions',
  scrollBottomTestId = 'desktop-quick-scroll-bottom',
  turnsErrorTestId = 'desktop-quick-turns-error',
  loadEarlierTestId = 'transcript-load-earlier-btn',
  padX: padXProp,
  maxWidth: maxWidthProp,
  userBubbleMaxWidth: userBubbleMaxWidthProp,
  agentLabel = 'Agent',
}) => {
  const zh = lang === 'zh';
  const compact = density === 'compact';
  const padX = padXProp ?? (compact ? 10 : 24);
  const maxWidth = maxWidthProp ?? (compact ? '100%' : 760);
  const userBubbleMaxWidth = userBubbleMaxWidthProp ?? (compact ? '88%' : '76%');

  const {
    scrollRef,
    scrollToBottom,
    handleContentChange,
    recordScroll,
    isScrolledAway,
    unseenNewCount,
  } = useConversationScroll();

  const contentRef = useRef<HTMLDivElement | null>(null);
  const lastScrollTopRef = useRef<number>(0);
  const prependAnchorRef = useRef<{
    count: number;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  const prevScopeRef = useRef<string>(scrollScopeKey);
  const prevTurnKeysRef = useRef<string[]>([]);

  const [copiedTurnKey, setCopiedTurnKey] = useState<string | null>(null);
  const [localFlashKey, setLocalFlashKey] = useState<string | null>(null);

  const openMsgContextMenu = useMessageContextMenu(
    lang,
    quoteEnabled && onAddQuote ? onAddQuote : undefined,
  );

  // Build rawTextByEventKey for FloatingQuoteToolbar selection quoting
  const rawTextByEventKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const turn of turns) {
      if (turn.role === 'user') {
        map.set(turn.key, turn.text);
      } else {
        const textCombined = turn.parts
          .filter((p): p is Extract<SessionAssistantPart, { kind: 'text' }> => p.kind === 'text')
          .map((p) => p.text)
          .join('\n\n');
        if (textCombined) {
          map.set(turn.key, textCombined);
        }
      }
    }
    return map;
  }, [turns]);

  const jumpToItemKey = useCallback((targetKey: string) => {
    const container = scrollRef.current;
    if (!container || !targetKey) return;
    const escaped = targetKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const el =
      container.querySelector<HTMLElement>(`[data-item-key="${escaped}"]`) ??
      container.querySelector<HTMLElement>(`[data-event-key="${escaped}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setLocalFlashKey(targetKey);
      window.setTimeout(() => {
        setLocalFlashKey((cur) => (cur === targetKey ? null : cur));
      }, 1500);
    }
  }, [scrollRef]);

  useEffect(() => {
    if (!scrollRequest?.key) return;
    jumpToItemKey(scrollRequest.key);
  }, [scrollRequest, jumpToItemKey]);

  // Preserve scroll position when prepending earlier history (--before)
  const handleLoadEarlierClick = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = {
        count: earlierLoadedCount,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
      };
    }
    onLoadEarlier?.();
  }, [earlierLoadedCount, onLoadEarlier, scrollRef]);

  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const el = scrollRef.current;
    if (!anchor || !el || earlierLoadedCount <= anchor.count) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    el.scrollTop = anchor.scrollTop + Math.max(0, delta);
    prependAnchorRef.current = null;
  }, [earlierLoadedCount, turns.length, scrollRef]);

  // Reset scroll on scope change; track trailing new turns on append
  useLayoutEffect(() => {
    const nextKeys = turns.map((tr) => tr.key);
    if (prevScopeRef.current !== scrollScopeKey) {
      prevScopeRef.current = scrollScopeKey;
      prevTurnKeysRef.current = nextKeys;
      prependAnchorRef.current = null;
      scrollToBottom();
      return;
    }

    // Skip new-message counting while prepending earlier history
    if (prependAnchorRef.current) {
      prevTurnKeysRef.current = nextKeys;
      return;
    }

    const prevKeys = prevTurnKeysRef.current;
    const prevSet = new Set(prevKeys);
    let addedTrailing = 0;
    let userJustSent = false;
    for (let i = nextKeys.length - 1; i >= 0; i -= 1) {
      if (prevSet.has(nextKeys[i])) break;
      addedTrailing += 1;
      const tr = turns[i];
      if (tr && tr.role === 'user' && (tr.key.startsWith('u:opt:') || tr.key.startsWith('u:pending:'))) {
        userJustSent = true;
      }
    }
    prevTurnKeysRef.current = nextKeys;
    if (addedTrailing > 0 || (prevKeys.length === 0 && nextKeys.length > 0)) {
      handleContentChange(addedTrailing, userJustSent || prevKeys.length === 0);
    }
  }, [scrollScopeKey, turns, scrollToBottom, handleContentChange]);

  // Keep pinned to bottom when images/markdown expand asynchronously
  useEffect(() => {
    const el = contentRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (!prependAnchorRef.current) {
        handleContentChange();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollScopeKey, handleContentChange]);

  const handleCopyText = useCallback((turnKey: string, text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedTurnKey(turnKey);
      window.setTimeout(() => {
        setCopiedTurnKey((cur) => (cur === turnKey ? null : cur));
      }, 1500);
    });
  }, []);

  const handleScroll = useCallback(() => {
    recordScroll();
    const el = scrollRef.current;
    if (!el) return;
    const deltaY = el.scrollTop - lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    if (deltaY !== 0) {
      onStreamScrollDelta?.(deltaY);
    }
  }, [onStreamScrollDelta, recordScroll, scrollRef]);

  const lastAssistantIdx = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].role === 'assistant') return i;
    }
    return -1;
  }, [turns]);

  const activeHighlightKey = highlightedKey || localFlashKey;

  return (
    <div
      style={{
        position: 'relative',
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <div
        ref={scrollRef}
        data-testid={streamTestId}
        data-message-stream="true"
        onScroll={handleScroll}
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overflowX: 'hidden',
          padding: compact ? `10px ${padX}px 14px` : `16px ${padX}px 22px`,
        }}
      >
        <div
          ref={contentRef}
          style={{
            width: '100%',
            maxWidth,
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: compact ? 12 : 16,
          }}
        >
          {/* Load Earlier History (--before) */}
          {hasEarlier && onLoadEarlier ? (
            <div style={{ display: 'flex', justifyContent: 'center', paddingBottom: 4 }}>
              <button
                type="button"
                data-testid={loadEarlierTestId}
                disabled={loadingEarlier}
                onClick={handleLoadEarlierClick}
                className="transition-craft"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '4px 12px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  fontSize: 11.5,
                  color: 'var(--muted)',
                  opacity: loadingEarlier ? 0.65 : 1,
                }}
              >
                {loadingEarlier ? (
                  <Loader2 size={12} className="spin-icon" />
                ) : (
                  <History size={12} />
                )}
                <span>
                  {loadingEarlier
                    ? zh
                      ? '加载更早消息…'
                      : 'Loading earlier…'
                    : zh
                      ? '加载更早消息'
                      : 'Load earlier messages'}
                </span>
              </button>
            </div>
          ) : null}

          {error ? (
            <div
              data-testid={turnsErrorTestId}
              style={{
                padding: '9px 12px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'color-mix(in srgb, var(--ansi1) 10%, var(--surface))',
                border: '1px solid color-mix(in srgb, var(--ansi1) 34%, transparent)',
                color: 'var(--ansi1)',
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 7,
              }}
            >
              <AlertCircle size={13.5} style={{ flexShrink: 0 }} />
              <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{error}</span>
            </div>
          ) : null}

          {loadingInitial && turns.length === 0 ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                padding: compact ? '28px 12px' : '48px 16px',
                color: 'var(--muted)',
                fontSize: 12.5,
              }}
            >
              <Loader2 size={14} className="spin-icon" />
              <span>{zh ? '加载对话记录…' : 'Loading conversation…'}</span>
            </div>
          ) : null}

          {!loadingInitial && turns.length === 0 && !terminalRawText && emptyState}

          {turns.map((turn, idx) => {
            const isHighlighted = activeHighlightKey === turn.key;
            if (turn.role === 'user') {
              const annotated = parseAnnotatedQuoteMessage(turn.text);
              const split = splitQuotedMessage(turn.text);
              const hasQuotes = split.quotes.length > 0;
              // Fix quote-only double rendering: when quotes exist, never fall back to raw turn.text
              const bodyText = annotated.isAnnotated ? '' : hasQuotes ? split.text : turn.text;
              const isOptimistic =
                turn.key.startsWith('u:opt:') || turn.key.startsWith('u:pending:');

              return (
                <div
                  key={turn.key}
                  data-event-key={turn.key}
                  data-item-key={turn.key}
                  data-quote-author={turn.from || t(lang, 'you')}
                  data-quote-time={turn.at || ''}
                  onContextMenu={(ev) => openMsgContextMenu(ev, turn.key, turn.text)}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-end',
                    gap: 5,
                    minWidth: 0,
                  }}
                >
                  <div
                    className="selectable-text"
                    style={{
                      maxWidth: userBubbleMaxWidth,
                      minWidth: 0,
                      padding: compact ? '7px 10px' : '9px 13px',
                      borderRadius: compact ? 'var(--radius-xl)' : 'var(--radius-2xl)',
                      backgroundColor: 'var(--raised)',
                      border: isHighlighted
                        ? '1px solid var(--accent)'
                        : '1px solid var(--border)',
                      boxShadow: isHighlighted
                        ? '0 0 0 2px color-mix(in srgb, var(--accent) 22%, transparent)'
                        : undefined,
                      color: 'var(--foreground)',
                      fontSize: compact ? 12.5 : 13.5,
                      lineHeight: 1.55,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 7,
                      wordBreak: 'break-word',
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {annotated.isAnnotated ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {annotated.segments.map((seg, sIdx) => {
                          const targetKey = seg.quote.sourceEventKey || seg.quote.targetKey || '';
                          return (
                            <div
                              key={`${turn.key}:seg:${sIdx}`}
                              style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                            >
                              <button
                                type="button"
                                data-testid={bubbleQuoteCardTestId}
                                onClick={() => targetKey && jumpToItemKey(targetKey)}
                                style={{
                                  textAlign: 'left',
                                  padding: '5px 8px',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: 'var(--surface)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--muted)',
                                  fontSize: 12,
                                  lineHeight: 1.45,
                                  cursor: targetKey ? 'pointer' : 'default',
                                }}
                              >
                                {seg.quote.preview || seg.quote.fullText}
                              </button>
                              {seg.reply ? (
                                <ChatMarkdown
                                  markdown={seg.reply}
                                  pm={pm}
                                  tasks={tasks}
                                  lang={lang}
                                  baseRoot={baseRoot}
                                  baseDir={baseDir ?? undefined}
                                  machine={machine}
                                  enableBareThreads={enableBareThreads}
                                  onOpenLocalFile={onOpenLocalFile}
                                  highlightTerms={highlightTerms}
                                />
                              ) : null}
                            </div>
                          );
                        })}
                        {annotated.overallText ? (
                          <ChatMarkdown
                            markdown={annotated.overallText}
                            pm={pm}
                            tasks={tasks}
                            lang={lang}
                            baseRoot={baseRoot}
                            baseDir={baseDir ?? undefined}
                            machine={machine}
                            enableBareThreads={enableBareThreads}
                            onOpenLocalFile={onOpenLocalFile}
                            highlightTerms={highlightTerms}
                          />
                        ) : null}
                      </div>
                    ) : (
                      <>
                        {hasQuotes ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                            {split.quotes.map((q, qIdx) => {
                              const targetKey = q.sourceEventKey || q.targetKey || '';
                              return (
                                <button
                                  key={`${turn.key}:q:${qIdx}`}
                                  type="button"
                                  data-testid={bubbleQuoteCardTestId}
                                  onClick={() => targetKey && jumpToItemKey(targetKey)}
                                  style={{
                                    textAlign: 'left',
                                    padding: '5px 8px',
                                    borderRadius: 'var(--radius-md)',
                                    backgroundColor: 'var(--surface)',
                                    border: '1px solid var(--border-subtle)',
                                    color: 'var(--muted)',
                                    fontSize: 12,
                                    lineHeight: 1.45,
                                    cursor: targetKey ? 'pointer' : 'default',
                                  }}
                                >
                                  {q.preview || q.fullText}
                                </button>
                              );
                            })}
                          </div>
                        ) : null}

                        {bodyText.trim() ? (
                          <ChatMarkdown
                            markdown={bodyText}
                            pm={pm}
                            tasks={tasks}
                            lang={lang}
                            baseRoot={baseRoot}
                            baseDir={baseDir ?? undefined}
                            machine={machine}
                            enableBareThreads={enableBareThreads}
                            onOpenLocalFile={onOpenLocalFile}
                            highlightTerms={highlightTerms}
                          />
                        ) : null}
                      </>
                    )}

                    {Array.isArray(turn.files) && turn.files.length > 0 ? (
                      <div
                        data-testid={`${userAttachmentsTestIdPrefix}-${turn.key}`}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 6,
                          paddingTop: 2,
                        }}
                      >
                        {turn.files.map((fp) => (
                          <UserAttachmentThumb
                            key={fp}
                            filePath={fp}
                            variant={compact ? 'compact' : 'desktop'}
                            machine={machine}
                            baseDir={baseDir}
                            isOptimistic={isOptimistic}
                            onOpenLocalFile={onOpenLocalFile}
                          />
                        ))}
                      </div>
                    ) : null}
                  </div>

                  {!compact ? (
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 11,
                        color: 'var(--dim)',
                        paddingRight: 2,
                      }}
                    >
                      {turn.at ? <span className="tabular-nums">{turn.at}</span> : null}
                      <button
                        type="button"
                        data-testid={`copy-user-message-btn-${turn.key}`}
                        onClick={() => handleCopyText(turn.key, turn.text)}
                        title={zh ? '复制消息' : 'Copy message'}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          color: copiedTurnKey === turn.key ? 'var(--done)' : 'var(--dim)',
                          fontSize: 11,
                          padding: '1px 4px',
                          borderRadius: 'var(--radius-sm)',
                        }}
                      >
                        {copiedTurnKey === turn.key ? <Check size={11.5} /> : <Copy size={11.5} />}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            }

            // Assistant turn
            const isLastAssistant = idx === lastAssistantIdx;
            const fullAssistantText = turn.parts
              .filter((p): p is Extract<SessionAssistantPart, { kind: 'text' }> => p.kind === 'text')
              .map((p) => p.text)
              .join('\n\n')
              .trim();

            return (
              <div
                key={turn.key}
                data-event-key={turn.key}
                data-item-key={turn.key}
                data-quote-author={agentLabel}
                data-quote-time={turn.at || ''}
                onContextMenu={(ev) =>
                  fullAssistantText && openMsgContextMenu(ev, turn.key, fullAssistantText)
                }
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: compact ? 6 : 8,
                  minWidth: 0,
                  padding: isHighlighted ? '6px 8px' : undefined,
                  borderRadius: isHighlighted ? 'var(--radius-lg)' : undefined,
                  border: isHighlighted ? '1px solid var(--accent)' : undefined,
                  boxShadow: isHighlighted
                    ? '0 0 0 2px color-mix(in srgb, var(--accent) 20%, transparent)'
                    : undefined,
                }}
              >
                {turn.parts.map((part, pIdx) => {
                  const isLastPart = pIdx === turn.parts.length - 1;
                  if (part.kind === 'thinking') {
                    return (
                      <ThinkingCard
                        key={part.key}
                        text={part.text}
                        lang={lang}
                        variant={compact ? 'compact' : 'desktop'}
                        running={isLastAssistant && isWorking && isLastPart}
                        testIdPrefix={`${thinkingTestIdPrefix}-${part.key}`}
                      />
                    );
                  }
                  if (part.kind === 'tools') {
                    return (
                      <ToolCallsCard
                        key={part.key}
                        calls={part.calls}
                        label={part.label}
                        errors={part.errors}
                        expanded={Boolean(expandedTools[part.key])}
                        onToggle={() => onToggleTool(part.key)}
                        running={isLastAssistant && isWorking && isLastPart}
                        variant={compact ? 'compact' : 'desktop'}
                        lang={lang}
                        testIdPrefix={toolsTestIdPrefix}
                      />
                    );
                  }
                  if (part.kind === 'question') {
                    return (
                      <React.Fragment key={part.key}>
                        {renderInlineQuestion?.(turn, part, isLastAssistant) ?? null}
                      </React.Fragment>
                    );
                  }
                  // part.kind === 'text'
                  if (isApiErrorMessageText(part.text)) {
                    return (
                      <ApiErrorMessageCard
                        key={part.key}
                        text={part.text}
                        variant={compact ? 'compact' : 'desktop'}
                        highlightTerms={highlightTerms}
                      />
                    );
                  }
                  return (
                    <div
                      key={part.key}
                      className="selectable-text"
                      style={{
                        fontSize: compact ? 12.5 : 13.5,
                        lineHeight: 1.62,
                        color: 'var(--foreground)',
                        minWidth: 0,
                      }}
                    >
                      <ChatMarkdown
                        markdown={part.text}
                        pm={pm}
                        tasks={tasks}
                        lang={lang}
                        baseRoot={baseRoot}
                        baseDir={baseDir ?? undefined}
                        machine={machine}
                        enableBareThreads={enableBareThreads}
                        onOpenLocalFile={onOpenLocalFile}
                        highlightTerms={highlightTerms}
                        quoteContext={
                          quoteEnabled && onAddQuote
                            ? {
                                eventKey: turn.key,
                                author: agentLabel,
                                time: turn.at || '',
                                rawMarkdown: part.text,
                                activeRemarkAnchorKey,
                                onAddQuote,
                              }
                            : null
                        }
                      />
                    </div>
                  );
                })}

                {!compact && fullAssistantText ? (
                  <div
                    data-testid={`${turnActionsTestIdPrefix}-${turn.key}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                      fontSize: 11,
                      color: 'var(--dim)',
                    }}
                  >
                    {turn.at ? <span className="tabular-nums">{turn.at}</span> : null}
                    <button
                      type="button"
                      data-testid={`copy-message-btn-${turn.key}`}
                      onClick={() => handleCopyText(turn.key, fullAssistantText)}
                      title={zh ? '复制回复' : 'Copy reply'}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                        color: copiedTurnKey === turn.key ? 'var(--done)' : 'var(--dim)',
                        fontSize: 11,
                        padding: '1px 4px',
                        borderRadius: 'var(--radius-sm)',
                      }}
                    >
                      {copiedTurnKey === turn.key ? <Check size={11.5} /> : <Copy size={11.5} />}
                    </button>
                    {quoteEnabled && onAddQuote ? (
                      <button
                        type="button"
                        data-testid={`quote-message-btn-${turn.key}`}
                        onClick={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          const item = normalizeQuote(
                            {
                              id: `${turn.key}#full`,
                              sourceEventKey: turn.key,
                              author: agentLabel,
                              time: turn.at || '',
                              fullText: fullAssistantText,
                              scope: 'message',
                              scopeLabel: formatQuoteScopeLabel('message', undefined, lang),
                            },
                            lang,
                          );
                          if (item) {
                            onAddQuote(item, {
                              top: rect.top,
                              bottom: rect.bottom,
                              left: rect.left,
                              right: rect.right,
                              width: rect.width,
                              height: rect.height,
                            });
                          }
                        }}
                        title={zh ? '引用整条回复' : 'Quote reply'}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          color: 'var(--dim)',
                          fontSize: 11,
                          padding: '1px 4px',
                          borderRadius: 'var(--radius-sm)',
                        }}
                      >
                        <Quote size={11.5} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}

          {terminalRawText ? (
            <pre
              className="font-mono selectable-text"
              style={{
                margin: 0,
                padding: '10px 12px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border)',
                fontSize: 11.5,
                lineHeight: 1.5,
                color: 'var(--muted)',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                overflowWrap: 'anywhere',
              }}
            >
              {cleanTerminalAnsi(terminalRawText)}
            </pre>
          ) : null}

          {tailNotice}
          {tailQuestion}
        </div>
      </div>

      {quoteEnabled && onAddQuote ? (
        <FloatingQuoteToolbar
          containerRef={scrollRef}
          rawTextByEventKey={rawTextByEventKey}
          lang={lang}
          disabled={inlineRemarkOpen}
          onAddQuote={onAddQuote}
        />
      ) : null}

      {/* Floating Jump-to-Bottom Pill (positioned inside stream wrapper, never overlapping composer) */}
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
            data-testid={scrollBottomTestId}
            onClick={scrollToBottom}
            className="animate-fade-in transition-craft"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: compact ? 26 : 30,
              padding: compact ? '0 10px' : '0 13px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: unseenNewCount > 0 ? 'var(--accent)' : 'var(--raised)',
              color: unseenNewCount > 0 ? 'var(--accent-fg)' : 'var(--foreground)',
              border: unseenNewCount > 0 ? 'none' : '1px solid var(--border)',
              boxShadow: 'var(--shadow-float)',
              fontSize: compact ? 11.5 : 12,
              fontWeight: 600,
            }}
          >
            <ArrowDown size={compact ? 12 : 13} />
            <span>
              {unseenNewCount > 0
                ? zh
                  ? `新消息 (${unseenNewCount})`
                  : `New messages (${unseenNewCount})`
                : zh
                  ? '回到底部'
                  : 'Jump to bottom'}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  );
};
