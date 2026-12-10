import React from 'react';
import styles from './Divider.module.css';

export interface DividerProps extends React.HTMLAttributes<HTMLDivElement> {
  orientation?: 'horizontal' | 'vertical';
  strong?: boolean;
  label?: React.ReactNode;
}

export const Divider: React.FC<DividerProps> = ({
  orientation = 'horizontal',
  strong = false,
  label,
  className = '',
  ...rest
}) => {
  if (orientation === 'vertical') {
    return (
      <div
        role="separator"
        aria-orientation="vertical"
        className={[styles.vertical, strong ? styles.verticalStrong : '', className]
          .filter(Boolean)
          .join(' ')}
        {...rest}
      />
    );
  }

  if (label) {
    return (
      <div
        role="separator"
        aria-orientation="horizontal"
        className={[styles.labeled, className].filter(Boolean).join(' ')}
        {...rest}
      >
        <span className={[styles.line, strong ? styles.lineStrong : ''].filter(Boolean).join(' ')} />
        <span>{label}</span>
        <span className={[styles.line, strong ? styles.lineStrong : ''].filter(Boolean).join(' ')} />
      </div>
    );
  }

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      className={[styles.horizontal, strong ? styles.horizontalStrong : '', className]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    />
  );
};
