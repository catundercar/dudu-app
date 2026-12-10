import React from 'react';
import styles from './Surface.module.css';

export type SurfaceVariant =
  | 'surface'
  | 'raised'
  | 'tonal'
  | 'tonal-group'
  | 'well'
  | 'outlined';
export type SurfacePadding = 'none' | 'xs' | 'sm' | 'md' | 'lg';
export type SurfaceRadius = 'sm' | 'md' | 'lg' | 'xl' | 'card' | 'modal';
export type SurfaceAccent = 'none' | 'blocked' | 'accent' | 'done';

export interface SurfaceProps extends React.HTMLAttributes<HTMLElement> {
  as?: 'div' | 'section' | 'article';
  variant?: SurfaceVariant;
  padding?: SurfacePadding;
  radius?: SurfaceRadius;
  accent?: SurfaceAccent;
  highlighted?: boolean;
  interactive?: boolean;
}

export const Surface: React.FC<SurfaceProps> = ({
  as: Tag = 'div',
  variant = 'surface',
  padding = 'sm',
  radius = 'lg',
  accent = 'none',
  highlighted = false,
  interactive = false,
  className = '',
  children,
  ...rest
}) => {
  const classes = [
    styles.surface,
    styles[`variant-${variant}`],
    styles[`pad-${padding}`],
    styles[`radius-${radius}`],
    accent !== 'none' ? styles[`accent-${accent}`] : '',
    highlighted ? styles.highlighted : '',
    interactive ? styles.interactive : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Tag className={classes} data-surface-variant={variant} {...rest}>
      {children}
    </Tag>
  );
};

export interface CardProps extends SurfaceProps {}

export const Card: React.FC<CardProps> = ({
  variant = 'outlined',
  padding = 'md',
  radius = 'card',
  ...rest
}) => <Surface variant={variant} padding={padding} radius={radius} {...rest} />;

export const SurfaceCard = Card;
