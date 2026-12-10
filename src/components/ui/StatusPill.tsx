import React from 'react';
import { getStatusMeta } from '../../shared/tokens/status.js';
import type { StatusMeta } from '../../shared/types/index.d.ts';
import type { Lang } from '../../domain/i18n';
import styles from './StatusPill.module.css';

export interface StatusDotProps extends React.HTMLAttributes<HTMLSpanElement> {
  status?: string | null;
  meta?: StatusMeta;
  size?: number;
  pulse?: boolean;
}

export const StatusDot: React.FC<StatusDotProps> = ({
  status,
  meta: metaOverride,
  size = 6,
  pulse: pulseOverride,
  className = '',
  style,
  ...rest
}) => {
  const meta = (metaOverride ?? getStatusMeta(status)) as StatusMeta;
  const shouldPulse = pulseOverride !== undefined ? pulseOverride : Boolean(meta.pulse);
  const fgVar = `var(--status-${meta.key}-fg, var(--${meta.colorRole}))`;

  const dotStyle = {
    '--status-dot-fg': fgVar,
    ...style,
  } as React.CSSProperties;

  const glyphSize = Math.max(size + 3, 9);

  return (
    <span
      className={[styles.dotWrap, shouldPulse ? styles.pulse : '', className]
        .filter(Boolean)
        .join(' ')}
      style={dotStyle}
      data-status={meta.key}
      data-color-role={meta.colorRole}
      data-dot={meta.dot}
      data-pulse={shouldPulse ? 'true' : 'false'}
      aria-hidden="true"
      {...rest}
    >
      {meta.dot === 'check' ? (
        <svg
          width={glyphSize}
          height={glyphSize}
          viewBox="0 0 12 12"
          fill="none"
          className={styles.dotGlyph}
        >
          <path
            d="M2.5 6.3L4.9 8.7L9.5 3.6"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : meta.dot === 'pause' ? (
        <svg
          width={glyphSize}
          height={glyphSize}
          viewBox="0 0 12 12"
          fill="none"
          className={styles.dotGlyph}
        >
          <rect x="3" y="2.5" width="2" height="7" rx="0.8" fill="currentColor" />
          <rect x="7" y="2.5" width="2" height="7" rx="0.8" fill="currentColor" />
        </svg>
      ) : meta.dot === 'dash' ? (
        <svg
          width={glyphSize}
          height={glyphSize}
          viewBox="0 0 12 12"
          fill="none"
          className={styles.dotGlyph}
        >
          <path
            d="M2.5 6H9.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      ) : meta.dot === 'ring' ? (
        <span className={styles.dotRing} style={{ width: size, height: size }} />
      ) : meta.dot === 'hollow' ? (
        <span className={styles.dotHollow} style={{ width: size, height: size }} />
      ) : (
        <span className={styles.dotSolid} style={{ width: size, height: size }} />
      )}
    </span>
  );
};

export interface StatusPillProps extends React.HTMLAttributes<HTMLSpanElement> {
  status?: string | null;
  meta?: StatusMeta;
  label?: string;
  lang?: Lang;
  size?: 'xs' | 'sm' | 'md';
  variant?: 'pill' | 'subtle' | 'mobile';
  showDot?: boolean;
  showBorder?: boolean;
}

export const StatusPill: React.FC<StatusPillProps> = ({
  status,
  meta: metaOverride,
  label,
  lang = 'en',
  size = 'sm',
  variant = 'pill',
  showDot = true,
  showBorder = false,
  className = '',
  style,
  children,
  ...rest
}) => {
  const meta = (metaOverride ?? getStatusMeta(status)) as StatusMeta;
  const resolvedLabel =
    label !== undefined ? label : lang === 'zh' ? meta.labels.zh : meta.labels.en;

  const pillVars = {
    '--status-pill-fg': `var(--status-${meta.key}-fg, var(--${meta.colorRole}))`,
    '--status-pill-bg': `var(--status-${meta.key}-bg)`,
    '--status-pill-border': `var(--status-${meta.key}-border)`,
    ...style,
  } as React.CSSProperties;

  const classes = [
    styles.pill,
    styles[`size-${size}`],
    variant !== 'pill' ? styles[`variant-${variant}`] : '',
    !showBorder && variant === 'pill' ? styles.noBorder : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={classes}
      style={pillVars}
      data-status={meta.key}
      data-color-role={meta.colorRole}
      data-dot={meta.dot}
      data-pulse={meta.pulse ? 'true' : 'false'}
      data-icon={meta.icon}
      data-label-key={meta.labelKey}
      {...rest}
    >
      {showDot ? <StatusDot meta={meta} size={size === 'xs' ? 5 : 6} /> : null}
      <span>{children ?? resolvedLabel}</span>
    </span>
  );
};
