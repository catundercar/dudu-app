import React, { useCallback, useEffect, useMemo, useState } from 'react';
import tauriBridge from '../../bridge/tauri';
import { formatTaskNumber, projectDisplayName, shortPath, t } from '../../domain';
import { useApp } from '../../state/AppContext';

const PAUSABLE_STATUSES = ['blocked', 'in_progress', 'review', 'proposed'] as const;

const STATUS_SORT_ORDER: Record<string, number> = {
  blocked: 0,
  review: 1,
  in_progress: 2,
  proposed: 3,
};

function ArchiveGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect x="3.5" y="4.5" width="17" height="4" rx="1.2" />
      <path d="M5.5 8.5v10a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5v-10M10 12.5h4" />
    </svg>
  );
}

function SpinnerGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="spinner"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeOpacity={0.25} strokeWidth={2.5} />
      <path
        d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
      />
    </svg>
  );
}

export function ArchiveProjectModal() {
  const {
    archiveTargetPm,
    setArchiveTargetPm,
    bootstrap,
    mergedState,
    lang,
    refreshAll,
    refreshRemote,
  } = useApp();

  const [busy, setBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  useEffect(() => {
    if (archiveTargetPm) {
      setBusy(false);
      setErrorMsg('');
    }
  }, [archiveTargetPm]);

  const openThreads = useMemo(() => {
    if (!archiveTargetPm) return [];
    const allowed = new Set<string>(PAUSABLE_STATUSES);
    return mergedState.tasks
      .filter((tk) => tk.pm === archiveTargetPm.name && allowed.has(tk.status))
      .sort(
        (a, b) =>
          (STATUS_SORT_ORDER[a.status] ?? 9) - (STATUS_SORT_ORDER[b.status] ?? 9) ||
          String(b.updated ?? '').localeCompare(String(a.updated ?? '')),
      );
  }, [archiveTargetPm, mergedState.tasks]);

  const handleClose = useCallback(() => {
    if (busy) return;
    setArchiveTargetPm(null);
  }, [busy, setArchiveTargetPm]);

  const handleConfirmArchive = useCallback(async () => {
    if (!archiveTargetPm || busy) return;
    setBusy(true);
    setErrorMsg('');

    try {
      const target =
        archiveTargetPm.repo || archiveTargetPm.sourceName || archiveTargetPm.name;
      const machine = archiveTargetPm.machine || null;
      const cwd = archiveTargetPm.repo || null;

      let res = await tauriBridge.pmExec(['archive', '--repo', target], machine, cwd);
      if (res.code === 2 && /unrecognized arguments:\s*--repo/i.test(res.stderr || '')) {
        res = await tauriBridge.pmExec(['archive', target], machine, cwd);
      }

      if (res.code !== 0) {
        const detail =
          (res.stderr || res.stdout || '').trim().split('\n').pop() ||
          `pm archive exited with code ${res.code}`;
        setErrorMsg(detail);
        setBusy(false);
        return;
      }

      await (machine ? refreshRemote() : refreshAll());
      setArchiveTargetPm(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }, [archiveTargetPm, busy, refreshAll, refreshRemote, setArchiveTargetPm]);

  useEffect(() => {
    if (!archiveTargetPm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        void handleConfirmArchive();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [archiveTargetPm, handleClose, handleConfirmArchive]);

  if (!archiveTargetPm) return null;

  const zh = lang === 'zh';
  const displayName = projectDisplayName(archiveTargetPm) || archiveTargetPm.name;
  const visibleThreads = openThreads.slice(0, 7);
  const remainingCount = Math.max(0, openThreads.length - visibleThreads.length);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="dudu-archive-project-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        backgroundColor: 'var(--scrim)',
        backdropFilter: 'blur(4px)',
        WebkitBackdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        className="animate-fade-in"
        style={{
          width: '100%',
          maxWidth: 420,
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-modal)',
          boxShadow: 'var(--shadow-float)',
          padding: '18px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          color: 'var(--foreground)',
        }}
      >
        {/* Title Row */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          <span
            style={{
              width: 30,
              height: 30,
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--raised)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--foreground)',
              flexShrink: 0,
            }}
          >
            <ArchiveGlyph size={15} />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h2
              id="dudu-archive-project-title"
              style={{
                margin: 0,
                fontSize: 15.5,
                fontWeight: 600,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {zh ? `归档 ${displayName}？` : `Archive ${displayName}?`}
            </h2>
            {archiveTargetPm.repo && (
              <div
                className="font-mono"
                style={{
                  fontSize: 11,
                  color: 'var(--dim)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {shortPath(archiveTargetPm.repo, bootstrap?.homeDir)}
              </div>
            )}
          </div>
        </div>

        {/* Lead Explanation */}
        <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: 'var(--muted)' }}>
          {openThreads.length > 0
            ? zh
              ? `PM 会话会结束，以下 ${openThreads.length} 条进行中的线程将标记为暂停，不再提醒你：`
              : `The PM session will end and the following ${openThreads.length} open ${
                  openThreads.length === 1 ? 'thread' : 'threads'
                } will be paused:`
            : zh
              ? 'PM 会话会结束。当前该项目下没有进行中的线程。'
              : 'The PM session will end. There are no open threads right now.'}
        </p>

        {/* Open Threads List */}
        {visibleThreads.length > 0 && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 5,
              padding: '8px 10px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border-subtle)',
              maxHeight: 200,
              overflowY: 'auto',
            }}
          >
            {visibleThreads.map((tk) => {
              const numStr = formatTaskNumber(tk);
              const isBlocked = tk.status === 'blocked';
              const isReview = tk.status === 'review';
              return (
                <div
                  key={tk.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    minHeight: 22,
                    fontSize: 12.5,
                  }}
                >
                  <span
                    style={{
                      minWidth: 48,
                      padding: '1px 6px',
                      borderRadius: 'var(--radius-sm)',
                      textAlign: 'center',
                      fontSize: 11,
                      fontWeight: 500,
                      backgroundColor: isBlocked
                        ? 'color-mix(in srgb, var(--ansi1) 16%, transparent)'
                        : isReview
                          ? 'color-mix(in srgb, var(--ansi4) 16%, transparent)'
                          : 'var(--surface)',
                      color: isBlocked
                        ? 'var(--ansi1)'
                        : isReview
                          ? 'var(--ansi4)'
                          : 'var(--muted)',
                      flexShrink: 0,
                    }}
                  >
                    {t(lang, `thread_${tk.status}`)}
                  </span>

                  {numStr && (
                    <span
                      className="font-mono tabular-nums"
                      style={{ fontSize: 11.5, color: 'var(--dim)', flexShrink: 0 }}
                    >
                      {numStr}
                    </span>
                  )}

                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      color: 'var(--foreground)',
                    }}
                  >
                    {tk.title || tk.id}
                  </span>
                </div>
              );
            })}

            {remainingCount > 0 && (
              <div style={{ fontSize: 11.5, color: 'var(--dim)', paddingTop: 2 }}>
                {zh ? `还有 ${remainingCount} 条线程…` : `+${remainingCount} more…`}
              </div>
            )}
          </div>
        )}

        {/* Reassurance Note */}
        <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--dim)' }}>
          {zh
            ? '对话记录、台账、记忆和你做过的决定都会完整保留。随时在侧栏「已归档」中点恢复，新 PM 会从交接记录接手。'
            : 'Conversations, ledger tasks, memories, and decisions stay intact. Restore anytime from Archived in the sidebar.'}
        </p>

        {/* Error Display */}
        {errorMsg && (
          <div
            role="alert"
            className="selectable-text"
            style={{
              padding: '7px 10px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
              border: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
              color: 'var(--ansi1)',
              fontSize: 12,
              lineHeight: 1.45,
            }}
          >
            {zh ? `归档失败：${errorMsg}` : `Failed to archive: ${errorMsg}`}
          </div>
        )}

        {/* Actions */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 8,
            paddingTop: 4,
          }}
        >
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            style={{
              height: 32,
              padding: '0 12px',
              borderRadius: 'var(--radius-lg)',
              fontSize: 13,
              color: 'var(--muted)',
            }}
          >
            {zh ? '取消' : 'Cancel'}
          </button>

          <button
            type="button"
            onClick={() => void handleConfirmArchive()}
            disabled={busy}
            style={{
              height: 32,
              padding: '0 14px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--solid)',
              color: 'var(--solid-fg)',
              fontSize: 13,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              opacity: busy ? 0.65 : 1,
            }}
          >
            {busy ? <SpinnerGlyph size={13} /> : <ArchiveGlyph size={13.5} />}
            <span>{busy ? (zh ? '正在归档…' : 'Archiving…') : zh ? '归档' : 'Archive'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export default ArchiveProjectModal;
