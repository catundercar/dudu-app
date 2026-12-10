import React, { useState } from 'react';
import { CheckCircle2, ChevronDown, Circle, Loader2 } from 'lucide-react';
import { type Lang, type ParsedTaskSteps, t } from '../../domain';
import styles from './StepsCard.module.css';

export interface StepsCardProps {
  steps: ParsedTaskSteps | null | undefined;
  lang?: Lang;
  mode?: 'card' | 'inline';
  variant?: 'desktop' | 'mobile';
  /** Allows collapsing the whole checklist card when true. */
  collapsible?: boolean;
  defaultExpanded?: boolean;
  /** Allows toggling nested substeps per step (defaults to true on mobile, false on desktop unless enabled). */
  collapsibleSubsteps?: boolean;
  /** Optional controlled substep collapse map keyed by `${collapseKeyPrefix}${step.index}` or `${step.index}`. */
  collapsedSubsteps?: Record<string, boolean>;
  collapseKeyPrefix?: string;
  onToggleSubstep?: (stepIndex: number) => void;
  /** Single-shot completion pop state map (`s:${step.index}`, `sub:${step.index}:${sub.index}`). */
  justCompletedSteps?: Record<string, boolean>;
  /** Prefix for data-testid attributes (e.g. `'mobile'` emits `mobile-step-done-0`, etc.). */
  testIdPrefix?: string;
  disableTestIds?: boolean;
  className?: string;
}

function StepDoingOrbitalIcon({ testId }: { testId?: string }) {
  return (
    <span data-testid={testId} data-step-motion="doing" className={styles.mobileIconBox}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="6.25"
          stroke="var(--m-line-strong, var(--border))"
          strokeWidth="1.6"
        />
        <circle
          cx="8"
          cy="8"
          r="6.25"
          stroke="var(--m-ink, var(--foreground))"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeDasharray="13 28"
          className="m-step-doing-arc"
        />
        <circle
          cx="8"
          cy="8"
          r="2.2"
          fill="var(--m-ink, var(--foreground))"
          className="m-step-doing-core"
        />
      </svg>
    </span>
  );
}

export const StepsCard: React.FC<StepsCardProps> = ({
  steps,
  lang = 'en',
  mode = 'card',
  variant = 'desktop',
  collapsible = false,
  defaultExpanded = true,
  collapsibleSubsteps,
  collapsedSubsteps: controlledCollapsed,
  collapseKeyPrefix = '',
  onToggleSubstep,
  justCompletedSteps = {},
  testIdPrefix,
  disableTestIds = false,
  className = '',
}) => {
  const [cardExpanded, setCardExpanded] = useState(defaultExpanded);
  const [localCollapsed, setLocalCollapsed] = useState<Record<string, boolean>>({});

  if (!steps || steps.steps.length === 0) return null;

  // Compact inline progress bar mode (e.g. ThreadsIndexView)
  if (mode === 'inline') {
    const trackWidth = Math.min(56, steps.total * 12);
    return (
      <div className={[styles.inlineWrap, className].filter(Boolean).join(' ')}>
        <div className={styles.inlineTrack} style={{ width: trackWidth }}>
          {steps.steps.map((s) => (
            <span
              key={s.index}
              className={[
                styles.inlineSeg,
                s.state === 'done'
                  ? styles.segDone
                  : s.state === 'doing'
                    ? styles.segDoing
                    : styles.segTodo,
              ].join(' ')}
            />
          ))}
        </div>
        <span className={`${styles.inlineText} tabular-nums`}>
          {steps.progress}
          {steps.activeStep ? ` · ${steps.activeStep.shortText}` : ''}
        </span>
      </div>
    );
  }

  const isMobile = variant === 'mobile';
  const allowSubstepToggle = collapsibleSubsteps ?? isMobile;
  const collapsedMap = controlledCollapsed ?? localCollapsed;
  const prefix = testIdPrefix ?? (isMobile ? 'mobile' : 'steps');
  const tid = (suffix: string) => (disableTestIds ? undefined : `${prefix}-${suffix}`);

  const isSubstepCollapsed = (stepIndex: number): boolean => {
    const prefixedKey = `${collapseKeyPrefix}${stepIndex}`;
    return Boolean(collapsedMap[prefixedKey] ?? collapsedMap[String(stepIndex)]);
  };

  const toggleSubstep = (stepIndex: number) => {
    if (onToggleSubstep) {
      onToggleSubstep(stepIndex);
    } else {
      const key = `${collapseKeyPrefix}${stepIndex}`;
      setLocalCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
    }
  };

  const headerInner = (
    <>
      <div className={styles.headerLeft}>
        {collapsible ? (
          <ChevronDown
            size={13}
            aria-hidden="true"
            className={[styles.chevron, !cardExpanded ? styles.chevronClosed : '']
              .filter(Boolean)
              .join(' ')}
          />
        ) : null}
        <span className={isMobile ? styles.mobileTitle : styles.title}>
          {t(lang, 'planTitle')}
        </span>
        {!isMobile ? (
          <>
            <span className={`${styles.progress} tabular-nums`}>{steps.progress}</span>
            {steps.foldedLabel ? <span className={styles.foldedTag}>{steps.foldedLabel}</span> : null}
          </>
        ) : null}
      </div>

      {isMobile ? (
        <span className={`${styles.mobileProgress} font-mono tabular-nums`}>{steps.progress}</span>
      ) : steps.autoReview ? (
        <span title={t(lang, 'planAutoReviewTip')} className={styles.reviewHint}>
          {t(lang, 'planAutoReview')}
        </span>
      ) : steps.noReview ? (
        <span title={t(lang, 'planNoReviewTip')} className={styles.reviewHint}>
          {t(lang, 'planNoReview')}
        </span>
      ) : null}
    </>
  );

  return (
    <section
      className={[isMobile ? styles.mobileCard : styles.card, className].filter(Boolean).join(' ')}
      data-testid={tid('steps-card')}
    >
      {collapsible ? (
        <button
          type="button"
          className={styles.headerBtn}
          aria-expanded={cardExpanded}
          onClick={() => setCardExpanded((prev) => !prev)}
        >
          {headerInner}
        </button>
      ) : (
        <div className={styles.header}>{headerInner}</div>
      )}

      {!isMobile && (
        <div className={styles.barTrack} aria-hidden="true">
          {steps.steps.map((s) => (
            <span
              key={s.index}
              className={[
                styles.barSeg,
                s.state === 'done'
                  ? styles.segDone
                  : s.state === 'doing'
                    ? styles.segDoing
                    : styles.segTodo,
              ].join(' ')}
            />
          ))}
        </div>
      )}

      {cardExpanded && (
        <div className={isMobile ? styles.mobileList : styles.list}>
          {steps.steps.map((step) => {
            const hasSubsteps = Boolean(step.substeps && step.substeps.length > 0);
            const isSubstepsOpen = !isSubstepCollapsed(step.index);
            const stepJustDone = Boolean(justCompletedSteps[`s:${step.index}`]);

            if (isMobile) {
              const stepRowContent = (
                <>
                  {step.state === 'done' ? (
                    <span
                      data-testid={tid(`step-done-${step.index}`)}
                      data-just-completed={stepJustDone ? 'true' : 'false'}
                      className={[styles.mobileIconBox, stepJustDone ? 'm-step-done-pop' : '']
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <CheckCircle2 size={15} className={styles.mobileIconDone} />
                    </span>
                  ) : step.state === 'doing' ? (
                    <StepDoingOrbitalIcon testId={tid(`step-doing-${step.index}`)} />
                  ) : (
                    <span className={styles.mobileIconBox}>
                      <Circle size={15} className={styles.mobileIconTodo} />
                    </span>
                  )}

                  <span
                    className={[
                      styles.mobileStepText,
                      step.state === 'done'
                        ? styles.mobileStepTextDone
                        : step.state === 'doing'
                          ? styles.mobileStepTextActive
                          : styles.mobileStepTextTodo,
                    ].join(' ')}
                  >
                    {step.text}
                  </span>

                  {hasSubsteps && allowSubstepToggle ? (
                    <ChevronDown
                      size={14}
                      aria-hidden="true"
                      className={[styles.chevron, !isSubstepsOpen ? styles.chevronClosed : '']
                        .filter(Boolean)
                        .join(' ')}
                    />
                  ) : null}
                </>
              );

              return (
                <div key={step.index} className={styles.stepItem}>
                  {hasSubsteps && allowSubstepToggle ? (
                    <button
                      type="button"
                      data-testid={tid(`step-toggle-${step.index}`)}
                      aria-expanded={isSubstepsOpen}
                      className={`${styles.stepRowMobile} m-press-row`}
                      onClick={() => toggleSubstep(step.index)}
                    >
                      {stepRowContent}
                    </button>
                  ) : (
                    <div className={styles.stepRowMobile}>{stepRowContent}</div>
                  )}

                  {hasSubsteps && step.substeps && (
                    <div
                      data-testid={tid(`substeps-list-${step.index}`)}
                      data-open={isSubstepsOpen ? 'true' : 'false'}
                      className="m-substeps-collapse"
                      aria-hidden={!isSubstepsOpen}
                    >
                      <div className="m-substeps-collapse-inner">
                        <div className={styles.substepsMobileInner}>
                          {step.substeps.map((sub) => {
                            const subJustDone = Boolean(
                              justCompletedSteps[`sub:${step.index}:${sub.index}`],
                            );
                            return (
                              <div
                                key={sub.index}
                                className={[
                                  styles.substepMobileRow,
                                  sub.state === 'done'
                                    ? styles.substepMobileDone
                                    : sub.state === 'doing'
                                      ? styles.substepMobileDoing
                                      : styles.substepMobileTodo,
                                ].join(' ')}
                              >
                                {sub.state === 'done' ? (
                                  <span
                                    data-testid={tid(`substep-done-${step.index}-${sub.index}`)}
                                    data-just-completed={subJustDone ? 'true' : 'false'}
                                    className={[
                                      styles.substepMobileGlyph,
                                      styles.substepMobileGlyphDone,
                                      subJustDone ? 'm-step-done-pop' : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' ')}
                                  >
                                    ✓
                                  </span>
                                ) : sub.state === 'doing' ? (
                                  <span
                                    data-testid={tid(`substep-doing-${step.index}-${sub.index}`)}
                                    data-step-motion="doing"
                                    className={`${styles.substepMobileGlyph} ${styles.substepMobileGlyphDoing} m-substep-doing-glyph`}
                                  >
                                    ▸
                                  </span>
                                ) : (
                                  <span
                                    className={`${styles.substepMobileGlyph} ${styles.substepMobileGlyphTodo}`}
                                  >
                                    ·
                                  </span>
                                )}
                                <span className={styles.substepText}>{sub.text}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            }

            // Desktop checklist row
            const desktopRowInner = (
              <>
                {step.state === 'done' ? (
                  <CheckCircle2 size={14} className={styles.iconDone} />
                ) : step.state === 'doing' ? (
                  <Loader2 size={14} className={`${styles.iconDoing} spinner`} />
                ) : (
                  <Circle size={14} className={styles.iconTodo} />
                )}
                <div className={styles.stepBody}>
                  <span
                    className={
                      step.state === 'done'
                        ? styles.stepTextDone
                        : step.state === 'doing'
                          ? styles.stepTextDoing
                          : styles.stepTextTodo
                    }
                  >
                    {step.text}
                  </span>
                  {step.round > 1 ? (
                    <span className={styles.roundBadge}>{t(lang, 'planRound', step.round)}</span>
                  ) : null}
                  {step.commit ? (
                    <span className={`${styles.commitSha} font-mono`}>
                      {step.commit.slice(0, 7)}
                    </span>
                  ) : null}
                </div>
                {hasSubsteps && allowSubstepToggle ? (
                  <ChevronDown
                    size={13}
                    aria-hidden="true"
                    className={[styles.chevron, !isSubstepsOpen ? styles.chevronClosed : '']
                      .filter(Boolean)
                      .join(' ')}
                  />
                ) : null}
              </>
            );

            return (
              <div key={step.index} className={styles.stepItem}>
                {hasSubsteps && allowSubstepToggle ? (
                  <button
                    type="button"
                    data-testid={tid(`step-toggle-${step.index}`)}
                    aria-expanded={isSubstepsOpen}
                    className={styles.stepRowBtn}
                    onClick={() => toggleSubstep(step.index)}
                  >
                    {desktopRowInner}
                  </button>
                ) : (
                  <div className={styles.stepRow}>{desktopRowInner}</div>
                )}

                {hasSubsteps && step.substeps && (!allowSubstepToggle || isSubstepsOpen) && (
                  <div className={styles.substepsDesktop}>
                    {step.substeps.map((sub) => (
                      <div
                        key={sub.index}
                        className={[
                          styles.substepDesktopRow,
                          sub.state === 'done' ? styles.substepDesktopDone : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <span>{sub.state === 'done' ? '✓' : sub.state === 'doing' ? '▸' : '·'}</span>
                        <span>{sub.text}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
