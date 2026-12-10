import React, { useCallback, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import {
  isThreadSectionExpanded,
  readThreadSectionPrefs,
  setThreadSectionPref,
  toggleThreadSectionPref,
  type ThreadSectionExpandedMap,
} from '../../domain';
import styles from './CollapsibleGroupHeader.module.css';

export type CollapsibleGroupHeaderVariant = 'threads' | 'board' | 'mobile';

export interface CollapsibleGroupHeaderProps {
  /** Group title label (e.g. "进行中", "Helper 助手", "已归档"). */
  title: string;
  /** Optional item count displayed alongside or at the end of the header. */
  count?: number | string;
  /** CSS color token for the count text (e.g. `var(--working)`). */
  countColor?: string;
  /** Optional `data-testid` on the count element. */
  countTestId?: string;
  /** Where to place the count: inline right after title, or pushed to the trailing edge. */
  countAlign?: 'inline' | 'end';
  /** Optional leading icon rendered between the chevron and title. */
  icon?: React.ReactNode;
  /** Optional muted single-line preview text (e.g. collapsed ended task title). */
  preview?: string;
  /** Optional trailing interactive element rendered as a sibling (never nested inside `<button>`). */
  trailingAction?: React.ReactNode;
  /** Whether this group is currently expanded. */
  expanded: boolean;
  /** Called when the user clicks the header button to toggle expand/collapse. */
  onToggle: () => void;
  /** Visual surface variant matching desktop Threads, desktop Board, or mobile Workbench. */
  variant?: CollapsibleGroupHeaderVariant;
  /** Emphasize blocked/attention tone on the header label. */
  tone?: 'default' | 'blocked';
  /** Optional `data-testid` placed directly on the toggle `<button>`. */
  testId?: string;
  /** Optional custom className on the outer container or button. */
  className?: string;
}

export function CollapsibleGroupHeader({
  title,
  count,
  countColor,
  countTestId,
  countAlign,
  icon,
  preview,
  trailingAction,
  expanded,
  onToggle,
  variant = 'threads',
  tone = 'default',
  testId,
  className,
}: CollapsibleGroupHeaderProps) {
  const effectiveCountAlign =
    countAlign ?? (variant === 'mobile' && !trailingAction ? 'end' : 'inline');
  const chevronSize = variant === 'mobile' ? 13 : variant === 'board' ? 11.5 : 12;

  const buttonClass = [
    styles.button,
    styles[`variant-${variant}`],
    tone === 'blocked' ? styles.toneBlocked : '',
    trailingAction ? styles.buttonInRow : '',
    !trailingAction && className ? className : '',
  ]
    .filter(Boolean)
    .join(' ');

  const buttonEl = (
    <button
      type="button"
      aria-expanded={expanded}
      data-testid={testId}
      onClick={onToggle}
      className={buttonClass}
    >
      <span
        aria-hidden="true"
        className={`${styles.chevron} ${expanded ? styles.chevronExpanded : ''}`}
      >
        <ChevronRight size={chevronSize} />
      </span>

      {icon ? (
        <span aria-hidden="true" className={styles.icon}>
          {icon}
        </span>
      ) : null}

      <span className={styles.title}>{title}</span>

      {count !== undefined && count !== null && (
        <span
          data-testid={countTestId}
          className={`${styles.count} tabular-nums ${
            effectiveCountAlign === 'end' ? styles.countEnd : ''
          }`}
          style={countColor ? { color: countColor } : undefined}
        >
          {count}
        </span>
      )}

      {preview ? <span className={styles.preview}>{preview}</span> : null}
    </button>
  );

  if (!trailingAction) {
    return buttonEl;
  }

  return (
    <div className={[styles.rowWithAction, className].filter(Boolean).join(' ')}>
      {buttonEl}
      <div className={styles.trailingAction}>{trailingAction}</div>
    </div>
  );
}

/**
 * Shared React hook for reading and persisting thread section collapse state in `localStorage`.
 * Keys are persisted globally by group key so switching projects or refreshing preserves preferences.
 */
export function useThreadSectionPrefs() {
  const [prefs, setPrefs] = useState<ThreadSectionExpandedMap>(() => readThreadSectionPrefs());
  const prefsRef = useRef<ThreadSectionExpandedMap>(prefs);
  prefsRef.current = prefs;

  const isExpanded = useCallback(
    (sectionKey: string, defaultExpanded: boolean): boolean =>
      isThreadSectionExpanded(prefs, sectionKey, defaultExpanded),
    [prefs],
  );

  const toggle = useCallback(
    (sectionKey: string, defaultExpanded: boolean): boolean => {
      const next = toggleThreadSectionPref(prefsRef.current, sectionKey, defaultExpanded);
      prefsRef.current = next;
      setPrefs(next);
      return Boolean(next[sectionKey]);
    },
    [],
  );

  const setExpanded = useCallback((sectionKey: string, expanded: boolean): void => {
    const next = setThreadSectionPref(prefsRef.current, sectionKey, expanded);
    if (next === prefsRef.current) return;
    prefsRef.current = next;
    setPrefs(next);
  }, []);

  return { prefs, isExpanded, toggle, setExpanded };
}
