import React from 'react';
import { Search, X } from 'lucide-react';
import styles from './Input.module.css';

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: 'sm' | 'md';
  leftSlot?: React.ReactNode;
  rightSlot?: React.ReactNode;
  error?: boolean;
  containerClassName?: string;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  (
    {
      size = 'sm',
      leftSlot,
      rightSlot,
      error = false,
      disabled,
      containerClassName = '',
      className = '',
      ...rest
    },
    ref,
  ) => {
    const wrapClasses = [
      styles.field,
      styles[`size-${size}`],
      error ? styles.fieldError : '',
      disabled ? styles.fieldDisabled : '',
      containerClassName,
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <div className={wrapClasses}>
        {leftSlot ? <span className={styles.slot}>{leftSlot}</span> : null}
        <input
          ref={ref}
          disabled={disabled}
          className={[styles.input, className].filter(Boolean).join(' ')}
          {...rest}
        />
        {rightSlot ? <span className={styles.slot}>{rightSlot}</span> : null}
      </div>
    );
  },
);

Input.displayName = 'Input';

export interface SearchInputProps extends Omit<InputProps, 'leftSlot' | 'rightSlot' | 'type'> {
  onClear?: () => void;
  clearLabel?: string;
}

export const SearchInput = React.forwardRef<HTMLInputElement, SearchInputProps>(
  ({ value, onClear, clearLabel = 'Clear', ...rest }, ref) => {
    const hasValue = typeof value === 'string' && value.length > 0;
    return (
      <Input
        ref={ref}
        type="text"
        value={value}
        leftSlot={<Search size={13} aria-hidden="true" />}
        rightSlot={
          hasValue && onClear ? (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={onClear}
              aria-label={clearLabel}
              title={clearLabel}
            >
              <X size={12} />
            </button>
          ) : null
        }
        {...rest}
      />
    );
  },
);

SearchInput.displayName = 'SearchInput';

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  error?: boolean;
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ error = false, className = '', ...rest }, ref) => (
    <textarea
      ref={ref}
      className={[styles.textarea, error ? styles.fieldError : '', className]
        .filter(Boolean)
        .join(' ')}
      {...rest}
    />
  ),
);

Textarea.displayName = 'Textarea';
