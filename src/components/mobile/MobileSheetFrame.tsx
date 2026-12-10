import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useMobileKeyboard } from './useMobileKeyboard';

export type MobileSheetVariant = 'docked' | 'floating' | 'dialog';

export interface MobileSheetFrameProps {
  open: boolean;
  onClose: () => void;
  variant?: MobileSheetVariant;
  zIndex?: number;
  /** Height for docked sheets (e.g. `'72dvh'`, `'65dvh'`). */
  height?: string | number;
  /** Max height for floating / dialog sheets (e.g. `'65dvh'`). */
  maxHeight?: string | number;
  /** Max width for dialog / centered floating cards. */
  maxWidth?: string | number;
  /** Padding inside the sheet surface. */
  padding?: string | number;
  /** Background CSS token for the surface (defaults to `'var(--m-surface)'`). */
  backgroundColor?: string;
  /** Optional portal container (falls back to inline render when null/undefined). */
  portalContainer?: HTMLElement | null;
  /** When true, applies `useMobileKeyboard` inset avoidance so inputs stay above the soft keyboard. */
  keyboardAware?: boolean;
  /** When false, tapping the backdrop or pressing Escape will not dismiss the sheet. Default `true`. */
  dismissible?: boolean;
  /** Optional standard header rendered at the top of the sheet. */
  header?: {
    icon?: React.ReactNode;
    title: React.ReactNode;
    subtitle?: React.ReactNode;
    leadingAction?: React.ReactNode;
    trailingAction?: React.ReactNode;
    closeAriaLabel?: string;
    showCloseButton?: boolean;
  };
  /** `data-testid` on the outer fixed overlay root. */
  testId?: string;
  /** `data-testid` on the backdrop element. */
  backdropTestId?: string;
  /** `data-testid` on the surface container element. */
  surfaceTestId?: string;
  /** Extra style overrides on the surface container. */
  surfaceStyle?: React.CSSProperties;
  /** Extra className on the surface container. */
  surfaceClassName?: string;
  children: React.ReactNode;
}

/**
 * Shared mobile bottom-sheet / floating-card / confirm-dialog frame.
 *
 * Centralizes:
 * - Portal mounting into `portalContainer` (avoiding ancestor `transform` clipping)
 * - Safe-area bottom inset handling & optional `useMobileKeyboard` avoidance
 * - Consistent backdrop scrim, enter animations, and Escape dismissal
 */
export const MobileSheetFrame: React.FC<MobileSheetFrameProps> = ({
  open,
  onClose,
  variant = 'floating',
  zIndex = 225,
  height,
  maxHeight,
  maxWidth,
  padding,
  backgroundColor = 'var(--m-surface)',
  portalContainer = null,
  keyboardAware = false,
  dismissible = true,
  header,
  testId,
  backdropTestId,
  surfaceTestId,
  surfaceStyle,
  surfaceClassName,
  children,
}) => {
  const keyboard = useMobileKeyboard(open && keyboardAware);

  useEffect(() => {
    if (!open || !dismissible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, dismissible, onClose]);

  if (!open) return null;

  const isDocked = variant === 'docked';
  const isDialog = variant === 'dialog';
  const kbActive = keyboardAware && keyboard.isOpen;

  const overlayStyle: React.CSSProperties = {
    position: 'fixed',
    left: 0,
    right: 0,
    top: keyboardAware ? keyboard.viewportTop : 0,
    bottom: keyboardAware ? keyboard.bottomOffset : 0,
    zIndex,
    display: 'flex',
    flexDirection: 'column',
    justifyContent: isDialog ? 'center' : 'flex-end',
    alignItems: isDialog ? 'center' : 'stretch',
    padding: isDialog ? 20 : 0,
  };

  const baseSurfaceStyle: React.CSSProperties = isDocked
    ? {
        position: 'relative',
        zIndex: 1,
        height: height ?? '70dvh',
        maxHeight: maxHeight ?? '88dvh',
        backgroundColor,
        borderRadius: 'var(--radius-sheet-lg) var(--radius-sheet-lg) 0 0',
        borderTop: '1px solid var(--m-line-strong)',
        boxShadow: 'var(--shadow-sheet)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        paddingBottom: kbActive ? 8 : 'var(--mobile-safe-bottom, env(safe-area-inset-bottom))',
      }
    : isDialog
      ? {
          position: 'relative',
          zIndex: 1,
          width: '100%',
          maxWidth: maxWidth ?? 340,
          borderRadius: 'var(--radius-bubble)',
          backgroundColor,
          border: '1px solid var(--m-line-strong)',
          boxShadow: 'var(--shadow-modal)',
          padding: padding ?? '18px 16px 14px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }
      : {
          position: 'relative',
          zIndex: 1,
          width: maxWidth ? '100%' : 'auto',
          maxWidth,
          margin: kbActive
            ? '0 10px 10px'
            : '0 10px calc(12px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
          borderRadius: 'var(--radius-sheet-lg)',
          backgroundColor,
          border: '1px solid var(--m-line-strong)',
          boxShadow: 'var(--shadow-modal)',
          padding: padding ?? 10,
          maxHeight: maxHeight ?? '80dvh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          alignSelf: maxWidth ? 'center' : undefined,
        };

  const node = (
    <div data-testid={testId} style={overlayStyle}>
      <div
        data-testid={backdropTestId}
        className={isDialog ? undefined : 'm-scrim--entering'}
        onClick={() => {
          if (dismissible) onClose();
        }}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundColor: 'var(--m-scrim)',
        }}
      />
      <div
        data-testid={surfaceTestId}
        className={
          [isDialog ? '' : 'm-sheet--entering', surfaceClassName || ''].filter(Boolean).join(' ') ||
          undefined
        }
        style={{
          ...baseSurfaceStyle,
          ...surfaceStyle,
        }}
      >
        {header ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: isDocked ? '12px 16px' : '4px 4px 10px',
              borderBottom: '1px solid var(--m-line)',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
              {header.leadingAction}
              {header.icon}
              <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
                <span
                  style={{
                    fontSize: 15,
                    fontWeight: 650,
                    color: 'var(--m-ink)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {header.title}
                </span>
                {header.subtitle ? (
                  <span
                    style={{
                      fontSize: 11.5,
                      color: 'var(--m-ink-3)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {header.subtitle}
                  </span>
                ) : null}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {header.trailingAction}
              {header.showCloseButton !== false ? (
                <button
                  type="button"
                  disabled={!dismissible}
                  onClick={onClose}
                  aria-label={header.closeAriaLabel ?? 'Close'}
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--m-surface-2)',
                    color: 'var(--m-ink-2)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <X size={15} />
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );

  return portalContainer ? createPortal(node, portalContainer) : node;
};

export default MobileSheetFrame;
