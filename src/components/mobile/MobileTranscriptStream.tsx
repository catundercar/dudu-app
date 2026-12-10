import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, History, Loader2, RotateCcw, X } from 'lucide-react';
import type { PmRecord, TaskRecord } from '../../bridge/types';
import {
  isApiErrorMessageText,
  type Lang,
  type SessionAssistantPart,
  type SessionTurn,
  splitQuotedMessage,
  t,
} from '../../domain';
import { ApiErrorMessageCard } from '../conversation/ApiErrorMessageCard';
import { ChatMarkdown } from '../conversation/ChatMarkdown';
import { parseAnnotatedQuoteMessage } from '../conversation/quoteStack';
import { ThinkingCard } from '../conversation/ThinkingCard';
import { ToolCallsCard } from '../conversation/ToolCallsCard';
import { UserAttachmentThumb } from '../shared/AttachmentChips';
import type { ThreadPendingStatus } from '../split/threadSessionUtils';
import {
  type MobileConversationScrollHandle,
  useMobileConversationScroll,
} from './useMobileConversationScroll';
import type { MobileKeyboardMetrics } from './useMobileKeyboard';

const ANSI_CSI_RE =
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripMobileTerminalAnsi(raw: string): string {
  return String(raw ?? '').replace(ANSI_CSI_RE, '');
}

export type MobileTranscriptUserTurn = Extract<SessionTurn, { role: 'user' }> & {
  pending?: boolean;
  pendingStatus?: ThreadPendingStatus;
  pendingId?: string;
  failed?: boolean;
  error?: string;
};

export type MobileTranscriptTurn =
  | MobileTranscriptUserTurn
  | Extract<SessionTurn, { role: 'assistant' }>;

export interface MobileTranscriptStreamProps {
  scrollScopeKey: string;
  turns: MobileTranscriptTurn[];
  pm: PmRecord | null;
  tasks?: TaskRecord[];
  enableBareThreads?: boolean;
  baseRoot?: 'repo' | 'docs' | 'research' | 'local';
  baseDir?: string | null;
  machine?: string | null;
  lang: Lang;
  isWorking?: boolean;
  hasEarlier?: boolean;
  loadingEarlier?: boolean;
  earlierLoadedCount?: number;
  onLoadEarlier?: () => void;
  loadingInitial?: boolean;
  error?: React.ReactNode;
  emptyState?: React.ReactNode;
  expandedTools: Record<string, boolean>;
  onToggleTool: (partKey: string) => void;
  renderInlineQuestion?: (
    turn: Extract<SessionTurn, { role: 'assistant' }>,
    part: Extract<SessionAssistantPart, { kind: 'question' }>,
    isLastAssistant: boolean,
    turnIdx: number,
    partIdx: number,
  ) => React.ReactNode;
  onOpenLocalFile?: (diskPath: string, title?: string) => void;
  onRetryFailedTurn?: (turn: MobileTranscriptUserTurn) => void;
  onDismissFailedTurn?: (turn: MobileTranscriptUserTurn) => void;
  keyboard?: MobileKeyboardMetrics | null;
  suppressAutoPin?: boolean;
  onScrollDelta?: (deltaY: number) => void;
  /** Optional ref to expose scroll handle (`scrollRef`, `scrollToBottom`, `scrollToItemKey`, `showJumpToBottom`) to parent. */
  scrollHandleRef?: React.MutableRefObject<MobileConversationScrollHandle | null>;
  onShowJumpToBottomChange?: (show: boolean) => void;
  tailNotice?: React.ReactNode;
  tailQuestion?: React.ReactNode;
  /** Optional sanitized raw terminal text fallback (when no structured transcript exists). */
  terminalRawText?: string | null;
  terminalPreTestId?: string;
  /** Optional padding CSS string for the scroll container (defaults to `'14px 16px'`). */
  padding?: string;
  /** Optional stream container `data-testid` (defaults to `'mobile-transcript-stream'`). */
  streamTestId?: string;
  toolsTestIdPrefix?: string;
  thinkingTestIdPrefix?: string;
  userAttachmentsTestIdPrefix?: string;
  userAttachmentItemTestIdPrefix?: string;
  loadEarlierTestId?: string;
  assistantAuthorLabel?: string;
  extraBottomSpace?: number;
  topSlot?: React.ReactNode;
  /** Optional custom body replacing the transcript turns (e.g. Thread Log sub-tab while keeping `topSlot` mounted). */
  bodyOverride?: React.ReactNode;
  bodyWrapperKey?: string;
  bodyWrapperTestId?: string;
  bodyWrapperDataSubtab?: string;
  bodyWrapperClassName?: string;
}

export const MobileTranscriptStream: React.FC<MobileTranscriptStreamProps> = ({
  scrollScopeKey,
  turns,
  pm,
  tasks = [],
  enableBareThreads = false,
  baseRoot,
  baseDir = null,
  machine = null,
  lang,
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
  onOpenLocalFile,
  onRetryFailedTurn,
  onDismissFailedTurn,
  keyboard = null,
  suppressAutoPin = false,
  onScrollDelta,
  scrollHandleRef,
  onShowJumpToBottomChange,
  tailNotice = null,
  tailQuestion = null,
  terminalRawText = null,
  terminalPreTestId = 'mobile-transcript-terminal-pre',
  padding = '14px 16px',
  streamTestId = 'mobile-transcript-stream',
  toolsTestIdPrefix = 'mobile-tools',
  thinkingTestIdPrefix = 'mobile-thinking',
  userAttachmentsTestIdPrefix = 'mobile-user-attachments',
  userAttachmentItemTestIdPrefix = 'quick-user',
  loadEarlierTestId = 'mobile-transcript-load-earlier',
  assistantAuthorLabel = 'Assistant',
  extraBottomSpace = 0,
  topSlot = null,
  bodyOverride = null,
  bodyWrapperKey,
  bodyWrapperTestId,
  bodyWrapperDataSubtab,
  bodyWrapperClassName,
}) => {
  const zh = lang === 'zh';
  const [expandedUserTurns, setExpandedUserTurns] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setExpandedUserTurns({});
  }, [scrollScopeKey]);

  const lastTurn = turns[turns.length - 1];
  const justSent = Boolean(
    lastTurn &&
      lastTurn.role === 'user' &&
      (lastTurn.key.startsWith('u:opt:') ||
        lastTurn.key.startsWith('u:pending:') ||
        lastTurn.pending),
  );

  const tailSig = useMemo(() => {
    if (!lastTurn) {
      if (terminalRawText) return `raw:${terminalRawText.length}:${isWorking}`;
      return isWorking ? 'working' : 'empty';
    }
    if (lastTurn.role === 'user') {
      const isFailed = Boolean(lastTurn.failed || lastTurn.pendingStatus === 'failed');
      return `${lastTurn.key}:${lastTurn.pending ? 'p' : 's'}:${isFailed ? 'f' : ''}:${lastTurn.text.length}:${isWorking}`;
    }
    const partsSig = lastTurn.parts
      .map((p) =>
        p.kind === 'text'
          ? `t:${p.text.length}`
          : p.kind === 'thinking'
            ? `k:${p.text.length}`
            : p.kind === 'tools'
              ? `tl:${p.calls.length}:${p.errors}`
              : `q:${p.questions.length}:${p.output.length}`,
      )
      .join('|');
    return `${lastTurn.key}:${partsSig}:${isWorking}`;
  }, [lastTurn, terminalRawText, isWorking]);

  const scroll = useMobileConversationScroll({
    scopeKey: scrollScopeKey,
    tailSig,
    justSent,
    earlierCount: earlierLoadedCount,
    itemCount: turns.length,
    keyboard,
    suppressAutoPin,
    onScrollDelta,
  });

  if (scrollHandleRef) {
    scrollHandleRef.current = scroll;
  }

  useEffect(() => {
    onShowJumpToBottomChange?.(scroll.showJumpToBottom);
  }, [scroll.showJumpToBottom, onShowJumpToBottomChange]);

  const handleLoadEarlierClick = useCallback(() => {
    scroll.capturePrependAnchor(earlierLoadedCount);
    onLoadEarlier?.();
  }, [scroll, earlierLoadedCount, onLoadEarlier]);

  const lastAssistantIdx = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i].role === 'assistant') return i;
    }
    return -1;
  }, [turns]);

  const cleanedTerminalText = useMemo(
    () =>
      terminalRawText !== null && terminalRawText !== undefined
        ? stripMobileTerminalAnsi(terminalRawText)
        : null,
    [terminalRawText],
  );

  const userAuthorLabel = zh ? '你' : 'You';

  return (
    <div
      ref={scroll.scrollRef}
      data-testid={streamTestId}
      data-message-stream="true"
      onScroll={scroll.handleScroll}
      onTouchStart={scroll.handleStreamTouchStart}
      onTouchMove={scroll.handleStreamTouchMove}
      onTouchEnd={scroll.handleStreamTouchEnd}
      onTouchCancel={scroll.handleStreamTouchEnd}
      style={{
        flex: 1,
        minHeight: 0,
        overflowY: 'auto',
        overflowX: 'hidden',
        WebkitOverflowScrolling: 'touch',
        padding,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        ref={scroll.streamContentRef}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          minWidth: 0,
          paddingBottom: extraBottomSpace > 0 ? extraBottomSpace : undefined,
        }}
      >
        {topSlot}

        <div
          key={bodyWrapperKey}
          data-testid={bodyWrapperTestId}
          data-subtab={bodyWrapperDataSubtab}
          className={bodyWrapperClassName}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            minWidth: 0,
          }}
        >
        {bodyOverride !== null ? (
          bodyOverride
        ) : (
        <>
        {/* Load Earlier History (--before) */}
        {hasEarlier && onLoadEarlier ? (
          <div style={{ display: 'flex', justifyContent: 'center', paddingBottom: 2 }}>
            <button
              type="button"
              data-testid={loadEarlierTestId}
              disabled={loadingEarlier}
              onClick={handleLoadEarlierClick}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 12px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line)',
                fontSize: 12,
                color: 'var(--m-ink-2)',
                opacity: loadingEarlier ? 0.65 : 1,
              }}
            >
              {loadingEarlier ? (
                <Loader2 size={12} className="spinner" />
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

        {error}

        {loadingInitial && turns.length === 0 && !cleanedTerminalText ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              padding: '28px 0',
              color: 'var(--m-ink-3)',
              fontSize: 13,
            }}
          >
            <Loader2 size={15} className="spinner" />
            <span>{zh ? '加载对话记录…' : 'Loading conversation…'}</span>
          </div>
        ) : null}

        {!loadingInitial && turns.length === 0 && cleanedTerminalText ? (
          <pre
            data-testid={terminalPreTestId}
            className="font-mono selectable-text"
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: 'var(--radius-card)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line)',
              fontSize: 12,
              lineHeight: 1.5,
              color: 'var(--m-ink)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              overflowWrap: 'anywhere',
            }}
          >
            {cleanedTerminalText}
          </pre>
        ) : null}

        {!loadingInitial && turns.length === 0 && !cleanedTerminalText && emptyState}

        {turns.map((turn, idx) => {
          if (turn.role === 'user') {
            const annotated = parseAnnotatedQuoteMessage(turn.text);
            const split = annotated.isAnnotated ? null : splitQuotedMessage(turn.text);
            const hasQuotes = Boolean(
              annotated.isAnnotated || (split && split.quotes.length > 0),
            );
            const isLong = Boolean(turn.long && !hasQuotes);
            const isExpanded = Boolean(expandedUserTurns[turn.key]);
            const bodyText = annotated.isAnnotated
              ? annotated.overallText
              : split && split.quotes.length > 0
                ? split.text
                : isLong && !isExpanded
                  ? turn.preview
                  : turn.text;
            const attachList = Array.isArray(turn.files) ? turn.files : [];
            const isOptimistic = Boolean(
              turn.pending || turn.key.startsWith('u:opt:') || turn.key.startsWith('u:pending:'),
            );
            const isFailed = Boolean(turn.failed || turn.pendingStatus === 'failed');

            return (
              <div
                key={turn.key}
                data-item-key={turn.key}
                data-event-key={turn.key}
                data-quote-author={userAuthorLabel}
                data-quote-time={turn.at || ''}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-end',
                  gap: 6,
                  minWidth: 0,
                }}
              >
                <div
                  className="selectable-text"
                  style={{
                    maxWidth: '88%',
                    padding: '10px 14px',
                    borderRadius:
                      'var(--radius-bubble) var(--radius-bubble) var(--radius-sm) var(--radius-bubble)',
                    backgroundColor: 'var(--m-user-bg)',
                    color: 'var(--m-user-ink)',
                    fontSize: 15,
                    lineHeight: 1.5,
                    wordBreak: 'break-word',
                    overflowWrap: 'anywhere',
                    opacity: turn.pending && !isFailed ? 0.78 : 1,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  {annotated.isAnnotated ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      {annotated.segments.map((seg, qIdx) => {
                        const targetKey = seg.quote.sourceEventKey || seg.quote.targetKey || '';
                        return (
                          <div
                            key={`${turn.key}-ann-${qIdx}`}
                            style={{ display: 'flex', flexDirection: 'column', gap: 3 }}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                if (targetKey) scroll.scrollToItemKey(targetKey);
                              }}
                              style={{
                                textAlign: 'left',
                                padding: '5px 8px',
                                borderRadius: 'var(--radius-md)',
                                backgroundColor: 'var(--m-surface-2)',
                                borderLeft: '2.5px solid var(--m-quote-bar)',
                                color: 'var(--m-ink-2)',
                                fontSize: 12.5,
                                lineHeight: 1.4,
                              }}
                            >
                              {seg.quote.author ? (
                                <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 2 }}>
                                  {seg.quote.author}
                                </div>
                              ) : null}
                              <div style={{ whiteSpace: 'pre-wrap' }}>
                                {seg.quote.preview || seg.quote.fullText}
                              </div>
                            </button>
                            {seg.reply ? (
                              <div style={{ whiteSpace: 'pre-wrap' }}>{seg.reply}</div>
                            ) : null}
                          </div>
                        );
                      })}
                      {annotated.overallText ? (
                        <div style={{ whiteSpace: 'pre-wrap' }}>{annotated.overallText}</div>
                      ) : null}
                    </div>
                  ) : (
                    <>
                      {split && split.quotes.length > 0 ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {split.quotes.map((q, qIdx) => {
                            const targetKey = q.sourceEventKey || q.targetKey || '';
                            return (
                              <button
                                key={`${turn.key}-q-${qIdx}`}
                                type="button"
                                onClick={() => {
                                  if (targetKey) scroll.scrollToItemKey(targetKey);
                                }}
                                style={{
                                  textAlign: 'left',
                                  padding: '5px 8px',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: 'var(--m-surface-2)',
                                  borderLeft: '2.5px solid var(--m-quote-bar)',
                                  color: 'var(--m-ink-2)',
                                  fontSize: 12.5,
                                  lineHeight: 1.4,
                                }}
                              >
                                {q.author ? (
                                  <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 2 }}>
                                    {q.author}
                                  </div>
                                ) : null}
                                <div style={{ whiteSpace: 'pre-wrap' }}>
                                  {q.preview || q.fullText}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      ) : null}

                      {bodyText ? (
                        <div style={{ whiteSpace: 'pre-wrap' }}>{bodyText}</div>
                      ) : null}
                    </>
                  )}

                  {isLong ? (
                    <button
                      type="button"
                      data-testid={`mobile-turn-expand-${turn.key}`}
                      onClick={() =>
                        setExpandedUserTurns((prev) => ({
                          ...prev,
                          [turn.key]: !prev[turn.key],
                        }))
                      }
                      style={{
                        alignSelf: 'flex-start',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '2px 7px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--m-surface-2)',
                        color: 'var(--m-ink-2)',
                        fontSize: 12,
                        fontWeight: 500,
                      }}
                    >
                      {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span>
                        {isExpanded
                          ? zh
                            ? '收起全文'
                            : 'Show less'
                          : zh
                            ? '展开全文'
                            : 'Show full message'}
                      </span>
                    </button>
                  ) : null}

                  {attachList.length > 0 ? (
                    <div
                      data-testid={`${userAttachmentsTestIdPrefix}-${turn.key}`}
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        gap: 6,
                        marginTop: bodyText ? 2 : 0,
                      }}
                    >
                      {attachList.map((filePath: string) => (
                        <UserAttachmentThumb
                          key={filePath}
                          filePath={filePath}
                          variant="mobile"
                          machine={machine}
                          baseDir={baseDir}
                          repo={pm?.repo}
                          slug={pm?.slug || pm?.project || undefined}
                          isOptimistic={isOptimistic}
                          testIdPrefix={userAttachmentItemTestIdPrefix}
                          onOpenLocalFile={onOpenLocalFile}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>

                {/* Delivery / Failed Status Bar (preserves #809 narrow-screen horizontal button wrap) */}
                {isFailed ? (
                  <div
                    data-testid={`mobile-failed-bar-${turn.key}`}
                    style={{
                      width: '100%',
                      maxWidth: '88%',
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'flex-end',
                      gap: '6px 8px',
                    }}
                  >
                    <span
                      style={{
                        flex: '1 1 160px',
                        minWidth: 0,
                        fontSize: 12,
                        color: 'var(--m-dot-warn)',
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-word',
                        textAlign: 'right',
                      }}
                    >
                      {turn.error || (zh ? '发送失败' : 'Failed to send')}
                    </span>
                    {onRetryFailedTurn || onDismissFailedTurn ? (
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          flexShrink: 0,
                          marginLeft: 'auto',
                        }}
                      >
                        {onRetryFailedTurn ? (
                          <button
                            type="button"
                            data-testid={`mobile-retry-${turn.key}`}
                            onClick={() => onRetryFailedTurn(turn)}
                            style={{
                              minHeight: 28,
                              padding: '4px 10px',
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-surface-2)',
                              border: '1px solid var(--m-line-strong)',
                              color: 'var(--m-ink)',
                              fontSize: 12,
                              fontWeight: 550,
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                            }}
                          >
                            <RotateCcw size={12} />
                            <span>{t(lang, 'retry')}</span>
                          </button>
                        ) : null}
                        {onDismissFailedTurn ? (
                          <button
                            type="button"
                            data-testid={`mobile-dismiss-${turn.key}`}
                            onClick={() => onDismissFailedTurn(turn)}
                            aria-label={zh ? '移除失败消息' : 'Dismiss failed message'}
                            style={{
                              width: 28,
                              height: 28,
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-surface-2)',
                              color: 'var(--m-ink-2)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0,
                            }}
                          >
                            <X size={13} />
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : turn.pendingStatus === 'sending' || turn.pendingStatus === 'queued' ? (
                  <span style={{ fontSize: 11, color: 'var(--m-ink-3)' }}>
                    {turn.pendingStatus === 'sending'
                      ? zh
                        ? '发送中…'
                        : 'Sending…'
                      : zh
                        ? '排队中…'
                        : 'Queued…'}
                  </span>
                ) : null}
              </div>
            );
          }

          // Assistant turn
          const isLastAssistant = idx === lastAssistantIdx;
          return (
            <div
              key={turn.key}
              data-item-key={turn.key}
              data-event-key={turn.key}
              data-quote-author={assistantAuthorLabel}
              data-quote-time={turn.at || ''}
              className="selectable-text"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minWidth: 0,
                color: 'var(--m-ink)',
                fontSize: 15,
                lineHeight: 1.55,
              }}
            >
              {turn.parts.map((part, pIdx) => {
                if (part.kind === 'thinking') {
                  return (
                    <ThinkingCard
                      key={`${turn.key}-think-${pIdx}`}
                      text={part.text}
                      lang={lang}
                      variant="mobile"
                      running={Boolean(
                        isWorking && isLastAssistant && pIdx === turn.parts.length - 1,
                      )}
                      testIdPrefix={thinkingTestIdPrefix}
                    />
                  );
                }

                if (part.kind === 'text') {
                  if (isApiErrorMessageText(part.text)) {
                    return (
                      <ApiErrorMessageCard
                        key={`${turn.key}-txt-${pIdx}`}
                        text={part.text}
                        variant="mobile"
                      />
                    );
                  }
                  return (
                    <div key={`${turn.key}-txt-${pIdx}`} style={{ minWidth: 0 }}>
                      <ChatMarkdown
                        markdown={part.text}
                        pm={pm}
                        tasks={tasks}
                        enableBareThreads={enableBareThreads}
                        baseRoot={baseRoot}
                        baseDir={baseDir || undefined}
                        machine={machine}
                        lang={lang}
                        onOpenLocalFile={onOpenLocalFile}
                      />
                    </div>
                  );
                }

                if (part.kind === 'tools') {
                  const partKey = `${turn.key}-tools-${pIdx}`;
                  const isRunningTools = Boolean(
                    isWorking && isLastAssistant && pIdx === turn.parts.length - 1,
                  );
                  return (
                    <ToolCallsCard
                      key={partKey}
                      calls={part.calls}
                      label={part.label}
                      errors={part.errors}
                      expanded={Boolean(expandedTools[partKey])}
                      onToggle={() => onToggleTool(partKey)}
                      running={isRunningTools}
                      variant="mobile"
                      lang={lang}
                      testIdPrefix={toolsTestIdPrefix}
                    />
                  );
                }

                if (part.kind === 'question') {
                  return (
                    <React.Fragment key={`${turn.key}-q-${pIdx}`}>
                      {renderInlineQuestion?.(turn, part, isLastAssistant, idx, pIdx) ?? null}
                    </React.Fragment>
                  );
                }

                return null;
              })}
            </div>
          );
        })}

        {tailNotice}
        {tailQuestion}
        </>
        )}
        </div>
      </div>
    </div>
  );
};

export default MobileTranscriptStream;
