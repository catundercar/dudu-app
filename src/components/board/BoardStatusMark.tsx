import React from 'react';

export interface BoardStatusMarkProps {
  status: string;
  liveWorking?: boolean;
  waiting?: boolean;
  offline?: boolean;
  ended?: boolean;
  dropped?: boolean;
  size?: number;
}

/**
 * Shared SVG status glyph matching Herdr `ThreadsIndexView` & Linear visual craft.
 * Used across both Flow topology nodes and Linear status board cards.
 */
export function BoardStatusMark({
  status,
  liveWorking = false,
  waiting = false,
  offline = false,
  ended = false,
  dropped = false,
  size = 15,
}: BoardStatusMarkProps) {
  if (dropped) {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.6"
          fill="none"
          stroke="var(--dim)"
          strokeOpacity="0.65"
          strokeWidth="1.35"
        />
        <path
          d="M 5.5 8 H 10.5"
          fill="none"
          stroke="var(--dim)"
          strokeWidth="1.45"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (ended) {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.8"
          fill="none"
          stroke="var(--done)"
          strokeOpacity="0.82"
          strokeWidth="1.35"
        />
        <path
          d="M 5.4 8.2 L 7.2 10 L 10.7 6.2"
          fill="none"
          stroke="var(--done)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (liveWorking) {
    const color = status === 'review' ? 'var(--status-review-fg)' : 'var(--working)';
    return (
      <span
        aria-hidden="true"
        style={{
          width: size,
          height: size,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          flexShrink: 0,
        }}
      >
        <svg width={size} height={size} viewBox="0 0 16 16" className="spinner">
          <circle
            cx="8"
            cy="8"
            r="5.8"
            fill="none"
            stroke={color}
            strokeOpacity="0.24"
            strokeWidth="1.5"
          />
          <path
            d="M 8 2.2 A 5.8 5.8 0 0 1 13.8 8"
            fill="none"
            stroke={color}
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
        <span
          style={{
            position: 'absolute',
            width: 4.5,
            height: 4.5,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: color,
          }}
        />
      </span>
    );
  }

  if (waiting) {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.8"
          fill="var(--status-blocked-bg)"
          stroke="var(--blocked)"
          strokeOpacity="0.65"
          strokeWidth="1.35"
        />
        <circle cx="8" cy="8" r="2.8" fill="var(--blocked)" />
      </svg>
    );
  }

  if (status === 'review') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.8"
          fill="none"
          stroke="var(--status-review-fg)"
          strokeOpacity="0.78"
          strokeWidth="1.4"
        />
        <circle cx="8" cy="8" r="2.4" fill="var(--status-review-fg)" />
      </svg>
    );
  }

  if (status === 'proposed') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.5"
          fill="none"
          stroke="var(--dim)"
          strokeOpacity="0.72"
          strokeWidth="1.35"
        />
      </svg>
    );
  }

  if (status === 'paused') {
    return (
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
        <circle
          cx="8"
          cy="8"
          r="5.6"
          fill="none"
          stroke="var(--muted)"
          strokeOpacity="0.58"
          strokeWidth="1.35"
        />
        <rect x="6" y="5.5" width="1.4" height="5" rx="0.6" fill="var(--muted)" />
        <rect x="8.6" y="5.5" width="1.4" height="5" rx="0.6" fill="var(--muted)" />
      </svg>
    );
  }

  const ringColor = offline ? 'var(--dim)' : 'var(--working)';
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle
        cx="8"
        cy="8"
        r="5.6"
        fill="none"
        stroke={ringColor}
        strokeOpacity="0.58"
        strokeWidth="1.35"
      />
      <circle
        cx="8"
        cy="8"
        r="2.2"
        fill={offline ? 'none' : ringColor}
        stroke={offline ? ringColor : 'none'}
        strokeOpacity="0.65"
        strokeWidth="1.2"
      />
    </svg>
  );
}
