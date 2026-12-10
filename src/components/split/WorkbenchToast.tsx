import React from 'react';
import { Globe, X } from 'lucide-react';
import { useApp } from '../../state/AppContext';

export function WorkbenchToast() {
  const { lang, workbenchToast, viewWorkbenchToast, dismissWorkbenchToast } = useApp();
  if (!workbenchToast) return null;

  const zh = lang === 'zh';
  const targetLabel = workbenchToast.title || workbenchToast.url || 'Browser';
  const verb =
    workbenchToast.op === 'reload'
      ? zh
        ? '刷新了'
        : 'reloaded'
      : workbenchToast.op === 'navigate'
        ? zh
          ? '切换到了'
          : 'navigated to'
        : zh
          ? '打开了'
          : 'opened';

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="workbench-bg-toast"
      data-project-key={workbenchToast.projectKey}
      data-session-id={workbenchToast.sessionId}
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        zIndex: 60,
        maxWidth: 380,
        padding: '9px 12px',
        borderRadius: 'var(--radius-lg)',
        backgroundColor: 'var(--surface)',
        border: '1px solid var(--border)',
        boxShadow: 'var(--shadow-float)',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        color: 'var(--foreground)',
        fontSize: 12.5,
      }}
    >
      <Globe size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <div
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontWeight: 500,
          }}
        >
          {zh
            ? `Agent ${verb} ${targetLabel}`
            : `Agent ${verb} ${targetLabel}`}
        </div>
        <div
          style={{
            fontSize: 11,
            color: 'var(--muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {workbenchToast.projectLabel}
        </div>
      </div>
      <button
        type="button"
        data-testid="workbench-bg-toast-view"
        onClick={viewWorkbenchToast}
        style={{
          height: 24,
          padding: '0 9px',
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--tonal-chip-open)',
          border: '1px solid var(--tonal-chip-open-border)',
          color: 'var(--accent)',
          fontSize: 11.5,
          fontWeight: 550,
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        {zh ? '查看' : 'View'}
      </button>
      <button
        type="button"
        data-testid="workbench-bg-toast-dismiss"
        onClick={dismissWorkbenchToast}
        aria-label={zh ? '关闭提示' : 'Dismiss'}
        style={{
          width: 22,
          height: 22,
          borderRadius: 'var(--radius-sm)',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--dim)',
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        <X size={13} />
      </button>
    </div>
  );
}

export default WorkbenchToast;
