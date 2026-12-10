import React from 'react';
import { Loader2 } from 'lucide-react';
import styles from './Button.module.css';

export type ButtonVariant = 'solid' | 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  active?: boolean;
  fullWidth?: boolean;
  pill?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = 'secondary',
      size = 'sm',
      loading = false,
      active = false,
      fullWidth = false,
      pill = false,
      leftIcon,
      rightIcon,
      disabled,
      type = 'button',
      className = '',
      children,
      ...rest
    },
    ref,
  ) => {
    const classes = [
      styles.button,
      styles[`variant-${variant}`],
      styles[`size-${size}`],
      active ? styles.active : '',
      fullWidth ? styles.fullWidth : '',
      pill ? styles.pill : '',
      className,
    ]
      .filter(Boolean)
      .join(' ');

    const spinnerSize = size === 'xs' ? 11 : size === 'sm' ? 12 : 14;

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        className={classes}
        data-variant={variant}
        data-size={size}
        {...rest}
      >
        {loading ? <Loader2 size={spinnerSize} className="spinner" aria-hidden="true" /> : leftIcon}
        {children}
        {!loading ? rightIcon : null}
      </button>
    );
  },
);

Button.displayName = 'Button';

export interface IconButtonProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  icon: React.ReactNode;
  label: string;
  variant?: Exclude<ButtonVariant, 'primary'>;
  size?: ButtonSize;
  active?: boolean;
  pill?: boolean;
  loading?: boolean;
}

export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      icon,
      label,
      variant = 'ghost',
      size = 'sm',
      active = false,
      pill = false,
      loading = false,
      disabled,
      type = 'button',
      title,
      className = '',
      ...rest
    },
    ref,
  ) => {
    const classes = [
      styles.button,
      styles.iconBtn,
      styles[`variant-${variant}`],
      styles[`size-${size}`],
      active ? styles.active : '',
      pill ? styles.pill : '',
      className,
    ]
      .filter(Boolean)
      .join(' ');

    const spinnerSize = size === 'xs' ? 11 : size === 'sm' ? 12 : 14;

    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        aria-label={label}
        title={title ?? label}
        className={classes}
        data-variant={variant}
        data-size={size}
        {...rest}
      >
        {loading ? <Loader2 size={spinnerSize} className="spinner" aria-hidden="true" /> : icon}
      </button>
    );
  },
);

IconButton.displayName = 'IconButton';
