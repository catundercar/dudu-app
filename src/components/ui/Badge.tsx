import React from 'react';
import styles from './Badge.module.css';

export type BadgeVariant =
  | 'neutral'
  | 'muted'
  | 'tonal'
  | 'accent'
  | 'working'
  | 'blocked'
  | 'done'
  | 'danger';

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
  size?: 'xs' | 'sm';
  mono?: boolean;
  pill?: boolean;
}

export const Badge: React.FC<BadgeProps> = ({
  variant = 'neutral',
  size = 'sm',
  mono = false,
  pill = false,
  className = '',
  children,
  ...rest
}) => {
  const classes = [
    styles.badge,
    styles[`variant-${variant}`],
    styles[`size-${size}`],
    mono ? styles.mono : '',
    pill ? styles.pill : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} data-badge-variant={variant} {...rest}>
      {children}
    </span>
  );
};
