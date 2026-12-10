import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderPlus, Loader2, Plus, Trash2, X } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { QuickPromoteResponse, QuickSessionRecord } from '../../bridge/types';
import {
  buildQuickPromoteArgs,
  type Lang,
  quickSessionMachine,
  quickSessionSourceId,
  t,
} from '../../domain';
import { isImeComposingKeyEvent } from '../conversation/InlineQuoteRemarkPopover';
import { useMobileKeyboard } from '../mobile/useMobileKeyboard';
import { NoWorkspaceIcon } from './NoWorkspaceIcon';

export interface PromoteQuickModalProps {
  open: boolean;
  session: QuickSessionRecord | null;
  variant: 'mobile' | 'desktop';
  lang: Lang;
  focusFolder?: boolean;
  portalContainer?: HTMLElement | null;
  onClose: () => void;
  onPromoted: (slug: string, machine: string) => void | Promise<void>;
}

export const PromoteQuickModal: React.FC<PromoteQuickModalProps> = ({
  open,
  session,
  variant,
  lang,
  focusFolder = false,
  portalContainer = null,
  onClose,
  onPromoted,
}) => {
  const zh = lang === 'zh';
  const [name, setName] = useState('');
  const [folders, setFolders] = useState<string[]>([]);
  const [folderDraft, setFolderDraft] = useState('');
  const [gitInit, setGitInit] = useState(true);
  const [keepQuick, setKeepQuick] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef<boolean>(true);
  const keyboard = useMobileKeyboard(open && variant === 'mobile');
  const sessionId = session?.id ?? null;
  const sessionRef = useRef<QuickSessionRecord | null>(session);
  sessionRef.current = session;
  const focusFolderRef = useRef<boolean>(focusFolder);
  focusFolderRef.current = focusFolder;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  useEffect(() => {
    const cur = sessionRef.current;
    if (!open || !sessionId || !cur) return;
    setName(cur.title || quickSessionSourceId(cur));
    setFolders([]);
    setFolderDraft('');
    setGitInit(true);
    setKeepQuick(false);
    setBusy(false);
    setError('');
    const timer = window.setTimeout(() => {
      if (focusFolderRef.current) {
        folderInputRef.current?.focus();
      } else {
        nameInputRef.current?.focus();
      }
    }, 40);
    return () => window.clearTimeout(timer);
  }, [open, sessionId]);

  const handleAddFolderDraft = useCallback(() => {
    const clean = folderDraft.trim();
    if (!clean) return;
    setFolders((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setFolderDraft('');
  }, [folderDraft]);

  const handlePickFolder = useCallback(async () => {
    if (busy) return;
    try {
      const picked = await tauriBridge.pickFolder();
      if (!mountedRef.current) return;
      if (picked) {
        setFolders((prev) => (prev.includes(picked) ? prev : [...prev, picked]));
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [busy]);

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      if (!session || busy) return;
      const effName = name.trim() || session.title || quickSessionSourceId(session);
      if (!effName) return;

      const allFolders = [...folders];
      if (folderDraft.trim() && !allFolders.includes(folderDraft.trim())) {
        allFolders.push(folderDraft.trim());
      }

      setBusy(true);
      setError('');
      try {
        const machine = quickSessionMachine(session);
        const sourceId = quickSessionSourceId(session);
        const argv = buildQuickPromoteArgs({
          sourceId,
          name: effName,
          folders: allFolders,
          gitInit: allFolders.length > 0 && gitInit,
          keepQuick,
        });
        const res = await tauriBridge.pmExec(argv, machine || null);
        if (!mountedRef.current) return;
        if (res.code !== 0) {
          const msg = (res.stderr || res.stdout || '').trim() || `exit ${res.code}`;
          setError(msg);
          return;
        }
        let parsed: QuickPromoteResponse | null = null;
        try {
          parsed = JSON.parse(res.stdout.trim()) as QuickPromoteResponse;
        } catch {
          parsed = null;
        }
        const slug = String(parsed?.slug || effName);
        await onPromoted(slug, machine);
        if (!mountedRef.current) return;
        onClose();
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [session, busy, name, folders, folderDraft, gitInit, keepQuick, onPromoted, onClose],
  );

  if (!open || !session) return null;

  const isMobile = variant === 'mobile';
  const isRemoteSession = Boolean(quickSessionMachine(session));
  const surfaceBg = isMobile ? 'var(--m-surface)' : 'var(--surface)';
  const surface2Bg = isMobile ? 'var(--m-surface-2)' : 'var(--raised)';
  const borderCol = isMobile ? 'var(--m-line-strong)' : 'var(--border)';
  const inkCol = isMobile ? 'var(--m-ink)' : 'var(--foreground)';
  const mutedCol = isMobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const dimCol = isMobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const ctaBg = isMobile ? 'var(--m-cta-bg)' : 'var(--solid)';
  const ctaInk = isMobile ? 'var(--m-cta-ink)' : 'var(--solid-fg)';

  const content = (
    <div
      data-testid="promote-quick-modal"
      style={{
        position: 'fixed',
        left: 0,
        right: 0,
        top: isMobile ? keyboard.viewportTop : 0,
        bottom: isMobile ? keyboard.bottomOffset : 0,
        zIndex: isMobile ? 240 : 120,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: isMobile ? 'flex-end' : 'center',
        alignItems: isMobile ? 'stretch' : 'center',
        padding: isMobile ? 0 : 20,
      }}
    >
      <div
        onClick={() => !busy && onClose()}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundColor: isMobile ? 'var(--m-scrim)' : 'var(--scrim-soft)',
          backdropFilter: 'blur(4px)',
        }}
      />

      <form
        onSubmit={(e) => void handleSubmit(e)}
        style={{
          position: 'relative',
          zIndex: 1,
          width: isMobile ? 'auto' : 'min(480px, 100%)',
          margin: isMobile
            ? keyboard.isOpen
              ? '0 10px 10px'
              : '0 10px calc(12px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))'
            : 0,
          borderRadius: isMobile ? 'var(--radius-sheet-lg)' : 'var(--radius-modal)',
          backgroundColor: surfaceBg,
          border: `1px solid ${borderCol}`,
          boxShadow: 'var(--shadow-modal)',
          padding: isMobile ? '16px 16px 18px' : '18px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          color: inkCol,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <NoWorkspaceIcon size={16} color={mutedCol} />
            <span style={{ fontSize: 15.5, fontWeight: 650 }}>
              {t(lang, 'quickPromoteTitle')}
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={zh ? '关闭' : 'Close'}
            style={{
              width: 28,
              height: 28,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: surface2Bg,
              color: mutedCol,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <X size={14} />
          </button>
        </div>

        <div style={{ fontSize: 12.5, lineHeight: 1.45, color: mutedCol }}>
          {t(lang, 'quickPromoteHint')}
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <span style={{ fontSize: 12, fontWeight: 550, color: mutedCol }}>
            {zh ? '项目名称' : 'Project name'}
          </span>
          <input
            ref={nameInputRef}
            data-testid="promote-project-name-input"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={zh ? '输入新项目名…' : 'Enter project name…'}
            style={{
              height: 36,
              padding: '0 11px',
              borderRadius: 'var(--radius-lg)',
              border: `1px solid ${borderCol}`,
              backgroundColor: surface2Bg,
              color: inkCol,
              fontSize: isMobile ? 16 : 14,
              outline: 'none',
            }}
          />
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 12, fontWeight: 550, color: mutedCol }}>
              {zh ? '关联文件夹（可选，留空为 0 文件夹项目）' : 'Folders (optional — leave empty for 0-folder project)'}
            </span>
            {!isMobile && !isRemoteSession && tauriBridge.isTauri() && !tauriBridge.isRemoteModeActive() && (
              <button
                type="button"
                data-testid="promote-choose-folder-btn"
                onClick={() => void handlePickFolder()}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 12,
                  color: 'var(--accent)',
                  fontWeight: 500,
                }}
              >
                <FolderPlus size={13} />
                <span>{zh ? '选择目录' : 'Choose folder'}</span>
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            <input
              ref={folderInputRef}
              data-testid="promote-folder-input"
              type="text"
              value={folderDraft}
              onChange={(e) => setFolderDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposingKeyEvent(e)) return;
                if (e.key === 'Enter' && folderDraft.trim()) {
                  e.preventDefault();
                  handleAddFolderDraft();
                }
              }}
              placeholder={zh ? '如 ~/project/repos/new-tool（可选）' : 'e.g. ~/project/repos/new-tool (optional)'}
              style={{
                flex: 1,
                minWidth: 0,
                height: 34,
                padding: '0 10px',
                borderRadius: 'var(--radius-lg)',
                border: `1px solid ${borderCol}`,
                backgroundColor: surface2Bg,
                color: inkCol,
                fontSize: isMobile ? 16 : 13,
                outline: 'none',
              }}
            />
            <button
              type="button"
              onClick={handleAddFolderDraft}
              disabled={!folderDraft.trim()}
              style={{
                height: 34,
                padding: '0 10px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: surface2Bg,
                border: `1px solid ${borderCol}`,
                color: folderDraft.trim() ? inkCol : dimCol,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12.5,
              }}
            >
              <Plus size={13} />
              <span>{zh ? '添加' : 'Add'}</span>
            </button>
          </div>

          {folders.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {folders.map((f) => (
                <div
                  key={f}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '5px 9px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: surface2Bg,
                    fontSize: 12,
                  }}
                >
                  <span className="font-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {f}
                  </span>
                  <button
                    type="button"
                    onClick={() => setFolders((prev) => prev.filter((x) => x !== f))}
                    style={{ color: dimCol, flexShrink: 0 }}
                    aria-label={zh ? '移除' : 'Remove'}
                  >
                    <Trash2 size={12.5} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 7, fontSize: 12.5, color: mutedCol }}>
          {(folders.length > 0 || folderDraft.trim().length > 0) && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={gitInit}
                onChange={(e) => setGitInit(e.target.checked)}
              />
              <span>{zh ? '新目录自动初始化 Git 仓库（git init）' : 'Initialize Git repo if new folder (git init)'}</span>
            </label>
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={keepQuick}
              onChange={(e) => setKeepQuick(e.target.checked)}
            />
            <span>{zh ? '转正后保留原临时会话（默认自动归档）' : 'Keep temp session active after promotion'}</span>
          </label>
        </div>

        {error && (
          <div
            data-testid="promote-error-banner"
            style={{
              fontSize: 12.5,
              color: isMobile ? 'var(--m-dot-warn)' : 'var(--ansi1)',
              padding: '7px 10px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: surface2Bg,
              wordBreak: 'break-word',
            }}
          >
            {error}
          </div>
        )}

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, marginTop: 2 }}>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            style={{
              height: 36,
              padding: '0 14px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: surface2Bg,
              color: mutedCol,
              fontSize: 13.5,
              fontWeight: 500,
            }}
          >
            {zh ? '取消' : 'Cancel'}
          </button>
          <button
            type="submit"
            data-testid="promote-submit-btn"
            disabled={busy || !(name.trim() || session.title)}
            style={{
              height: 36,
              padding: '0 16px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: ctaBg,
              color: ctaInk,
              fontSize: 13.5,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            {busy && <Loader2 size={14} className="spinner" />}
            <span>{zh ? '确认立项' : 'Promote'}</span>
          </button>
        </div>
      </form>
    </div>
  );

  return isMobile && portalContainer ? createPortal(content, portalContainer) : content;
};

export default PromoteQuickModal;
