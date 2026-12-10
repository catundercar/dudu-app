import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  ExternalLink,
  Folder,
  FolderPlus,
  Loader2,
  Plus,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord, ProjectFolderEntry, TaskRecord } from '../../bridge/types';
import {
  activeThreadsInFolder,
  extractCommandError,
  isUnsupportedPmCommand,
  type NormalizedProjectFolder,
  normalizeFolderEntries,
  projectFolders,
  projectFoldersAddArgv,
  projectFoldersRemoveArgv,
  projectFoldersRenameAliasArgv,
  shortPath,
  t,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { Badge, Button, IconButton, Input } from '../ui';
import { clearRepoFilesCache } from './Composer';
import { isImeComposingKeyEvent } from './InlineQuoteRemarkPopover';
import { copyTextToClipboard } from '../../domain/clipboard';
import { DirectoryBrowser } from '../ui/DirectoryBrowser';
import styles from './WorkspaceFoldersPopover.module.css';

export interface WorkspaceFoldersPopoverProps {
  pm: PmRecord;
  projectSlug: string;
  projectTasks: TaskRecord[];
  anchorRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onLiveFoldersChange?: (folders: NormalizedProjectFolder[] | null) => void;
}

export const WorkspaceFoldersPopover: React.FC<WorkspaceFoldersPopoverProps> = ({
  pm,
  projectSlug,
  projectTasks,
  anchorRef,
  onClose,
  onLiveFoldersChange,
}) => {
  const { bootstrap, lang, patchPmRecord, refreshAll, refreshRemote } = useApp();

  const [liveFolders, setLiveFolders] = useState<NormalizedProjectFolder[] | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [busyKey, setBusyKey] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [portalPos, setPortalPos] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);

  const [editingAlias, setEditingAlias] = useState<{
    target: string;
    original: string;
    value: string;
  } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<{
    alias: string;
    path: string;
    count: number;
  } | null>(null);

  const [addFormOpen, setAddFormOpen] = useState<boolean>(false);
  const [addPath, setAddPath] = useState<string>('');
  const [addAlias, setAddAlias] = useState<string>('');

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const addPathInputRef = useRef<HTMLInputElement | null>(null);
  const aliasInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedProjectRef = useRef<string>(pm.name);
  mountedProjectRef.current = pm.name;

  const updatePortalPosition = useCallback(() => {
    const anchor = anchorRef?.current;
    if (!anchor || typeof window === 'undefined') {
      setPortalPos(null);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const MARGIN = 16;
    const POPOVER_W = 448;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 820;
    const width = Math.min(POPOVER_W, Math.max(240, vw - MARGIN * 2));
    const clampedLeft = Math.max(MARGIN, Math.min(rect.left, vw - width - MARGIN));
    const top = Math.max(MARGIN, Math.min(rect.bottom + 6, Math.max(MARGIN, vh - 120)));
    const maxHeight = Math.max(200, vh - top - MARGIN);
    setPortalPos({ top, left: clampedLeft, maxHeight });
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!anchorRef) return;
    updatePortalPosition();
    const onReflow = () => updatePortalPosition();
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    return () => {
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [anchorRef, updatePortalPosition]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [anchorRef, onClose]);

  const folders: NormalizedProjectFolder[] = liveFolders ?? projectFolders(pm);
  const gitCount = folders.filter((f) => f.git).length;
  const homeDir = bootstrap?.homeDir;
  const isRemote = Boolean(pm.machine);
  const browseViaGateway = isRemote || tauriBridge.isRemoteModeActive();

  const fetchLiveFolders = useCallback(async () => {
    if (!projectSlug) return;
    const expectedKey = pm.name;
    setLoading(true);
    try {
      const res = await tauriBridge.pmProjectQuery<{ folders?: ProjectFolderEntry[] }>(
        'folders',
        ['ls', projectSlug],
        pm.machine || null,
      );
      if (mountedProjectRef.current !== expectedKey) return;
      if (res && Array.isArray(res.folders)) {
        const normalized = normalizeFolderEntries(res.folders);
        setLiveFolders(normalized);
        onLiveFoldersChange?.(normalized);
      }
    } catch (err) {
      if (mountedProjectRef.current !== expectedKey) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (
        pm.machine &&
        (/invalid choice:\s*'folders'/i.test(msg) || /unrecognized arguments:.*\bfolders\b/i.test(msg))
      ) {
        setErrorMsg(t(lang, 'remoteFoldersUnsupported', pm.machine));
      } else if (msg) {
        setErrorMsg(msg);
      }
    } finally {
      if (mountedProjectRef.current === expectedKey) {
        setLoading(false);
      }
    }
  }, [pm.name, pm.machine, projectSlug, lang, onLiveFoldersChange]);

  useEffect(() => {
    setLiveFolders(null);
    setErrorMsg('');
    setEditingAlias(null);
    setConfirmRemove(null);
    setAddFormOpen(false);
    setAddPath('');
    setAddAlias('');
    void fetchLiveFolders();
  }, [pm.name, projectSlug, fetchLiveFolders]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!addFormOpen) return;
    const timer = window.setTimeout(() => {
      addPathInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [addFormOpen]);

  useEffect(() => {
    if (!editingAlias) return;
    const timer = window.setTimeout(() => {
      aliasInputRef.current?.focus();
      aliasInputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [editingAlias?.target]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-directory-picker]')) return;
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (editingAlias) {
        setEditingAlias(null);
        return;
      }
      if (confirmRemove) {
        setConfirmRemove(null);
        return;
      }
      if (addFormOpen) {
        setAddFormOpen(false);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [editingAlias, confirmRemove, addFormOpen, onClose]);

  const applyFoldersMutation = useCallback(
    async (rawFolders: unknown) => {
      const nextList = normalizeFolderEntries(rawFolders);
      setLiveFolders(nextList);
      onLiveFoldersChange?.(nextList);
      patchPmRecord(pm, {
        folders: nextList,
        repo: nextList[0]?.path || '',
      });
      clearRepoFilesCache();
      setErrorMsg('');
      if (pm.machine) {
        await refreshRemote();
      } else {
        await refreshAll();
      }
    },
    [pm, onLiveFoldersChange, patchPmRecord, refreshRemote, refreshAll],
  );

  const handleAddFolder = useCallback(
    async (rawPath: string, rawAlias = '', clearForm = false) => {
      const cleanPath = String(rawPath ?? '').trim();
      const cleanAlias = String(rawAlias ?? '').trim();
      if (!projectSlug || !cleanPath || busyKey) return;

      const expectedKey = pm.name;
      setBusyKey('add');
      setErrorMsg('');
      try {
        const res = await tauriBridge.pmExec(
          projectFoldersAddArgv(projectSlug, cleanPath, { alias: cleanAlias || undefined }),
          pm.machine || null,
        );
        if (mountedProjectRef.current !== expectedKey) return;
        if (res.code !== 0) {
          if (pm.machine && isUnsupportedPmCommand(res)) {
            setErrorMsg(t(lang, 'remoteFoldersUnsupported', pm.machine));
          } else {
            setErrorMsg(extractCommandError(res));
          }
          return;
        }

        let parsedFolders: unknown = null;
        try {
          const parsed = JSON.parse(res.stdout || '{}') as { folders?: unknown };
          if (Array.isArray(parsed.folders)) {
            parsedFolders = parsed.folders;
          }
        } catch {
          /* ignore */
        }

        if (clearForm) {
          setAddPath('');
          setAddAlias('');
          setAddFormOpen(false);
        }

        if (Array.isArray(parsedFolders)) {
          await applyFoldersMutation(parsedFolders);
        } else {
          clearRepoFilesCache();
          if (pm.machine) {
            await refreshRemote();
          } else {
            await refreshAll();
          }
          await fetchLiveFolders();
        }
      } catch (err) {
        if (mountedProjectRef.current === expectedKey) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedProjectRef.current === expectedKey) {
          setBusyKey('');
        }
      }
    },
    [projectSlug, busyKey, pm.name, pm.machine, lang, applyFoldersMutation, refreshRemote, refreshAll, fetchLiveFolders],
  );

  const handleChooseLocalFolder = useCallback(async () => {
    if (busyKey || isRemote) return;
    setErrorMsg('');
    try {
      const picked = await tauriBridge.pickFolder(folders[0]?.path || undefined);
      if (picked) {
        await handleAddFolder(picked);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [busyKey, isRemote, folders, handleAddFolder]);

  const executeRemoveFolder = useCallback(
    async (folder: NormalizedProjectFolder, force: boolean) => {
      if (!projectSlug || busyKey) return;
      const target = folder.alias || folder.path;
      const expectedKey = pm.name;
      setBusyKey(`remove:${target}`);
      setErrorMsg('');
      try {
        const res = await tauriBridge.pmExec(
          projectFoldersRemoveArgv(projectSlug, target, { force }),
          pm.machine || null,
        );
        if (mountedProjectRef.current !== expectedKey) return;
        if (res.code !== 0) {
          if (pm.machine && isUnsupportedPmCommand(res)) {
            setErrorMsg(t(lang, 'remoteFoldersUnsupported', pm.machine));
            return;
          }
          const combinedErr = `${res.stderr || ''}\n${res.stdout || ''}`.trim();
          if (!force && /--force/i.test(combinedErr)) {
            const countMatch = /(\d+)\s+(?:active|个进行中)/.exec(combinedErr);
            setConfirmRemove({
              alias: folder.alias,
              path: folder.path,
              count: countMatch ? Number(countMatch[1]) : 1,
            });
            return;
          }
          setErrorMsg(extractCommandError(res));
          return;
        }

        setConfirmRemove(null);
        let parsedFolders: unknown = null;
        try {
          const parsed = JSON.parse(res.stdout || '{}') as { folders?: unknown };
          if (Array.isArray(parsed.folders)) {
            parsedFolders = parsed.folders;
          }
        } catch {
          /* ignore */
        }

        if (Array.isArray(parsedFolders)) {
          await applyFoldersMutation(parsedFolders);
        } else {
          const remaining = folders.filter((f) => f.path !== folder.path);
          await applyFoldersMutation(remaining);
        }
      } catch (err) {
        if (mountedProjectRef.current === expectedKey) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedProjectRef.current === expectedKey) {
          setBusyKey('');
        }
      }
    },
    [projectSlug, busyKey, pm.name, pm.machine, lang, folders, applyFoldersMutation],
  );

  const handleRequestRemove = useCallback(
    (folder: NormalizedProjectFolder) => {
      if (busyKey) return;
      const active = activeThreadsInFolder(projectTasks, folder);
      if (active.length > 0) {
        setConfirmRemove({ alias: folder.alias, path: folder.path, count: active.length });
        setEditingAlias(null);
        setErrorMsg('');
        return;
      }
      void executeRemoveFolder(folder, false);
    },
    [busyKey, projectTasks, executeRemoveFolder],
  );

  const handleCommitAlias = useCallback(async () => {
    if (!editingAlias || !projectSlug || busyKey) return;
    const nextAlias = editingAlias.value.trim();
    if (!nextAlias || nextAlias === editingAlias.original) {
      setEditingAlias(null);
      return;
    }

    const expectedKey = pm.name;
    setBusyKey(`rename:${editingAlias.target}`);
    setErrorMsg('');
    try {
      const res = await tauriBridge.pmExec(
        projectFoldersRenameAliasArgv(projectSlug, editingAlias.target, nextAlias),
        pm.machine || null,
      );
      if (mountedProjectRef.current !== expectedKey) return;
      if (res.code !== 0) {
        if (pm.machine && isUnsupportedPmCommand(res)) {
          setErrorMsg(t(lang, 'remoteFoldersUnsupported', pm.machine));
        } else {
          setErrorMsg(extractCommandError(res));
        }
        return;
      }

      setEditingAlias(null);
      let parsedFolders: unknown = null;
      try {
        const parsed = JSON.parse(res.stdout || '{}') as { folders?: unknown };
        if (Array.isArray(parsed.folders)) {
          parsedFolders = parsed.folders;
        }
      } catch {
        /* ignore */
      }

      if (Array.isArray(parsedFolders)) {
        await applyFoldersMutation(parsedFolders);
      } else {
        const patched = folders.map((f) =>
          f.alias === editingAlias.target ? { ...f, alias: nextAlias } : f,
        );
        await applyFoldersMutation(patched);
      }
    } catch (err) {
      if (mountedProjectRef.current === expectedKey) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedProjectRef.current === expectedKey) {
        setBusyKey('');
      }
    }
  }, [editingAlias, projectSlug, busyKey, pm.name, pm.machine, lang, folders, applyFoldersMutation]);

  const handleCopyPath = useCallback(async (folderPath: string) => {
    const ok = await copyTextToClipboard(folderPath);
    if (!ok) return;
    setCopiedPath(folderPath);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedPath((cur) => (cur === folderPath ? null : cur));
    }, 1500);
  }, []);

  const handleManualSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!addPath.trim()) return;
      void handleAddFolder(addPath, addAlias, true);
    },
    [addPath, addAlias, handleAddFolder],
  );

  const usePortal = Boolean(anchorRef) && typeof document !== 'undefined';

  const content = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t(lang, 'workspaceFolders', folders.length)}
      data-testid="workspace-folders-popover"
      className={[styles.popover, usePortal ? styles.popoverPortaled : '', 'no-drag']
        .filter(Boolean)
        .join(' ')}
      style={
        usePortal && portalPos
          ? { top: portalPos.top, left: portalPos.left, maxHeight: portalPos.maxHeight }
          : undefined
      }
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* Header */}
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.title}>{t(lang, 'workspaceFolders', folders.length)}</span>
          {loading ? <Loader2 size={12} className="spin-icon" aria-hidden="true" /> : null}
        </div>
        <span className={styles.subtitle}>{t(lang, 'workspaceFoldersSub')}</span>
      </div>

      {/* 0..N Equal-Status Folders List */}
      <div className={styles.list} data-testid="workspace-folders-list">
        {folders.length === 0 ? (
          <div className={styles.emptyRow} data-testid="folders-empty-state">
            <FolderPlus size={14} aria-hidden="true" />
            <span>{t(lang, 'noFoldersLinked')}</span>
          </div>
        ) : (
          folders.map((f) => {
            const isEditing = editingAlias?.target === f.alias;
            const isConfirming = confirmRemove?.alias === f.alias;
            const isRowBusy =
              busyKey === `remove:${f.alias}` ||
              busyKey === `remove:${f.path}` ||
              busyKey === `rename:${f.alias}`;
            const displayPath = isRemote ? f.path : shortPath(f.path, homeDir);
            const badgeText =
              f.exists === false
                ? t(lang, 'folderMissing')
                : f.git
                  ? f.default_branch
                    ? `git · ${f.default_branch}`
                    : 'git'
                  : t(lang, 'folderBadgeNonGit');
            const isCopied = copiedPath === f.path;

            return (
              <React.Fragment key={`${f.alias}:${f.path}`}>
                <div className={styles.folderRow} data-testid={`folder-row-${f.alias}`}>
                  <Folder
                    size={13.5}
                    aria-hidden="true"
                    className={[
                      styles.folderIcon,
                      f.exists === false ? styles.folderIconMissing : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  />

                  {isEditing ? (
                    <div className={styles.aliasEditWrap}>
                      <Input
                        ref={aliasInputRef}
                        size="sm"
                        value={editingAlias.value}
                        onChange={(e) =>
                          setEditingAlias((prev) =>
                            prev ? { ...prev, value: e.target.value } : null,
                          )
                        }
                        onKeyDown={(e) => {
                          if (isImeComposingKeyEvent(e)) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleCommitAlias();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            e.stopPropagation();
                            setEditingAlias(null);
                          }
                        }}
                        containerClassName={styles.aliasInputBox}
                        className={styles.monoInput}
                        data-testid="folder-alias-input"
                        disabled={Boolean(busyKey)}
                      />
                      <IconButton
                        icon={<Check size={12} />}
                        label={t(lang, 'saveName')}
                        size="xs"
                        variant="ghost"
                        data-testid="folder-alias-save"
                        onClick={() => void handleCommitAlias()}
                        disabled={Boolean(busyKey)}
                      />
                      <IconButton
                        icon={<X size={12} />}
                        label={t(lang, 'cancel')}
                        size="xs"
                        variant="ghost"
                        onClick={() => setEditingAlias(null)}
                        disabled={Boolean(busyKey)}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={styles.aliasBtn}
                      title={t(lang, 'folderAliasRenameTip')}
                      aria-label={`${f.alias} — ${t(lang, 'folderAliasRenameTip')}`}
                      data-testid={`folder-alias-${f.alias}`}
                      onClick={() => {
                        if (busyKey) return;
                        setConfirmRemove(null);
                        setErrorMsg('');
                        setEditingAlias({
                          target: f.alias,
                          original: f.alias,
                          value: f.alias,
                        });
                      }}
                    >
                      <span className={styles.aliasText}>{f.alias}</span>
                    </button>
                  )}

                  <span
                    className={[
                      styles.pathText,
                      f.exists === false ? styles.pathTextMissing : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    title={f.path}
                  >
                    {displayPath}
                  </span>

                  <Badge
                    variant={f.exists === false ? 'blocked' : 'muted'}
                    size="xs"
                    mono
                    data-testid={`folder-badge-${f.alias}`}
                  >
                    {badgeText}
                  </Badge>

                  <div className={styles.rowActions}>
                    <IconButton
                      icon={
                        isCopied ? (
                          <Check size={12} className={styles.copiedIcon} />
                        ) : (
                          <Copy size={12} />
                        )
                      }
                      label={isCopied ? t(lang, 'copiedFolderPath') : t(lang, 'copyFolderPathTip')}
                      size="xs"
                      variant="ghost"
                      data-testid={`folder-copy-${f.alias}`}
                      onClick={() => void handleCopyPath(f.path)}
                    />
                    {!isRemote && f.exists !== false ? (
                      <IconButton
                        icon={<ExternalLink size={12} />}
                        label={t(lang, 'revealFolderTip')}
                        size="xs"
                        variant="ghost"
                        data-testid={`folder-reveal-${f.alias}`}
                        onClick={() => void tauriBridge.revealInFinder(f.path)}
                      />
                    ) : null}
                    <IconButton
                      icon={<X size={12} />}
                      label={t(lang, 'unlinkFolderTip')}
                      size="xs"
                      variant="ghost"
                      loading={isRowBusy}
                      disabled={Boolean(busyKey) && !isRowBusy}
                      data-testid={`folder-remove-${f.alias}`}
                      onClick={() => handleRequestRemove(f)}
                    />
                  </div>
                </div>

                {isConfirming && confirmRemove ? (
                  <div className={styles.confirmBar} data-testid="folder-remove-confirm-bar">
                    <span className={styles.confirmText}>
                      {t(lang, 'unlinkFolderActiveWarn', f.alias, confirmRemove.count)}
                    </span>
                    <div className={styles.confirmActions}>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => setConfirmRemove(null)}
                        disabled={Boolean(busyKey)}
                      >
                        {t(lang, 'cancel')}
                      </Button>
                      <Button
                        variant="danger"
                        size="xs"
                        data-testid="folder-remove-confirm"
                        loading={isRowBusy}
                        onClick={() => void executeRemoveFolder(f, true)}
                      >
                        {t(lang, 'unlinkAnyway')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </React.Fragment>
            );
          })
        )}
      </div>

      {/* Inline Manual / Remote Add Folder Form */}
      {addFormOpen ? (
        <form
          className={styles.addForm}
          data-testid="folder-add-form"
          onSubmit={handleManualSubmit}
        >
          <div className={styles.addFormRow}>
            <Input
              ref={addPathInputRef}
              size="sm"
              value={addPath}
              onChange={(e) => {
                setAddPath(e.target.value);
                if (errorMsg) setErrorMsg('');
              }}
              placeholder={
                pm.machine
                  ? t(lang, 'enterRemotePath', pm.machine)
                  : t(lang, 'folderPathPlaceholder')
              }
              aria-label={
                pm.machine
                  ? t(lang, 'enterRemotePath', pm.machine)
                  : t(lang, 'folderPathPlaceholder')
              }
              containerClassName={styles.addPathField}
              className={styles.monoInput}
              data-testid="folder-add-path-input"
              disabled={busyKey === 'add'}
            />
            {browseViaGateway && <DirectoryBrowser key={pm.name} machine={pm.machine} lang={lang}
              disabled={Boolean(busyKey)} initialPath={addPath || folders[0]?.path}
              onSelect={path => { setAddPath(path); void handleAddFolder(path, addAlias, true); }} />}
          </div>
          <div className={styles.addFormRow}>
            <Input
              size="sm"
              value={addAlias}
              onChange={(e) => setAddAlias(e.target.value)}
              placeholder={t(lang, 'folderAliasPlaceholder')}
              aria-label={t(lang, 'folderAliasPlaceholder')}
              containerClassName={styles.addAliasField}
              className={styles.monoInput}
              data-testid="folder-add-alias-input"
              disabled={busyKey === 'add'}
            />
            <div className={styles.confirmActions}>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  setAddFormOpen(false);
                  setAddPath('');
                  setAddAlias('');
                }}
                disabled={busyKey === 'add'}
              >
                {t(lang, 'cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="xs"
                loading={busyKey === 'add'}
                disabled={!addPath.trim() || Boolean(busyKey)}
                data-testid="folder-add-submit-btn"
              >
                {t(lang, 'addBtn')}
              </Button>
            </div>
          </div>
        </form>
      ) : null}

      {/* Error Notice */}
      {errorMsg ? (
        <div role="alert" className={styles.errorBar} data-testid="folders-error">
          <span className={styles.errorText}>{errorMsg}</span>
          <IconButton
            icon={<X size={11} />}
            label={t(lang, 'close')}
            size="xs"
            variant="ghost"
            onClick={() => setErrorMsg('')}
          />
        </div>
      ) : null}

      {/* Footer: Multi-git hint & Add Folder triggers */}
      <div className={styles.footer}>
        <span className={styles.footerHint}>
          {gitCount >= 2 ? t(lang, 'multiGitDispatchHint', gitCount) : ''}
        </span>
        <div className={styles.footerButtons}>
          {browseViaGateway ? (
            <Button
              variant="secondary"
              size="xs"
              leftIcon={<Plus size={12} />}
              loading={busyKey === 'add' && !addFormOpen}
              disabled={Boolean(busyKey)}
              data-testid="folder-add-remote-toggle-btn"
              onClick={() => {
                setAddFormOpen((prev) => !prev);
                setErrorMsg('');
              }}
            >
              {pm.machine ? t(lang, 'addFolderOn', pm.machine) : t(lang, 'chooseFolder')}
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                size="xs"
                disabled={Boolean(busyKey)}
                data-testid="folder-manual-toggle-btn"
                onClick={() => {
                  setAddFormOpen((prev) => !prev);
                  setErrorMsg('');
                }}
              >
                {t(lang, 'enterPath')}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                leftIcon={<Plus size={12} />}
                loading={busyKey === 'add' && !addFormOpen}
                disabled={Boolean(busyKey)}
                data-testid="folder-choose-local-btn"
                onClick={() => void handleChooseLocalFolder()}
              >
                {t(lang, 'chooseFolder')}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return usePortal ? createPortal(content, document.body) : content;
};

export default WorkspaceFoldersPopover;
