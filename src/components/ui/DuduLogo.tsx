import React from 'react';

export interface DuduLogoProps {
  size?: number;
  className?: string;
}

/**
 * Official dudu emblem matching `dudu/docs/dudu.svg` and Herdr mod `dudu.svg` geometry.
 */
export function DuduLogo({ size = 18, className }: DuduLogoProps) {
  return (
    <svg
      data-testid="dudu-logo"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0 }}
    >
      <path d="M3.5 10.5v3.75a4.25 4.25 0 0 0 8.5 0V10.5" />
      <path d="M12 10.5v3.75a4.25 4.25 0 0 0 8.5 0V10.5" />
      <circle cx="7.75" cy="5.4" r="1.7" fill="currentColor" stroke="none" />
      <circle cx="16.25" cy="5.4" r="1.7" fill="currentColor" stroke="none" />
    </svg>
  );
}
