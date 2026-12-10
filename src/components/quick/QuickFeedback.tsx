import React from 'react';
import { AlertCircle, RefreshCw, RotateCcw, Terminal, X } from 'lucide-react';
import {
  type Lang,
  type QuickEffectiveStatus,
  quickStatusLabel,
} from '../../domain';

export interface QuickStatusBadgeProps {
  status: QuickEffectiveStatus;
  lang: Lang;
  variant?: 'desktop' | 'mobile';
  testId?: string;
}

export const QuickStatusBadge: React.FC<QuickStatusBadgeProps> = ({
  status,
  lang,
  variant = 'desktop',
  testId = 'quick-status-badge',
}) => {
  const mobile = variant === 'mobile';
  const dotCol =
    status === 'working'
      ? mobile
        ? 'var(--m-dot-work)'
        : 'var(--working)'
      : status === 'blocked'
        ? mobile
          ? 'var(--m-dot-wait)'
          : 'var(--blocked)'
        : status === 'error'
          ? mobile
            ? 'var(--m-dot-warn)'
            : 'var(--ansi1)'
          : mobile
            ? 'var(--m-ink-3)'
            : 'var(--dim)';

  const textCol =
    status === 'working' || status === 'blocked' || status === 'error'
      ? dotCol
      : mobile
        ? 'var(--m-ink-3)'
        : 'var(--muted)';

  const bgCol =
    status === 'working' || status === 'blocked' || status === 'error'
      ? `color-mix(in srgb, ${dotCol} 12%, transparent)`
      : mobile
        ? 'var(--m-surface-2)'
        : 'var(--raised)';

  const borderCol =
    status === 'working' || status === 'blocked' || status === 'error'
      ? `color-mix(in srgb, ${dotCol} 32%, transparent)`
      : mobile
        ? 'var(--m-line)'
        : 'var(--border)';

  return (
    <span
      data-testid={testId}
      data-status={status}
      style={{
        height: mobile ? 20 : 22,
        padding: mobile ? '0 6px' : '0 8px',
        borderRadius: 'var(--radius-pill)',
        backgroundColor: bgCol,
        border: `1px solid ${borderCol}`,
        color: textCol,
        fontSize: mobile ? 10.5 : 11,
        fontWeight: 550,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        flexShrink: 0,
        whiteSpace: 'nowrap',
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 6,
          height: 6,
          borderRadius: 'var(--radius-pill)',
          backgroundColor: dotCol,
          flexShrink: 0,
        }}
      />
      <span>{quickStatusLabel(lang, status)}</span>
    </span>
  );
};

export interface QuickStreamTailStatusProps {
  status: QuickEffectiveStatus;
  pendingDelivery?: boolean;
  hasActiveQuestion?: boolean;
  lastTurnToolsOnlyCount?: number;
  terminalLabel?: string;
  lang: Lang;
  variant?: 'desktop' | 'mobile' | 'compact';
  onStop?: () => void;
  onRefresh?: () => void;
  onOpenTerminal?: () => void;
}

export const QuickStreamTailStatus: React.FC<QuickStreamTailStatusProps> = ({
  status,
  pendingDelivery = false,
  hasActiveQuestion = false,
  lastTurnToolsOnlyCount = 0,
  terminalLabel = '',
  lang,
  variant = 'desktop',
  onRefresh,
  onOpenTerminal,
}) => {
  const zh = lang === 'zh';
  const mobile = variant === 'mobile';
  const compact = variant === 'compact';

  const surfaceBg = mobile ? 'var(--m-surface)' : 'var(--surface)';
  const borderCol = mobile ? 'var(--m-line)' : 'var(--border)';
  const fgCol = mobile ? 'var(--m-ink)' : 'var(--foreground)';
  const mutedCol = mobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const dimCol = mobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const waitCol = mobile ? 'var(--m-dot-wait)' : 'var(--blocked)';
  const errCol = mobile ? 'var(--m-dot-warn)' : 'var(--ansi1)';

  if (status === 'blocked' && !hasActiveQuestion) {
    return (
      <div
        data-testid={mobile ? 'quick-conv-blocked-notice' : 'desktop-quick-blocked-notice'}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: compact ? '8px 10px' : '10px 12px',
          borderRadius: mobile ? 'var(--radius-xl)' : 'var(--radius-lg)',
          backgroundColor: `color-mix(in srgb, ${waitCol} 10%, ${surfaceBg})`,
          border: `1px solid color-mix(in srgb, ${waitCol} 34%, ${borderCol})`,
          fontSize: 12.5,
          color: fgCol,
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <AlertCircle size={14} style={{ color: waitCol, flexShrink: 0 }} aria-hidden="true" />
          <span>
            {zh
              ? `Agent 终端${terminalLabel ? ` (${terminalLabel})` : ''}正在等待确认或交互输入`
              : `Agent terminal${terminalLabel ? ` (${terminalLabel})` : ''} is waiting for confirmation`}
          </span>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {onOpenTerminal && (
            <button
              type="button"
              onClick={onOpenTerminal}
              style={{
                height: 24,
                padding: '0 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: surfaceBg,
                border: `1px solid ${borderCol}`,
                color: fgCol,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <Terminal size={11.5} />
              <span>{zh ? '查看终端' : 'Terminal'}</span>
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              style={{
                height: 24,
                padding: '0 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: surfaceBg,
                border: `1px solid ${borderCol}`,
                color: mutedCol,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <RefreshCw size={11.5} />
              <span>{zh ? '刷新' : 'Refresh'}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (
    status === 'working' ||
    (pendingDelivery &&
      !hasActiveQuestion &&
      status !== 'blocked' &&
      status !== 'error' &&
      status !== 'archived')
  ) {
    return (
      <div
        data-testid={mobile ? 'quick-conv-working-indicator' : 'desktop-quick-working-indicator'}
        className="animate-fade-in"
        role="status"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 8,
          padding: compact ? '2px 0' : '4px 2px',
          fontSize: mobile ? 13 : compact ? 12 : 12.5,
          color: dimCol,
        }}
      >
        <span className="breathing-dots" style={{ color: dimCol }} aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span>
          {pendingDelivery && status !== 'working'
            ? zh
              ? '正在等待 Agent 接收并响应…'
              : 'Waiting for agent to respond…'
            : zh
              ? 'Agent 正在执行…'
              : 'Agent is working…'}
        </span>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div
        data-testid={mobile ? 'quick-conv-error-notice' : 'desktop-quick-error-notice'}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: compact ? '8px 10px' : '10px 12px',
          borderRadius: mobile ? 'var(--radius-xl)' : 'var(--radius-lg)',
          backgroundColor: `color-mix(in srgb, ${errCol} 10%, ${surfaceBg})`,
          border: `1px solid color-mix(in srgb, ${errCol} 36%, ${borderCol})`,
          fontSize: 12.5,
          color: errCol,
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <AlertCircle size={14} style={{ flexShrink: 0 }} aria-hidden="true" />
          <span>
            {zh
              ? 'Agent 运行出现异常，可查看终端或继续追问重试'
              : 'Agent encountered an error. Check the terminal or send a follow-up to retry.'}
          </span>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {onOpenTerminal && (
            <button
              type="button"
              onClick={onOpenTerminal}
              style={{
                height: 24,
                padding: '0 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: surfaceBg,
                border: `1px solid ${borderCol}`,
                color: fgCol,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <Terminal size={11.5} />
              <span>{zh ? '查看终端' : 'Terminal'}</span>
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              style={{
                height: 24,
                padding: '0 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: surfaceBg,
                border: `1px solid ${borderCol}`,
                color: mutedCol,
                fontSize: 11.5,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <RefreshCw size={11.5} />
              <span>{zh ? '刷新' : 'Refresh'}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (status === 'idle' && lastTurnToolsOnlyCount > 0 && !hasActiveQuestion) {
    return (
      <div
        data-testid={mobile ? 'quick-conv-tools-only-note' : 'desktop-quick-tools-only-note'}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: compact ? '6px 9px' : '7px 11px',
          borderRadius: mobile ? 'var(--radius-lg)' : 'var(--radius-md)',
          backgroundColor: surfaceBg,
          border: `1px solid ${borderCol}`,
          fontSize: 12,
          color: dimCol,
        }}
      >
        <span>
          {zh
            ? `本轮执行了 ${lastTurnToolsOnlyCount} 次工具，暂未输出正文回复`
            : `Completed ${lastTurnToolsOnlyCount} tool ${lastTurnToolsOnlyCount === 1 ? 'call' : 'calls'} without a text reply yet`}
        </span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              style={{
                fontSize: 11.5,
                color: mutedCol,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <RefreshCw size={11} />
              <span>{zh ? '刷新' : 'Refresh'}</span>
            </button>
          )}
          {onOpenTerminal && (
            <button
              type="button"
              onClick={onOpenTerminal}
              style={{
                fontSize: 11.5,
                color: mutedCol,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <Terminal size={11} />
              <span>{zh ? '查看终端' : 'Terminal'}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  return null;
};

export interface QuickComposerErrorBarProps {
  message: string;
  lang: Lang;
  variant?: 'desktop' | 'mobile';
  testId?: string;
  onRetry?: () => void;
  onOpenTerminal?: () => void;
  onDismiss: () => void;
}

export const QuickComposerErrorBar: React.FC<QuickComposerErrorBarProps> = ({
  message,
  lang,
  variant = 'desktop',
  testId = 'quick-composer-error',
  onRetry,
  onOpenTerminal,
  onDismiss,
}) => {
  if (!message) return null;
  const zh = lang === 'zh';
  const mobile = variant === 'mobile';
  const errCol = mobile ? 'var(--m-dot-warn)' : 'var(--ansi1)';
  const surfaceBg = mobile ? 'var(--m-surface)' : 'var(--surface)';
  const borderCol = mobile ? 'var(--m-line)' : 'var(--border)';

  return (
    <div
      role="alert"
      data-testid={testId}
      style={{
        padding: mobile ? '7px 9px' : '7px 10px',
        borderRadius: mobile ? 'var(--radius-lg)' : 'var(--radius-md)',
        backgroundColor: `color-mix(in srgb, ${errCol} 10%, ${surfaceBg})`,
        border: `1px solid color-mix(in srgb, ${errCol} 32%, ${borderCol})`,
        color: errCol,
        fontSize: 12,
        lineHeight: 1.45,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '6px 8px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, flex: '1 1 160px', minWidth: 0 }}>
        <AlertCircle size={13.5} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
        <span style={{ wordBreak: 'break-word', overflowWrap: 'anywhere' }}>{message}</span>
      </div>

      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, marginLeft: 'auto' }}>
        {onRetry && (
          <button
            type="button"
            data-testid={`${testId}-retry`}
            onClick={onRetry}
            style={{
              height: 22,
              padding: '0 7px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: surfaceBg,
              border: `1px solid color-mix(in srgb, ${errCol} 34%, ${borderCol})`,
              color: errCol,
              fontSize: 11,
              fontWeight: 550,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            <RotateCcw size={10.5} style={{ flexShrink: 0 }} aria-hidden="true" />
            <span>{zh ? '重试' : 'Retry'}</span>
          </button>
        )}
        {onOpenTerminal && (
          <button
            type="button"
            data-testid={`${testId}-terminal`}
            onClick={onOpenTerminal}
            style={{
              height: 22,
              padding: '0 7px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: surfaceBg,
              border: `1px solid ${borderCol}`,
              color: mobile ? 'var(--m-ink-2)' : 'var(--muted)',
              fontSize: 11,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            <Terminal size={10.5} style={{ flexShrink: 0 }} aria-hidden="true" />
            <span>{zh ? '终端' : 'Terminal'}</span>
          </button>
        )}
        <button
          type="button"
          data-testid={`${testId}-dismiss`}
          onClick={onDismiss}
          aria-label={zh ? '关闭错误提示' : 'Dismiss error'}
          style={{ color: errCol, padding: 2, display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
