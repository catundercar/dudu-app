import React from 'react';
import { AlertCircle } from 'lucide-react';
import { highlightSegments } from '../../domain';
import styles from './ApiErrorMessageCard.module.css';

export interface ApiErrorMessageCardProps {
  text: string;
  variant?: 'desktop' | 'compact' | 'mobile';
  highlightTerms?: string[];
  activeHighlight?: boolean;
  testId?: string;
}

export const ApiErrorMessageCard: React.FC<ApiErrorMessageCardProps> = ({
  text,
  variant = 'desktop',
  highlightTerms,
  activeHighlight = false,
  testId,
}) => {
  const display = String(text ?? '').trim();
  if (!display) return null;

  const iconSize = variant === 'mobile' ? 15 : variant === 'compact' ? 13.5 : 14;
  const markAttr = activeHighlight ? 'active' : 'match';
  const markClass = activeHighlight ? 'm-search-mark m-search-mark--active' : 'm-search-mark';

  return (
    <div
      data-testid={testId ?? 'api-error-message-card'}
      data-api-error-message="true"
      data-variant={variant}
      className={styles.card}
    >
      <AlertCircle size={iconSize} className={styles.icon} aria-hidden="true" />
      <div className={`${styles.text} selectable-text`}>
        {highlightTerms?.length
          ? highlightSegments(display, highlightTerms).map((seg, idx) =>
              seg.match ? (
                <mark key={idx} data-search-mark={markAttr} className={markClass}>
                  {seg.text}
                </mark>
              ) : (
                <React.Fragment key={idx}>{seg.text}</React.Fragment>
              ),
            )
          : display}
      </div>
    </div>
  );
};

export default ApiErrorMessageCard;
