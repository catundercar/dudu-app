import React, { useEffect } from 'react';
import { X } from 'lucide-react';
import { IconButton } from './Button';
import { useOverlayBlocker } from './OverlayRegistry';
import styles from './ModalShell.module.css';

export interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  footer?: React.ReactNode;
  variant?: 'modal' | 'sheet';
  maxWidth?: number;
  closeLabel?: string;
  closeOnBackdrop?: boolean;
  closeOnEsc?: boolean;
  testId?: string;
  className?: string;
  children: React.ReactNode;
}

export const ModalShell: React.FC<ModalShellProps> = ({
  open,
  onClose,
  title,
  subtitle,
  footer,
  variant = 'modal',
  maxWidth = 480,
  closeLabel = 'Close',
  closeOnBackdrop = true,
  closeOnEsc = true,
  testId,
  className = '',
  children,
}) => {
  useOverlayBlocker(open, 'modal-shell');

  useEffect(() => {
    if (!open || !closeOnEsc) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, closeOnEsc, onClose]);

  if (!open) return null;

  return (
    <div
      className={['no-drag', styles.backdrop, variant === 'sheet' ? styles.backdropSheet : '']
        .filter(Boolean)
        .join(' ')}
      onClick={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-testid={testId}
        className={[
          'no-drag',
          styles.dialog,
          variant === 'sheet' ? styles.sheet : '',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        style={variant === 'modal' ? { maxWidth } : undefined}
      >
        {(title || subtitle) && (
          <div className={styles.header}>
            <div className={styles.titleWrap}>
              {title ? <h2 className={styles.title}>{title}</h2> : null}
              {subtitle ? <p className={styles.subtitle}>{subtitle}</p> : null}
            </div>
            <IconButton
              icon={<X size={14} />}
              label={closeLabel}
              size="sm"
              variant="ghost"
              onClick={onClose}
            />
          </div>
        )}
        <div className={styles.body}>{children}</div>
        {footer ? <div className={styles.footer}>{footer}</div> : null}
      </div>
    </div>
  );
};
