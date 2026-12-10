import React, { useCallback, useEffect, useId, useRef } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { readMobileKeyboardMetrics } from './useMobileKeyboard';

/**
 * Standard iOS keyboard dismissal duration (~250ms) plus compositor margin.
 * Kept well below WebKit's `maxIntervalForUserGestureForwarding` (1000ms) in a single
 * non-nested `setTimeout` (`nestingLevel === 1`) so WKWebView preserves user activation
 * while waiting for `unobscuredContentRect` and the composer's `+` button to settle at the bottom.
 */
export const IOS_KEYBOARD_SETTLE_DELAY_MS = 320;

export interface MobileAttachButtonProps {
  onSelectFiles: (files: File[]) => void | Promise<void>;
  ariaLabel: string;
  accept?: string;
  multiple?: boolean;
  disabled?: boolean;
  busy?: boolean;
  size?: number;
  iconSize?: number;
  loaderSize?: number;
  isKeyboardOpen?: boolean;
  inputToBlurRef?: React.RefObject<HTMLElement | null>;
  buttonTestId?: string;
  inputTestId?: string;
  className?: string;
  title?: string;
  icon?: React.ReactNode;
  busyIcon?: React.ReactNode;
  style?: React.CSSProperties;
  onMouseEnter?: React.MouseEventHandler<HTMLLabelElement>;
  onMouseLeave?: React.MouseEventHandler<HTMLLabelElement>;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'file',
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'hidden',
  'range',
  'color',
  'image',
]);

function isEditableTextElement(el: EventTarget | null | undefined): el is HTMLElement {
  if (!el || typeof (el as HTMLElement).tagName !== 'string') return false;
  const htmlEl = el as HTMLElement;
  const tag = htmlEl.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = ((htmlEl as HTMLInputElement).type || 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return Boolean(htmlEl.isContentEditable);
}

function isViewportKeyboardOpen(): boolean {
  return readMobileKeyboardMetrics().isOpen;
}

function blurFocusedTextInput(explicitRef?: React.RefObject<HTMLElement | null>): void {
  const explicit = explicitRef?.current ?? null;
  if (isEditableTextElement(explicit)) {
    try {
      explicit.blur();
    } catch {
      /* ignore */
    }
  }
  if (typeof document === 'undefined') return;
  const active = document.activeElement as HTMLElement | null;
  if (!active || active === explicit) return;
  if (isEditableTextElement(active)) {
    try {
      active.blur();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Asks the native iOS WKWebView host (`main.mm` `duduNativeUi`) to run `[webView endEditing:YES]`.
 *
 * When a Chinese/Japanese IME has uncommitted marked text (`composition` active), JS `textarea.blur()`
 * alone can be overridden by WebKit's async UIProcess IME commit IPC which re-focuses `<textarea>`
 * and keeps the soft keyboard open until `fileInput.click()` fires — stranding the native upload
 * menu mid-screen once the keyboard finally dismisses. Calling `endEditing:YES` on UIProcess commits
 * marked text cleanly (zero text loss) and resigns `WKContentView` first responder immediately.
 */
function postNativeDismissKeyboard(): void {
  if (typeof window === 'undefined') return;
  try {
    const webkit = (
      window as unknown as {
        webkit?: {
          messageHandlers?: {
            duduNativeUi?: { postMessage?: (msg: unknown) => void };
          };
        };
      }
    ).webkit;
    webkit?.messageHandlers?.duduNativeUi?.postMessage?.({ action: 'dismissKeyboard' });
  } catch {
    /* ignore */
  }
}

/**
 * Unified iOS WKWebView-safe `+` attachment button:
 * 1. Anchors `<input type="file">` directly inside the `+` trigger (`position: absolute; inset: 0;
 *    width: 100%; height: 100%; opacity: 0`) so WebKit `WKFileUploadPanel` always receives the exact
 *    on-screen button bounding rect (`elementRectInMainFrameViewCoordinates`) instead of falling back
 *    to stale off-screen coordinates or `display: none`.
 * 2. Prevents `pointerdown` / `mousedown` default blur so the composer never shifts out from under
 *    the user's finger mid-tap.
 * 3. When the iOS soft keyboard is open (`isKeyboardOpen`) or an IME composition is active:
 *    - Prevents immediate picker presentation at mid-screen keyboard-up coordinates.
 *    - Commits & dismisses the keyboard via both DOM `blur()` and native `[webView endEditing:YES]`,
 *      plus a short-lived capture-phase `compositionend` / `focusin` re-blur guard so WebKit's async
 *      IME commit never bounces focus back to `<textarea>` before the picker opens (also covers pure
 *      Mobile Safari without native handlers).
 *    - Invokes `fileInput.click()` in a single non-nested timer (`320ms`, `nestingLevel === 1`) so
 *      WKWebView preserves `UserGestureToken` while opening the menu flush above the settled `+` button.
 */
export const MobileAttachButton: React.FC<MobileAttachButtonProps> = ({
  onSelectFiles,
  ariaLabel,
  accept,
  multiple = true,
  disabled = false,
  busy = false,
  size = 34,
  iconSize = 17,
  loaderSize = 15,
  isKeyboardOpen = false,
  inputToBlurRef,
  buttonTestId,
  inputTestId,
  className = 'mobile-composer-action',
  title,
  icon,
  busyIcon,
  style,
  onMouseEnter,
  onMouseLeave,
}) => {
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const deferredOpenTimerRef = useRef<number | null>(null);
  const removeFocusGuardRef = useRef<(() => void) | null>(null);
  const isComposingRef = useRef<boolean>(false);
  const isDisabled = disabled || busy;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onCompositionStart = (ev: Event) => {
      if (isEditableTextElement(ev.target)) {
        isComposingRef.current = true;
      }
    };
    const onCompositionEnd = () => {
      isComposingRef.current = false;
    };
    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    return () => {
      document.removeEventListener('compositionstart', onCompositionStart, true);
      document.removeEventListener('compositionend', onCompositionEnd, true);
    };
  }, []);

  const clearFocusGuard = useCallback(() => {
    if (removeFocusGuardRef.current) {
      removeFocusGuardRef.current();
      removeFocusGuardRef.current = null;
    }
  }, []);

  const clearDeferredOpen = useCallback(() => {
    clearFocusGuard();
    if (deferredOpenTimerRef.current !== null) {
      window.clearTimeout(deferredOpenTimerRef.current);
      deferredOpenTimerRef.current = null;
    }
  }, [clearFocusGuard]);

  useEffect(() => clearDeferredOpen, [clearDeferredOpen]);

  const installImeFocusBounceGuard = useCallback(() => {
    clearFocusGuard();
    if (typeof document === 'undefined') return;
    const suppressBounce = (ev: Event) => {
      const target = ev.target;
      if (target === fileInputRef.current) return;
      if (!isEditableTextElement(target) && !isEditableTextElement(document.activeElement)) {
        return;
      }
      blurFocusedTextInput(inputToBlurRef);
      postNativeDismissKeyboard();
    };
    document.addEventListener('compositionend', suppressBounce, true);
    document.addEventListener('focusin', suppressBounce, true);
    removeFocusGuardRef.current = () => {
      document.removeEventListener('compositionend', suppressBounce, true);
      document.removeEventListener('focusin', suppressBounce, true);
    };
  }, [clearFocusGuard, inputToBlurRef]);

  const handleLabelClick = useCallback(
    (e: React.MouseEvent<HTMLLabelElement>) => {
      // Ignore the synthetic click event bubbling back up from the nested `<input type="file">`
      if (e.target === fileInputRef.current) {
        return;
      }
      if (isDisabled) {
        e.preventDefault();
        return;
      }

      const keyboardActive = isKeyboardOpen || isViewportKeyboardOpen() || isComposingRef.current;
      if (keyboardActive) {
        e.preventDefault();
        clearDeferredOpen();
        installImeFocusBounceGuard();
        blurFocusedTextInput(inputToBlurRef);
        postNativeDismissKeyboard();
        deferredOpenTimerRef.current = window.setTimeout(() => {
          deferredOpenTimerRef.current = null;
          clearFocusGuard();
          if (
            !readMobileKeyboardMetrics().isOpen &&
            typeof window !== 'undefined' &&
            window.scrollY !== 0 &&
            typeof window.scrollTo === 'function'
          ) {
            try {
              window.scrollTo(0, 0);
            } catch {
              /* ignore */
            }
          }
          fileInputRef.current?.click();
        }, IOS_KEYBOARD_SETTLE_DELAY_MS);
      }
    },
    [
      isDisabled,
      isKeyboardOpen,
      inputToBlurRef,
      clearDeferredOpen,
      clearFocusGuard,
      installImeFocusBounceGuard,
    ],
  );

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (!files.length) return;
      void onSelectFiles(files);
    },
    [onSelectFiles],
  );

  return (
    <label
      htmlFor={fileInputId}
      role="button"
      data-testid={buttonTestId}
      className={className}
      title={title}
      aria-label={ariaLabel}
      aria-disabled={isDisabled || undefined}
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={handleLabelClick}
      style={{
        width: size,
        height: size,
        borderRadius: 'var(--radius-pill)',
        backgroundColor: 'var(--m-surface-2)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--m-ink-2)',
        flexShrink: 0,
        cursor: isDisabled ? 'default' : 'pointer',
        opacity: busy ? 0.65 : 1,
        touchAction: 'manipulation',
        userSelect: 'none',
        WebkitUserSelect: 'none',
        ...style,
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      <input
        id={fileInputId}
        ref={fileInputRef}
        data-testid={inputTestId}
        type="file"
        multiple={multiple}
        disabled={isDisabled}
        accept={accept}
        onChange={handleFileChange}
        tabIndex={-1}
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          opacity: 0,
          margin: 0,
          padding: 0,
          border: 0,
          pointerEvents: 'none',
        }}
      />
      {busy
        ? (busyIcon ?? <Loader2 size={loaderSize} className="spinner" />)
        : (icon ?? <Plus size={iconSize} />)}
    </label>
  );
};

export default MobileAttachButton;
