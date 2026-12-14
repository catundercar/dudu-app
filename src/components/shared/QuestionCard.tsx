import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronRight, CornerDownLeft, MessageSquarePlus, Sparkles } from 'lucide-react';
import type { PmRecord, TaskRecord } from '../../bridge/types';
import {
  clock,
  highlightSegments,
  type Lang,
  type QuestionCardPart,
  type QuestionSubItem,
  type QuestionSubmissionItem,
  resolveQuestionStepIndex,
  splitQuestionPrompt,
  t,
  todayDateString,
} from '../../domain';
import { StatusDot, StatusPill } from '../ui';
import { MarkdownContent } from './MarkdownContent';
import styles from './QuestionCard.module.css';

export interface QuestionCardProps {
  question: QuestionCardPart;
  pm?: PmRecord | null;
  tasks?: TaskRecord[];
  lang?: Lang;
  variant?: 'desktop' | 'mobile';
  highlighted?: boolean;
  /** Optional optimistic selection index (e.g. Mobile immediate tap feedback). */
  optimisticChosen?: number;
  today?: string;
  submitting?: boolean;
  error?: string;
  onContextMenu?: React.MouseEventHandler<HTMLDivElement>;
  onSelectOption: (question: QuestionCardPart, option: string, optionIndex: number) => void;
  onStartCustomAnswer?: (question: QuestionCardPart) => void;
  /** Structured submission handler for multi-question, multi-select, or inline custom answers. */
  onSubmitAnswers?: (question: QuestionCardPart, answers: QuestionSubmissionItem[]) => void;
  onOpenThread?: (taskId: string, title?: string) => void;
  onJumpToEvent?: (eventKey: string) => void;
  highlightTerms?: string[];
  activeHighlight?: boolean;
  testId?: string;
  className?: string;
}

interface SubDraft {
  selectedIndices: number[];
  customMode: boolean;
  customText: string;
}

const NON_PROSE_PREFIX_RE = /^\s*(?:[-*+]|\d+[.)]|#{1,6}\s|>|\||```|~~~)/;

function emptyDraft(): SubDraft {
  return { selectedIndices: [], customMode: false, customText: '' };
}

function isSubDraftAnswered(draft: SubDraft | undefined): boolean {
  if (!draft) return false;
  return draft.selectedIndices.length > 0 || Boolean(draft.customText.trim());
}

export const QuestionCard: React.FC<QuestionCardProps> = ({
  question: q,
  pm,
  tasks,
  lang = 'en',
  variant = 'desktop',
  highlighted = false,
  optimisticChosen,
  today: todayProp,
  submitting = false,
  error = '',
  onContextMenu,
  onSelectOption,
  onStartCustomAnswer,
  onSubmitAnswers,
  onOpenThread,
  onJumpToEvent,
  highlightTerms,
  activeHighlight = false,
  testId,
  className = '',
}) => {
  const renderMaybeHighlighted = (text: string) => {
    if (!text || !highlightTerms?.length) return text;
    const segs = highlightSegments(text, highlightTerms);
    if (segs.length === 1 && !segs[0].match) return text;
    const markClass = activeHighlight ? 'm-search-mark m-search-mark--active' : 'm-search-mark';
    const markAttr = activeHighlight ? 'active' : 'match';
    return segs.map((seg, i) =>
      seg.match ? (
        <mark key={i} data-search-mark={markAttr} className={markClass}>
          {seg.text}
        </mark>
      ) : (
        <React.Fragment key={i}>{seg.text}</React.Fragment>
      ),
    );
  };
  const today = todayProp ?? todayDateString();
  const zh = lang === 'zh';
  const chosenIndex = optimisticChosen !== undefined ? optimisticChosen : q.chosen;
  const isSettled = !q.open || Boolean(q.answered) || chosenIndex >= 0 || Boolean(q.handledByPm);
  const isWaitingForUser = q.open && !isSettled;

  const semanticStatus = isWaitingForUser ? 'blocked' : q.handledByPm ? 'paused' : 'done';
  const settledStatusText = q.handledByPm ? t(lang, 'handledByPm') : t(lang, 'answered');
  const statusLabelOverride = isWaitingForUser ? undefined : settledStatusText;

  const subQuestions: QuestionSubItem[] = useMemo(() => {
    if (Array.isArray(q.questions) && q.questions.length > 0) {
      return q.questions;
    }
    return [
      {
        header: q.title,
        question: q.text,
        options: q.options,
        optionNotes: q.optionNotes,
        recommended: q.recommended,
        recommendedIndex: q.recommendedIndex,
        multiSelect: Boolean(q.multiSelect),
      },
    ];
  }, [q]);

  const isMultiQuestion = subQuestions.length > 1;
  const isSingleMultiSelect = !isMultiQuestion && Boolean(subQuestions[0]?.multiSelect || q.multiSelect);
  const isBatchMode = Boolean(onSubmitAnswers) && (isMultiQuestion || isSingleMultiSelect);

  const [drafts, setDrafts] = useState<Record<number, SubDraft>>({});
  const [inlineCustomOpen, setInlineCustomOpen] = useState(false);
  const [inlineCustomText, setInlineCustomText] = useState('');

  const questionIdentity = useMemo(() => {
    const subSig = subQuestions
      .map(
        (sq) =>
          `${sq.header}\x1f${sq.question}\x1f${sq.options.join('\x1e')}\x1f${sq.multiSelect ? '1' : '0'}\x1f${sq.questionIndex ?? ''}`,
      )
      .join('\x1d');
    return `${q.key}\x1c${q.title}\x1c${q.questionIndex ?? ''}\x1c${subSig}`;
  }, [q.key, q.title, q.questionIndex, subQuestions]);

  // Reset local interactive draft/custom state whenever the displayed question changes
  // (e.g., sequential Question 1/3 -> 2/3 -> 3/3 transitions even if a parent reuses the component).
  useEffect(() => {
    setDrafts({});
    setInlineCustomOpen(false);
    setInlineCustomText('');
  }, [questionIdentity]);

  const updateSubDraft = (qIdx: number, updater: (prev: SubDraft) => SubDraft) => {
    setDrafts((prev) => ({
      ...prev,
      [qIdx]: updater(prev[qIdx] ?? emptyDraft()),
    }));
  };

  const toggleSubOption = (qIdx: number, optIdx: number, multi: boolean) => {
    if (!isWaitingForUser || submitting) return;
    updateSubDraft(qIdx, (cur) => {
      if (multi) {
        const exists = cur.selectedIndices.includes(optIdx);
        const nextIndices = exists
          ? cur.selectedIndices.filter((i) => i !== optIdx)
          : [...cur.selectedIndices, optIdx].sort((a, b) => a - b);
        return { ...cur, selectedIndices: nextIndices };
      }
      return {
        ...cur,
        selectedIndices: [optIdx],
        customMode: false,
        customText: '',
      };
    });
  };

  const answeredSubCount = useMemo(
    () =>
      subQuestions.reduce((acc, _sq, idx) => acc + (isSubDraftAnswered(drafts[idx]) ? 1 : 0), 0),
    [subQuestions, drafts],
  );

  const canSubmitBatch =
    isWaitingForUser &&
    !submitting &&
    Boolean(onSubmitAnswers) &&
    answeredSubCount === subQuestions.length;

  const handleBatchSubmit = () => {
    if (!canSubmitBatch || !onSubmitAnswers) return;
    const payload: QuestionSubmissionItem[] = subQuestions.map((sq, qIdx) => {
      const d = drafts[qIdx] ?? emptyDraft();
      const optionIndices = d.selectedIndices.filter((i) => i >= 0 && i < sq.options.length);
      const optionLabels = optionIndices.map((i) => sq.options[i]);
      const customText = d.customText.trim() || undefined;
      return {
        questionIndex: sq.questionIndex ?? (subQuestions.length === 1 ? resolveQuestionStepIndex(q, qIdx) : qIdx),
        questionText: sq.question || sq.header || q.title,
        optionIndices,
        optionLabels,
        ...(customText ? { customText } : {}),
        multiSelect: Boolean(sq.multiSelect),
      };
    });
    onSubmitAnswers(q, payload);
  };

  const handleSingleInlineCustomSubmit = () => {
    const trimmed = inlineCustomText.trim();
    if (!trimmed || !isWaitingForUser || submitting || !onSubmitAnswers) return;
    setInlineCustomText('');
    setInlineCustomOpen(false);
    onSubmitAnswers(q, [
      {
        questionIndex: resolveQuestionStepIndex(q, 0),
        questionText: subQuestions[0]?.question || q.text || q.title,
        optionIndices: [],
        optionLabels: [],
        customText: trimmed,
        multiSelect: false,
      },
    ]);
  };

  const isImeEvent = (e: React.KeyboardEvent<HTMLInputElement>): boolean =>
    Boolean(
      e.nativeEvent.isComposing ||
        (e.nativeEvent as KeyboardEvent & { keyCode?: number }).keyCode === 229,
    );

  const showAnsweredSummary = Boolean(
    isSettled && q.answeredSummary?.trim() && (chosenIndex < 0 || isBatchMode),
  );

  const isMobile = variant === 'mobile';
  const hasBodyText = Boolean(q.text && q.text.trim());

  const renderMarkdown = (markdown: string) => (
    <MarkdownContent
      markdown={markdown}
      pm={pm}
      tasks={tasks}
      lang={lang}
      onJumpToEvent={onJumpToEvent}
      highlightTerms={highlightTerms}
      activeHighlight={activeHighlight}
    />
  );

  const renderQuestionBody = (
    rawText: string,
    opts: {
      eventKey?: string;
      includeQuoteAttrs?: boolean;
      testIdPrefix?: string;
    } = {},
  ) => {
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    const { context, prompt } = splitQuestionPrompt(trimmed);
    const isShortDirectPrompt =
      !context &&
      !trimmed.includes('\n') &&
      trimmed.length <= 220 &&
      !NON_PROSE_PREFIX_RE.test(trimmed);

    const quoteAttrs = opts.includeQuoteAttrs
      ? {
          'data-quote-author': q.title || 'Question',
          'data-quote-time': clock(q.atMs ?? q.at, today),
        }
      : {};

    const bodyClass = isMobile ? `${styles.mobileBodyGroup} selectable-text` : styles.desktopBodyGroup;

    if (context && prompt) {
      return (
        <div
          className={bodyClass}
          data-event-key={opts.eventKey}
          {...quoteAttrs}
        >
          <div
            data-testid={opts.testIdPrefix ? `${opts.testIdPrefix}-context` : undefined}
            className={
              isMobile
                ? `${styles.mobileContext} mobile-markdown-prose`
                : styles.desktopContext
            }
          >
            {renderMarkdown(context)}
          </div>
          <div
            data-testid={opts.testIdPrefix ? `${opts.testIdPrefix}-prompt` : undefined}
            className={
              isMobile
                ? `${styles.mobilePrompt} mobile-markdown-prose`
                : styles.desktopPrompt
            }
          >
            {renderMarkdown(prompt)}
          </div>
        </div>
      );
    }

    return (
      <div
        className={[
          isShortDirectPrompt
            ? isMobile
              ? `${styles.mobilePrompt} mobile-markdown-prose selectable-text`
              : styles.desktopPrompt
            : isMobile
              ? `${styles.mobileBody} mobile-markdown-prose selectable-text`
              : styles.desktopBody,
        ].join(' ')}
        data-event-key={opts.eventKey}
        data-testid={
          opts.testIdPrefix
            ? isShortDirectPrompt
              ? `${opts.testIdPrefix}-prompt`
              : `${opts.testIdPrefix}-body`
            : undefined
        }
        {...quoteAttrs}
      >
        {renderMarkdown(trimmed)}
      </div>
    );
  };

  const renderActionCue = (hasOptions: boolean, isMulti: boolean = false) => {
    if (!isWaitingForUser) return null;
    const label = hasOptions
      ? t(lang, isMulti ? 'questionChooseMultiple' : 'questionChooseOption')
      : t(lang, 'questionReplyHint');
    return (
      <div
        data-testid={isMobile ? 'mobile-question-action-cue' : 'question-action-cue'}
        className={isMobile ? styles.mobileActionCue : styles.desktopActionCue}
      >
        {label}
      </div>
    );
  };

  const renderFreeformComposerTrigger = () => {
    if (!onStartCustomAnswer) return null;
    const hasOptions = q.options.length > 0;
    if (!hasOptions) {
      return (
        <button
          type="button"
          data-testid={isMobile ? 'mobile-question-freeform-trigger' : 'question-freeform-trigger'}
          disabled={submitting}
          onClick={() => onStartCustomAnswer(q)}
          className={isMobile ? styles.mobileFreeformTrigger : styles.desktopFreeformTrigger}
        >
          <span className={styles.freeformTriggerLeft}>
            <MessageSquarePlus size={isMobile ? 15 : 14} className={styles.freeformTriggerIcon} />
            <span className={styles.freeformTriggerPlaceholder}>{t(lang, 'ownAnswer')}</span>
          </span>
          <span className={isMobile ? styles.mobileReplyPill : styles.desktopReplyPill}>
            <CornerDownLeft size={11.5} />
            <span>{t(lang, 'questionReplyAction')}</span>
          </span>
        </button>
      );
    }
    return (
      <button
        type="button"
        disabled={submitting}
        onClick={() => onStartCustomAnswer(q)}
        className={isMobile ? styles.mobileCustomBtn : styles.desktopCustomBtn}
      >
        <span className={styles.customBtnLeft}>
          <MessageSquarePlus size={isMobile ? 13.5 : 13} className={styles.customBtnIcon} />
          <span>{t(lang, 'ownAnswer')}</span>
        </span>
        <ChevronRight size={13} className={styles.customBtnChevron} />
      </button>
    );
  };

  const renderBatchQuestions = () => (
    <div className={styles.subQuestionList}>
      {subQuestions.map((sq, qIdx) => {
        const draft = drafts[qIdx] ?? emptyDraft();
        const isMulti = Boolean(sq.multiSelect);
        const showCustomInput = draft.customMode || sq.options.length === 0;
        const hasSqOptions = sq.options.length > 0;

        return (
          <div
            key={`${q.key}-sub-${qIdx}`}
            data-testid={isMobile ? `mobile-question-sub-${qIdx}` : `question-sub-${qIdx}`}
            className={[
              styles.subQuestionBlock,
              qIdx > 0 ? (isMobile ? styles.mobileSubQuestionDivided : styles.subQuestionDivided) : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {isMultiQuestion || isMulti ? (
              <div className={isMobile ? styles.mobileSubQuestionHead : styles.subQuestionHead}>
                {isMultiQuestion ? (
                  <span className={`${styles.stepBadge} font-mono tabular-nums`}>
                    {qIdx + 1}/{subQuestions.length}
                  </span>
                ) : null}
                {sq.header && sq.header !== sq.question ? <span>{sq.header}</span> : null}
                {isMulti ? (
                  <span className={styles.multiHintBadge}>{zh ? '可多选' : 'Multi-select'}</span>
                ) : null}
              </div>
            ) : null}

            {sq.question
              ? renderQuestionBody(sq.question, {
                  eventKey: qIdx === 0 ? q.key : undefined,
                })
              : null}

            {renderActionCue(hasSqOptions, isMulti)}

            {hasSqOptions ? (
              <div className={isMobile ? styles.mobileOptions : styles.desktopOptions}>
                {sq.options.map((opt, idx) => {
                  const letter = String.fromCharCode(65 + idx);
                  const whyNote = sq.optionNotes[idx] || '';
                  const isRec = sq.recommended && sq.recommendedIndex === idx;
                  const isPicked = draft.selectedIndices.includes(idx);
                  const canPick = isWaitingForUser && !submitting;

                  if (isMobile) {
                    return (
                      <button
                        key={`${q.key}-sub-${qIdx}-opt-${idx}`}
                        type="button"
                        data-testid={`mobile-question-sub-${qIdx}-opt-${letter}`}
                        disabled={!canPick}
                        onClick={() => canPick && toggleSubOption(qIdx, idx, isMulti)}
                        className={[
                          styles.mobileOptBtn,
                          isPicked ? styles.mobileOptChosen : isRec && canPick ? styles.mobileOptRec : '',
                          isSettled && !isPicked ? styles.mobileOptDimmed : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <span
                          className={[
                            styles.mobileLetterBadge,
                            'font-mono',
                            isPicked
                              ? styles.mobileLetterBadgeChosen
                              : isRec && canPick
                                ? styles.mobileLetterBadgeRec
                                : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                        >
                          {isPicked ? <Check size={12} /> : letter}
                        </span>
                        <div className={styles.optContent}>
                          <div className={styles.optHead}>
                            <span
                              className={[
                                styles.mobileOptLabel,
                                isPicked || isRec ? styles.mobileOptLabelActive : '',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                            >
                              {opt}
                            </span>
                            {isRec ? (
                              <>
                                {' '}
                                <span className={styles.mobileRecPill}>
                                  <Sparkles size={10} />
                                  <span>{t(lang, 'recommended')}</span>
                                </span>
                              </>
                            ) : null}
                          </div>
                          {whyNote ? <span className={styles.mobileOptWhy}>{whyNote}</span> : null}
                        </div>
                        {isPicked ? (
                          <Check size={15} className={styles.mobileCheckIcon} />
                        ) : canPick ? (
                          <ChevronRight size={14} className={styles.mobileChevron} />
                        ) : null}
                      </button>
                    );
                  }

                  return (
                    <button
                      key={`${q.key}-sub-${qIdx}-opt-${idx}`}
                      type="button"
                      data-testid={`question-sub-${qIdx}-opt-${letter}`}
                      disabled={!canPick}
                      onClick={() => canPick && toggleSubOption(qIdx, idx, isMulti)}
                      className={[
                        styles.desktopOptBtn,
                        isPicked ? styles.desktopOptChosen : isRec && canPick ? styles.desktopOptRec : '',
                        isSettled && !isPicked ? styles.desktopOptDimmed : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <span
                        className={[
                          styles.letterBadge,
                          'font-mono',
                          isPicked ? styles.letterBadgeChosen : isRec && canPick ? styles.letterBadgeRec : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        {isPicked ? <Check size={13} /> : letter}
                      </span>
                      <div className={styles.optContent}>
                        <div className={styles.optHead}>
                          <span
                            className={[
                              styles.optLabel,
                              isPicked || isRec ? styles.optLabelStrong : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                          >
                            {opt}
                          </span>
                          {isRec ? (
                            <>
                              {' '}
                              <span className={styles.recPill}>
                                <Sparkles size={10} />
                                <span>{t(lang, 'recommended')}</span>
                              </span>
                            </>
                          ) : null}
                        </div>
                        {whyNote ? <span className={styles.optWhy}>{whyNote}</span> : null}
                      </div>
                      {canPick && !isPicked ? (
                        <ChevronRight size={14} className={styles.optChevron} />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {isWaitingForUser ? (
              showCustomInput ? (
                <div className={styles.inlineCustomWrap}>
                  <input
                    type="text"
                    data-testid={
                      isMobile ? `mobile-question-sub-${qIdx}-custom-input` : `question-sub-${qIdx}-custom-input`
                    }
                    value={draft.customText}
                    disabled={submitting}
                    onChange={(e) => {
                      const val = e.target.value;
                      updateSubDraft(qIdx, (cur) => ({
                        ...cur,
                        customMode: true,
                        customText: val,
                        selectedIndices: isMulti ? cur.selectedIndices : val.trim() ? [] : cur.selectedIndices,
                      }));
                    }}
                    placeholder={t(lang, 'ownAnswer')}
                    className={isMobile ? styles.mobileInlineCustomInput : styles.inlineCustomInput}
                  />
                </div>
              ) : (
                <div className={styles.customRow}>
                  <button
                    type="button"
                    data-testid={
                      isMobile ? `mobile-question-sub-${qIdx}-custom-btn` : `question-sub-${qIdx}-custom-btn`
                    }
                    disabled={submitting}
                    onClick={() =>
                      updateSubDraft(qIdx, (cur) => ({
                        ...cur,
                        customMode: true,
                        selectedIndices: isMulti ? cur.selectedIndices : [],
                      }))
                    }
                    className={isMobile ? styles.mobileCustomBtn : styles.desktopCustomBtn}
                  >
                    <span className={styles.customBtnLeft}>
                      <MessageSquarePlus size={13} className={styles.customBtnIcon} />
                      <span>{t(lang, 'ownAnswer')}</span>
                    </span>
                    <ChevronRight size={13} className={styles.customBtnChevron} />
                  </button>
                </div>
              )
            ) : null}
          </div>
        );
      })}

      {isWaitingForUser ? (
        <div className={isMobile ? styles.mobileSubmitFooter : styles.submitFooter}>
          <span className={`${styles.submitProgress} font-mono tabular-nums`}>
            {isMultiQuestion
              ? zh
                ? `已选 ${answeredSubCount}/${subQuestions.length}`
                : `${answeredSubCount}/${subQuestions.length} answered`
              : zh
                ? `已选 ${drafts[0]?.selectedIndices.length ?? 0} 项`
                : `${drafts[0]?.selectedIndices.length ?? 0} selected`}
          </span>
          <button
            type="button"
            data-testid={isMobile ? 'mobile-question-submit-btn' : 'question-submit-btn'}
            disabled={!canSubmitBatch}
            onClick={handleBatchSubmit}
            className={styles.submitBtn}
          >
            {submitting
              ? zh
                ? '提交中…'
                : 'Submitting…'
              : zh
                ? '提交回答'
                : 'Submit answers'}
          </button>
        </div>
      ) : null}
    </div>
  );

  if (isMobile) {
    return (
      <div
        data-testid={testId || `mobile-question-card-${q.task}`}
        data-item-key={q.key}
        data-question-task={q.task}
        className={[
          styles.mobileCard,
          isWaitingForUser ? styles.mobileCardWaiting : '',
          highlighted ? styles.mobileCardHighlighted : '',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {/* Calm Meta Header */}
        <div className={styles.mobileHeader}>
          {onOpenThread ? (
            <button
              type="button"
              className={styles.mobileMetaBtn}
              onClick={() => onOpenThread(q.task, q.title)}
            >
              <StatusDot status={semanticStatus} size={7} />
              {q.numTag ? (
                <span className={`${styles.mobileNum} font-mono tabular-nums`}>{q.numTag}</span>
              ) : null}
              <StatusPill
                status={semanticStatus}
                label={statusLabelOverride}
                lang={lang}
                variant="subtle"
                size="xs"
                showDot={false}
                data-testid={`question-status-${q.task}`}
                className={[
                  styles.mobileStatusText,
                  !isWaitingForUser ? styles.mobileStatusDone : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              />
            </button>
          ) : (
            <div className={styles.mobileMetaBtn}>
              <StatusDot status={semanticStatus} size={7} />
              {q.numTag ? (
                <span className={`${styles.mobileNum} font-mono tabular-nums`}>{q.numTag}</span>
              ) : null}
              <StatusPill
                status={semanticStatus}
                label={statusLabelOverride}
                lang={lang}
                variant="subtle"
                size="xs"
                showDot={false}
                data-testid={`question-status-${q.task}`}
                className={[
                  styles.mobileStatusText,
                  !isWaitingForUser ? styles.mobileStatusDone : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              />
            </div>
          )}

          {q.atMs || q.at ? (
            <span className={`${styles.mobileTime} font-mono tabular-nums`}>
              {clock(q.atMs ?? q.at, today)}
            </span>
          ) : null}
        </div>

        {/* Title (secondary meta when body text exists; primary heading when title-only) */}
        <div
          className={
            hasBodyText && !isBatchMode ? styles.mobileTitleMeta : styles.mobileTitle
          }
        >
          {renderMaybeHighlighted(q.title)}
        </div>

        {isBatchMode ? (
          renderBatchQuestions()
        ) : (
          <>
            {/* Question Body (Context + Core Prompt hierarchy) */}
            {q.text
              ? renderQuestionBody(q.text, {
                  eventKey: q.key,
                  includeQuoteAttrs: true,
                  testIdPrefix: 'mobile-question',
                })
              : null}

            {/* Action Cue */}
            {renderActionCue(q.options.length > 0)}

            {/* Option Rows */}
            {q.options.length > 0 ? (
              <div className={styles.mobileOptions}>
                {q.options.map((opt, idx) => {
                  const letter = String.fromCharCode(65 + idx);
                  const whyNote = q.optionNotes[idx] || '';
                  const isRec = q.recommended && q.recommendedIndex === idx;
                  const isChosen = chosenIndex === idx;
                  const canPick = isWaitingForUser && !submitting;

                  return (
                    <button
                      key={`${q.key}-opt-${idx}`}
                      type="button"
                      data-testid={`mobile-question-opt-${letter}`}
                      disabled={!canPick}
                      onClick={() => canPick && onSelectOption(q, opt, idx)}
                      className={[
                        styles.mobileOptBtn,
                        isChosen ? styles.mobileOptChosen : isRec && canPick ? styles.mobileOptRec : '',
                        isSettled && !isChosen ? styles.mobileOptDimmed : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <span
                        className={[
                          styles.mobileLetterBadge,
                          'font-mono',
                          isChosen
                            ? styles.mobileLetterBadgeChosen
                            : isRec && canPick
                              ? styles.mobileLetterBadgeRec
                              : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        {isChosen ? <Check size={12} /> : letter}
                      </span>
                      <div className={styles.optContent}>
                        <div className={styles.optHead}>
                          <span
                            className={[
                              styles.mobileOptLabel,
                              isChosen || isRec ? styles.mobileOptLabelActive : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                          >
                            {opt}
                          </span>
                          {isRec ? (
                            <>
                              {' '}
                              <span className={styles.mobileRecPill}>
                                <Sparkles size={10} />
                                <span>{t(lang, 'recommended')}</span>
                              </span>
                            </>
                          ) : null}
                        </div>
                        {whyNote ? <span className={styles.mobileOptWhy}>{whyNote}</span> : null}
                      </div>

                      {isChosen ? (
                        <Check size={15} className={styles.mobileCheckIcon} />
                      ) : canPick ? (
                        <ChevronRight size={14} className={styles.mobileChevron} />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {isWaitingForUser && onStartCustomAnswer ? (
              <div className={styles.customRow}>{renderFreeformComposerTrigger()}</div>
            ) : isWaitingForUser && onSubmitAnswers ? (
              inlineCustomOpen || q.options.length === 0 ? (
                <div className={styles.inlineCustomWrap}>
                  <input
                    type="text"
                    data-testid="mobile-question-custom-input"
                    value={inlineCustomText}
                    disabled={submitting}
                    onChange={(e) => setInlineCustomText(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeEvent(e)) return;
                      if (e.key === 'Enter' && inlineCustomText.trim()) {
                        e.preventDefault();
                        handleSingleInlineCustomSubmit();
                      }
                    }}
                    placeholder={t(lang, 'ownAnswer')}
                    className={styles.mobileInlineCustomInput}
                  />
                  <button
                    type="button"
                    data-testid="mobile-question-custom-send"
                    disabled={submitting || !inlineCustomText.trim()}
                    onClick={handleSingleInlineCustomSubmit}
                    className={styles.inlineSendBtn}
                  >
                    {zh ? '发送' : 'Send'}
                  </button>
                </div>
              ) : (
                <div className={styles.customRow}>
                  <button
                    type="button"
                    data-testid="mobile-question-custom-btn"
                    disabled={submitting}
                    onClick={() => setInlineCustomOpen(true)}
                    className={styles.mobileCustomBtn}
                  >
                    <span className={styles.customBtnLeft}>
                      <MessageSquarePlus size={13.5} className={styles.customBtnIcon} />
                      <span>{t(lang, 'ownAnswer')}</span>
                    </span>
                    <ChevronRight size={13} className={styles.customBtnChevron} />
                  </button>
                </div>
              )
            ) : null}
          </>
        )}

        {showAnsweredSummary ? (
          <div data-testid="mobile-question-answered-summary" className={styles.mobileAnsweredSummary}>
            <Check size={13} className={styles.mobileCheckIcon} />
            <span>{q.answeredSummary}</span>
          </div>
        ) : null}

        {error ? (
          <div data-testid="mobile-question-card-error" className={styles.cardError}>
            {error}
          </div>
        ) : null}
      </div>
    );
  }

  // Desktop Variant
  const desktopTitleClass =
    hasBodyText && !isBatchMode ? styles.desktopTitleMeta : styles.desktopTitle;

  return (
    <div
      data-testid={testId}
      data-item-key={q.key}
      data-question-task={q.task}
      data-quote-author={q.title}
      data-quote-time={clock(q.atMs ?? q.at, today)}
      onContextMenu={onContextMenu}
      className={[
        styles.desktopCard,
        isWaitingForUser ? styles.desktopCardWaiting : '',
        highlighted ? styles.desktopCardHighlighted : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* Card Header: Thread Context + StatusPill */}
      <div className={styles.desktopHeader}>
        {onOpenThread ? (
          <button
            type="button"
            onClick={() => onOpenThread(q.task, q.title)}
            title={t(lang, 'openThread')}
            className={styles.desktopTitleBtn}
          >
            {q.numTag ? (
              <span className={`${styles.desktopNum} font-mono tabular-nums`}>{q.numTag}</span>
            ) : null}
            <span className={desktopTitleClass}>{q.title}</span>
          </button>
        ) : (
          <div className={styles.desktopTitleStatic}>
            {q.numTag ? (
              <span className={`${styles.desktopNum} font-mono tabular-nums`}>{q.numTag}</span>
            ) : null}
            <span className={desktopTitleClass}>{q.title}</span>
          </div>
        )}

        <StatusPill
          status={semanticStatus}
          label={statusLabelOverride}
          lang={lang}
          size="sm"
          showDot={false}
          data-testid={`question-status-${q.task}`}
        />
      </div>

      {isBatchMode ? (
        renderBatchQuestions()
      ) : (
        <>
          {/* Question Body (Background Context vs Core Prompt) */}
          {q.text
            ? renderQuestionBody(q.text, {
                eventKey: q.key,
                includeQuoteAttrs: true,
                testIdPrefix: 'question',
              })
            : null}

          {/* Action Cue */}
          {renderActionCue(q.options.length > 0)}

          {/* Lettered Option Cards (`A`, `B`, `C`...) */}
          {q.options.length > 0 ? (
            <div className={styles.desktopOptions}>
              {q.options.map((opt, idx) => {
                const letter = String.fromCharCode(65 + idx);
                const whyNote = q.optionNotes[idx] || '';
                const isRec = q.recommended && q.recommendedIndex === idx;
                const isChosen = chosenIndex === idx;
                const canPick = isWaitingForUser && !submitting;

                return (
                  <button
                    key={`${q.key}-opt-${idx}`}
                    type="button"
                    data-testid={`question-opt-${letter}`}
                    disabled={!canPick}
                    onClick={() => canPick && onSelectOption(q, opt, idx)}
                    className={[
                      styles.desktopOptBtn,
                      isChosen ? styles.desktopOptChosen : isRec && canPick ? styles.desktopOptRec : '',
                      isSettled && !isChosen ? styles.desktopOptDimmed : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <span
                      className={[
                        styles.letterBadge,
                        'font-mono',
                        isChosen ? styles.letterBadgeChosen : isRec && canPick ? styles.letterBadgeRec : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      {isChosen ? <Check size={13} /> : letter}
                    </span>

                    <div className={styles.optContent}>
                      <div className={styles.optHead}>
                        <span
                          className={[
                            styles.optLabel,
                            isChosen || isRec ? styles.optLabelStrong : '',
                          ]
                            .filter(Boolean)
                            .join(' ')}
                        >
                          {opt}
                        </span>
                        {isRec ? (
                          <>
                            {' '}
                            <span className={styles.recPill}>
                              <Sparkles size={10} />
                              <span>{t(lang, 'recommended')}</span>
                            </span>
                          </>
                        ) : null}
                      </div>
                      {whyNote ? <span className={styles.optWhy}>{whyNote}</span> : null}
                    </div>

                    {canPick && !isChosen ? (
                      <ChevronRight size={14} className={styles.optChevron} />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Custom / Freeform Answer Trigger or Inline Input */}
          {isWaitingForUser && onStartCustomAnswer ? (
            <div className={styles.customRow}>{renderFreeformComposerTrigger()}</div>
          ) : isWaitingForUser && onSubmitAnswers ? (
            inlineCustomOpen || q.options.length === 0 ? (
              <div className={styles.inlineCustomWrap}>
                <input
                  type="text"
                  data-testid="question-custom-input"
                  value={inlineCustomText}
                  disabled={submitting}
                  onChange={(e) => setInlineCustomText(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeEvent(e)) return;
                    if (e.key === 'Enter' && inlineCustomText.trim()) {
                      e.preventDefault();
                      handleSingleInlineCustomSubmit();
                    }
                  }}
                  placeholder={t(lang, 'ownAnswer')}
                  className={styles.inlineCustomInput}
                />
                <button
                  type="button"
                  data-testid="question-custom-send"
                  disabled={submitting || !inlineCustomText.trim()}
                  onClick={handleSingleInlineCustomSubmit}
                  className={styles.inlineSendBtn}
                >
                  {zh ? '发送' : 'Send'}
                </button>
              </div>
            ) : (
              <div className={styles.customRow}>
                <button
                  type="button"
                  data-testid="question-custom-btn"
                  disabled={submitting}
                  onClick={() => setInlineCustomOpen(true)}
                  className={styles.desktopCustomBtn}
                >
                  <span className={styles.customBtnLeft}>
                    <MessageSquarePlus size={13} className={styles.customBtnIcon} />
                    <span>{t(lang, 'ownAnswer')}</span>
                  </span>
                  <ChevronRight size={13} className={styles.customBtnChevron} />
                </button>
              </div>
            )
          ) : null}
        </>
      )}

      {showAnsweredSummary ? (
        <div data-testid="question-answered-summary" className={styles.answeredSummary}>
          <Check size={13} className={styles.answeredSummaryIcon} />
          <span>{q.answeredSummary}</span>
        </div>
      ) : null}

      {error ? (
        <div data-testid="question-card-error" className={styles.cardError}>
          {error}
        </div>
      ) : null}
    </div>
  );
};
