import React from 'react';
import { type Lang, type ParsedTaskDeps, t } from '../../domain';
import styles from './DepsCard.module.css';

export interface DepsCardProps {
  deps: ParsedTaskDeps | null | undefined;
  lang?: Lang;
  mode?: 'card' | 'inline';
  maxInlineItems?: number;
  variant?: 'desktop' | 'mobile';
  onJumpToTask?: (taskId: string) => void;
  className?: string;
}

export const DepsCard: React.FC<DepsCardProps> = ({
  deps,
  lang = 'en',
  mode = 'card',
  maxInlineItems = 2,
  variant = 'desktop',
  onJumpToTask,
  className = '',
}) => {
  if (!deps || deps.items.length === 0) return null;

  if (mode === 'inline') {
    const waitingDeps = deps.items.filter((d) => !d.isMet);
    if (waitingDeps.length === 0) return null;
    return (
      <>
        {waitingDeps.slice(0, maxInlineItems).map((dep) => (
          <span
            key={dep.id}
            className={[
              styles.inlineChip,
              dep.isBroken ? styles.inlineChipBroken : '',
              className,
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {t(lang, 'waitsDep', dep.number ? `#${dep.number}` : dep.id.slice(0, 12))}
          </span>
        ))}
      </>
    );
  }

  const isMobile = variant === 'mobile';

  return (
    <section
      className={[isMobile ? styles.mobileCard : styles.card, className].filter(Boolean).join(' ')}
      data-testid="deps-card"
    >
      <div className={styles.header}>
        <span>{t(lang, 'depsTitle')}</span>
        <span className="tabular-nums">{deps.ready ? t(lang, 'depsReady') : deps.progress}</span>
      </div>
      <div className={styles.chips}>
        {deps.items.map((dep) => {
          const canClick = Boolean(dep.clickable && onJumpToTask);
          return (
            <button
              key={dep.id}
              type="button"
              disabled={!canClick}
              onClick={() => canClick && onJumpToTask?.(dep.targetId)}
              title={canClick ? t(lang, 'depsJumpTip', dep.title) : dep.title}
              data-dep-state={dep.state}
              className={[
                styles.chip,
                dep.isBroken ? styles.chipBroken : dep.isMet ? styles.chipMet : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <span>{dep.isMet ? '✓' : dep.isBroken ? '!' : '⏳'}</span>
              {dep.number ? <span className="font-mono">#{dep.number}</span> : null}
              <span className={styles.chipTitle}>{dep.title}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
};
