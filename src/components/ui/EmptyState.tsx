import React from 'react';
import styles from './EmptyState.module.css';

export interface EmptyStateProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  icon,
  title,
  description,
  action,
  compact = false,
  className = '',
  ...rest
}) => (
  <div
    className={[styles.root, compact ? styles.compact : '', className]
      .filter(Boolean)
      .join(' ')}
    {...rest}
  >
    {icon ? <div className={styles.icon}>{icon}</div> : null}
    <div className={styles.title}>{title}</div>
    {description ? <p className={styles.description}>{description}</p> : null}
    {action ? <div className={styles.action}>{action}</div> : null}
  </div>
);
