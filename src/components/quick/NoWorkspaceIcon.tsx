import React from 'react';

export interface NoWorkspaceIconProps {
  size?: number;
  color?: string;
  strokeWidth?: number;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * Dashed-ring icon representing an isolated No Workspace / Quick Agent sandbox (`◌`).
 */
export const NoWorkspaceIcon: React.FC<NoWorkspaceIconProps> = ({
  size = 15,
  color = 'currentColor',
  strokeWidth = 1.65,
  className,
  style,
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    stroke={color}
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    aria-hidden="true"
    className={className}
    style={{ flexShrink: 0, ...style }}
  >
    <circle cx="10" cy="10" r="7.2" strokeDasharray="3.2 2.8" />
    <circle cx="10" cy="10" r="1.8" fill={color} stroke="none" opacity={0.85} />
  </svg>
);

export default NoWorkspaceIcon;
