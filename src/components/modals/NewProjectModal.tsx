import { DirectoryBrowser } from '../ui/DirectoryBrowser';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Folder, Plus, Server, Trash2 } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord } from '../../bridge/types';
import {
  addProjectFolder,
  buildNewProjectMachineOptions,
  buildStartProjectArgs,
  type CoordinatorAgentKind,
  extractFolderBasename,
  findExistingOpenTasksForNewProject,
  getAgentModelPresetsForMachine,
  getCoordinatorAgentOptionsForMachine,
  mergeDraftFolderPaths,
  needsRemoteSpaceAttach,
  type NewProjectFolderEntry,
  normalizeProviderCatalog,
  parseStartProjectStdout,
  removeProjectFolder,
  resolveCreatedProjectTarget,
  resolveMachineProviderCatalog,
  t,
  validateNewProjectName,
} from '../../domain';
import { useApp } from '../../state/AppContext';

export type { CoordinatorAgentKind };

function CloseIcon({ size = 15 }: { size?: number }) {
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
    >
      <path d="M18 6L6 18M6 6l12 12" />
    </svg>
  );
}

function SpinnerIcon({ size = 14 }: { size?: number }) {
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

export function NewProjectModal() {
  const {
    newProjectOpen,
    setNewProjectOpen,
    bootstrap,
    localState,
    remoteStates,
    mergedState,
    machines,
    setupStatus,
    lang,
    refreshAll,
    refreshRemote,
    selectProject,
  } = useApp();

  const [selectedMachine, setSelectedMachine] = useState<string>('');
  const [folders, setFolders] = useState<NewProjectFolderEntry[]>([]);
  const [folderDraft, setFolderDraft] = useState<string>('');
  const [projectName, setProjectName] = useState<string>('');
  const [nameManuallyEdited, setNameManuallyEdited] = useState<boolean>(false);
  const [nameTouched, setNameTouched] = useState<boolean>(false);
  const [agentKind, setAgentKind] = useState<CoordinatorAgentKind>('claude');
  const [model, setModel] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (newProjectOpen) {
      setSelectedMachine('');
      setFolders([]);
      setFolderDraft('');
      setProjectName('');
      setNameManuallyEdited(false);
      setNameTouched(false);
      setAgentKind('claude');
      setModel('');
      setBusy(false);
      setErrorMsg('');
      const timer = window.setTimeout(() => nameInputRef.current?.focus(), 40);
      return () => window.clearTimeout(timer);
    }
  }, [newProjectOpen]);

  const activeRemoteHost = tauriBridge.isRemoteModeActive()
    ? tauriBridge.getActiveRemoteHost()
    : null;
  const hostLabel = activeRemoteHost?.name || (lang === 'zh' ? '本机' : 'Local');

  const machineOptions = useMemo(
    () =>
      buildNewProjectMachineOptions({
        machines,
        pms: mergedState.pms,
        quickSessions: mergedState.quick_sessions,
        hostLabel,
        hostConnected: true,
      }),
    [machines, mergedState.pms, mergedState.quick_sessions, hostLabel],
  );

  const selectedMachineOption = useMemo(
    () => machineOptions.find((m) => m.value === selectedMachine) ?? machineOptions[0],
    [machineOptions, selectedMachine],
  );

  const effectiveFolders = useMemo(
    () => mergeDraftFolderPaths(folders, folderDraft),
    [folders, folderDraft],
  );

  const derivedFolderName = useMemo(
    () => extractFolderBasename(effectiveFolders[0] ?? ''),
    [effectiveFolders],
  );

  const nameValidation = useMemo(
    () =>
      validateNewProjectName(projectName, lang, {
        pms: mergedState.pms,
        machine: selectedMachine,
        fallbackFromFolder: derivedFolderName,
      }),
    [projectName, lang, mergedState.pms, selectedMachine, derivedFolderName],
  );

  const existingOpenTasks = useMemo(
    () =>
      findExistingOpenTasksForNewProject({
        projectName: nameValidation.name,
        folders: effectiveFolders,
        machine: selectedMachine,
        pms: mergedState.pms,
        tasks: mergedState.tasks,
      }),
    [nameValidation.name, effectiveFolders, selectedMachine, mergedState.pms, mergedState.tasks],
  );

  const selectedProviderCatalog = useMemo(() => {
    const fromMerged = resolveMachineProviderCatalog(mergedState, selectedMachine);
    if (fromMerged) return fromMerged;
    const rawFallback = selectedMachine
      ? remoteStates?.[selectedMachine]?.provider_catalog
      : localState?.provider_catalog;
    return normalizeProviderCatalog(rawFallback);
  }, [mergedState, selectedMachine, localState, remoteStates]);

  const agentOptions = useMemo(
    () =>
      getCoordinatorAgentOptionsForMachine({
        machine: selectedMachine,
        providerCatalog: selectedProviderCatalog,
      }),
    [selectedMachine, selectedProviderCatalog],
  );

  const effectiveAgentKind = useMemo<CoordinatorAgentKind>(
    () => (agentOptions.some((opt) => opt.kind === agentKind) ? agentKind : 'claude'),
    [agentOptions, agentKind],
  );

  useEffect(() => {
    if (effectiveAgentKind !== agentKind) {
      setAgentKind(effectiveAgentKind);
      setModel('');
    }
  }, [effectiveAgentKind, agentKind]);

  const modelPresets = useMemo(
    () =>
      getAgentModelPresetsForMachine({
        kind: effectiveAgentKind,
        machine: selectedMachine,
        pms: mergedState.pms,
        tasks: mergedState.tasks,
        quickSessions: mergedState.quick_sessions,
        providerCatalog: selectedProviderCatalog,
      }),
    [
      effectiveAgentKind,
      selectedMachine,
      mergedState.pms,
      mergedState.tasks,
      mergedState.quick_sessions,
      selectedProviderCatalog,
    ],
  );

  const canBrowseLocalFolder =
    !selectedMachine && tauriBridge.isTauri() && !tauriBridge.isRemoteModeActive();

  const handleClose = useCallback(() => {
    if (busy) return;
    setNewProjectOpen(false);
  }, [busy, setNewProjectOpen]);

  const handleAddFolder = useCallback((path: string) => {
    const clean = path.trim();
    if (!clean || busy) return;
    const nextFolders = addProjectFolder(folders, clean);
    setFolders(nextFolders);
    setFolderDraft('');
    setErrorMsg('');
    if (!nameManuallyEdited && !projectName.trim() && nextFolders.length > 0) {
      const autoName = extractFolderBasename(nextFolders[0].path);
      if (autoName) setProjectName(autoName);
    }
  }, [busy, folders, nameManuallyEdited, projectName]);

  const handleRemoveFolder = useCallback(
    (path: string) => {
      if (busy) return;
      const prevAuto = extractFolderBasename(folders[0]?.path ?? '');
      const next = removeProjectFolder(folders, path);
      setFolders(next);
      if (!nameManuallyEdited && projectName.trim() === prevAuto) {
        setProjectName(extractFolderBasename(next[0]?.path ?? ''));
      }
    },
    [busy, folders, nameManuallyEdited, projectName],
  );

  const handlePickFolder = useCallback(async () => {
    if (busy || !canBrowseLocalFolder) return;
    setErrorMsg('');
    try {
      const picked = await tauriBridge.pickFolder(
        folders[folders.length - 1]?.path || bootstrap?.homeDir || undefined,
      );
      if (!picked) return;
      const nextFolders = addProjectFolder(folders, picked);
      setFolders(nextFolders);
      if (!nameManuallyEdited && !projectName.trim()) {
        const autoName = extractFolderBasename(picked);
        if (autoName) setProjectName(autoName);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [busy, canBrowseLocalFolder, folders, bootstrap?.homeDir, nameManuallyEdited, projectName]);

  const handleAgentKindChange = useCallback((nextKind: CoordinatorAgentKind) => {
    setAgentKind(nextKind);
    setModel('');
  }, []);

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      if (busy) return;

      setNameTouched(true);
      if (!nameValidation.ok) {
        setErrorMsg(nameValidation.error);
        return;
      }

      const finalFolders = mergeDraftFolderPaths(folders, folderDraft);
      const args = buildStartProjectArgs({
        name: nameValidation.name,
        folders: finalFolders,
        kind: effectiveAgentKind,
        model,
        machine: selectedMachine,
      });

      setBusy(true);
      setErrorMsg('');

      try {
        const res = await tauriBridge.pmExec(args, selectedMachine || null, null);
        if (res.code !== 0) {
          const detail =
            (res.stderr || res.stdout || '').trim().split('\n').filter(Boolean).pop() ||
            `pm start exited with code ${res.code}`;
          setErrorMsg(detail);
          setBusy(false);
          return;
        }

        const parsed = parseStartProjectStdout(res.stdout);

        // Stage 2 for remote hc machines: bind 1:1 Herdr Space (hc label + herdr-app rename + remote pm project set-space)
        if (needsRemoteSpaceAttach(selectedMachine)) {
          const createdTerminal = String(parsed?.terminal ?? '').trim();
          const createdDisplay = String(parsed?.display_name ?? '').trim() || nameValidation.name;
          const createdSlug = String(parsed?.slug ?? '').trim() || undefined;
          if (!createdTerminal) {
            await Promise.all([refreshAll(), refreshRemote()]);
            setErrorMsg(
              lang === 'zh'
                ? `项目已在 ${selectedMachine} 启动，但未返回终端地址，无法自动挂载 Herdr Space。`
                : `Project started on ${selectedMachine}, but no terminal address was returned to attach its Herdr Space.`,
            );
            setBusy(false);
            return;
          }
          try {
            await tauriBridge.hcAttachRemoteSpace({
              machine: selectedMachine,
              terminal: createdTerminal,
              displayName: createdDisplay,
              slug: createdSlug,
            });
          } catch (attachErr) {
            await Promise.all([refreshAll(), refreshRemote()]);
            const detail = attachErr instanceof Error ? attachErr.message : String(attachErr);
            setErrorMsg(
              lang === 'zh'
                ? `项目已在 ${selectedMachine} 启动，但挂载 Herdr Space 失败：${detail}`
                : `Project started on ${selectedMachine}, but attaching Herdr Space failed: ${detail}`,
            );
            setBusy(false);
            return;
          }
        }

        await Promise.all([refreshAll(), refreshRemote()]);

        let latestPms: PmRecord[] = mergedState.pms;
        if (!parsed?.name) {
          try {
            if (selectedMachine) {
              const remotes = await tauriBridge.pmRemoteStates();
              const mState = remotes?.[selectedMachine];
              if (mState && Array.isArray(mState.pms)) {
                latestPms = mState.pms.map((p) => ({
                  ...p,
                  machine: selectedMachine,
                  name: p.name.startsWith(`${selectedMachine}/`)
                    ? p.name
                    : `${selectedMachine}/${p.name}`,
                }));
              }
            } else {
              const latest = await tauriBridge.pmState();
              if (latest && Array.isArray(latest.pms)) {
                latestPms = latest.pms;
              }
            }
          } catch {
            /* fallback to computed target */
          }
        }

        const target = resolveCreatedProjectTarget({
          parsed,
          machine: selectedMachine,
          fallbackName: nameValidation.name,
          folders: finalFolders,
          latestPms,
        });

        if (target.pmKey) {
          selectProject(target.pmKey);
        }
        setNewProjectOpen(false);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setBusy(false);
      }
    },
    [
      busy,
      nameValidation,
      folders,
      folderDraft,
      effectiveAgentKind,
      model,
      selectedMachine,
      lang,
      refreshAll,
      refreshRemote,
      mergedState.pms,
      selectProject,
      setNewProjectOpen,
    ],
  );

  useEffect(() => {
    if (!newProjectOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-directory-picker]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        void handleSubmit();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [newProjectOpen, handleClose, handleSubmit]);

  if (!newProjectOpen) return null;

  const canSubmit = nameValidation.ok && !busy && Boolean(selectedMachineOption?.connected ?? true);
  const zh = lang === 'zh';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="dudu-new-project-title"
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
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="animate-fade-in"
        style={{
          width: '100%',
          maxWidth: 520,
          maxHeight: 'calc(100dvh - 40px)',
          overflowY: 'auto',
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-modal)',
          boxShadow: 'var(--shadow-float)',
          padding: '20px 22px',
          display: 'flex',
          flexDirection: 'column',
          gap: 15,
          color: 'var(--foreground)',
        }}
      >
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2
            id="dudu-new-project-title"
            style={{
              margin: 0,
              fontSize: 16.5,
              fontWeight: 600,
              letterSpacing: '-0.01em',
            }}
          >
            {t(lang, 'newProject')}
          </h2>
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            title={zh ? '取消 (Esc)' : 'Cancel (Esc)'}
            aria-label={zh ? '关闭' : 'Close'}
            style={{
              width: 28,
              height: 28,
              borderRadius: 'var(--radius-md)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--muted)',
            }}
          >
            <CloseIcon size={15} />
          </button>
        </div>

        {/* 1. Target Machine (when remote machines exist) */}
        {machineOptions.length > 1 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--muted)' }}>
                {zh ? '目标机器' : 'Target machine'}
              </span>
              <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                {selectedMachine ? `ssh:${selectedMachine}` : hostLabel}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-label={zh ? '目标机器' : 'Target machine'}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}
            >
              {machineOptions.map((m) => {
                const selected = m.value === selectedMachine;
                return (
                  <button
                    key={m.value || '__local__'}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={busy || (!m.isHost && !m.connected)}
                    onClick={() => {
                      setSelectedMachine(m.value);
                      setModel('');
                      setErrorMsg('');
                    }}
                    style={{
                      height: 32,
                      padding: '0 11px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: selected ? 'var(--raised)' : 'var(--background)',
                      border: `1px solid ${selected ? 'var(--accent)' : 'var(--border)'}`,
                      color: selected ? 'var(--foreground)' : 'var(--muted)',
                      opacity: !m.isHost && !m.connected ? 0.5 : 1,
                      fontSize: 12.5,
                      fontWeight: selected ? 600 : 400,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <span
                      style={{
                        width: 6.5,
                        height: 6.5,
                        borderRadius: '999px',
                        backgroundColor: m.connected ? 'var(--ansi2)' : 'var(--dim)',
                        flexShrink: 0,
                      }}
                    />
                    <Server size={12} style={{ opacity: 0.7 }} />
                    <span>{m.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 2. Project Name */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <label
              htmlFor="dudu-new-name-input"
              style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--muted)' }}
            >
              {zh ? '项目名称' : 'Project name'}
            </label>
            <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
              {effectiveFolders.length === 0
                ? zh
                  ? '零目录项目也可直接创建'
                  : 'Ready even with 0 folders'
                : nameValidation.name
                  ? `space: "${nameValidation.name}"`
                  : ''}
            </span>
          </div>
          <input
            ref={nameInputRef}
            id="dudu-new-name-input"
            type="text"
            value={projectName}
            disabled={busy}
            onChange={(e) => {
              setProjectName(e.target.value);
              setNameManuallyEdited(Boolean(e.target.value.trim()));
              setNameTouched(true);
              setErrorMsg('');
            }}
            onBlur={() => setNameTouched(true)}
            placeholder={
              derivedFolderName || (zh ? '输入项目名，或添加文件夹自动填充' : 'Enter name or auto-fill from folder')
            }
            style={{
              height: 38,
              padding: '0 11px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--background)',
              border: `1px solid ${nameTouched && !nameValidation.ok ? 'var(--ansi1)' : 'var(--border)'}`,
              outline: 'none',
              fontSize: 13.5,
              color: 'var(--foreground)',
            }}
          />
          {nameTouched && !nameValidation.ok && (
            <div style={{ fontSize: 12, color: 'var(--ansi1)' }}>{nameValidation.error}</div>
          )}
        </div>

        {/* 3. Workspace Folders (0..N equal folders) */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <label
              htmlFor="dudu-new-repo-input"
              style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--muted)' }}
            >
              {selectedMachine
                ? zh
                  ? `${selectedMachine} 上的工作区文件夹`
                  : `Folders on ${selectedMachine}`
                : zh
                  ? '工作区文件夹'
                  : 'Workspace folders'}
            </label>
            <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
              {effectiveFolders.length > 0
                ? zh
                  ? `可选 · 已关联 ${effectiveFolders.length} 个`
                  : `Optional · ${effectiveFolders.length} linked`
                : zh
                  ? '可选 · 暂关联 0 个'
                  : 'Optional · 0 linked'}
            </span>
          </div>

          {folders.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {folders.map((entry) => (
                <div
                  key={entry.path}
                  style={{
                    height: 34,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-lg)',
                    backgroundColor: 'var(--background)',
                    border: '1px solid var(--border)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <Folder size={13.5} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                  <span
                    className="font-mono"
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 12,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {entry.path}
                  </span>
                  <span
                    style={{
                      fontSize: 11,
                      padding: '1px 6px',
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--raised)',
                      color: 'var(--muted)',
                      flexShrink: 0,
                    }}
                  >
                    {entry.alias}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleRemoveFolder(entry.path)}
                    aria-label={zh ? '移除文件夹' : 'Remove folder'}
                    style={{ color: 'var(--dim)', display: 'inline-flex' }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <div
              style={{
                flex: 1,
                minWidth: 0,
                height: 38,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '0 11px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--background)',
                border: '1px solid var(--border)',
              }}
            >
              <Folder size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
              <input
                id="dudu-new-repo-input"
                type="text"
                value={folderDraft}
                disabled={busy}
                onChange={(e) => {
                  setFolderDraft(e.target.value);
                  setErrorMsg('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && folderDraft.trim()) {
                    e.preventDefault();
                    handleAddFolder(folderDraft);
                  }
                }}
                placeholder={
                  selectedMachine
                    ? zh
                      ? `${selectedMachine} 路径，如 ~/project/repos/app`
                      : `Path on ${selectedMachine}, e.g. ~/project/repos/app`
                    : zh
                      ? '~/project/my-app（可留空或添加多个）'
                      : '~/project/my-app (optional, repeatable)'
                }
                className="font-mono"
                style={{
                  flex: 1,
                  minWidth: 0,
                  border: 'none',
                  outline: 'none',
                  background: 'transparent',
                  fontSize: 12.5,
                  color: 'var(--foreground)',
                }}
              />
            </div>

            <button
              type="button"
              onClick={() => handleAddFolder(folderDraft)}
              disabled={busy || !folderDraft.trim()}
              style={{
                height: 38,
                padding: '0 11px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--raised)',
                border: '1px solid var(--border)',
                color: folderDraft.trim() ? 'var(--foreground)' : 'var(--dim)',
                fontSize: 12.5,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
              }}
            >
              <Plus size={13} />
              <span>{zh ? '添加' : 'Add'}</span>
            </button>

            {canBrowseLocalFolder ? (
              <button
                type="button"
                onClick={() => void handlePickFolder()}
                disabled={busy}
                style={{
                  height: 38,
                  padding: '0 13px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--raised)',
                  border: '1px solid var(--border)',
                  color: 'var(--foreground)',
                  fontSize: 12.5,
                  fontWeight: 500,
                  flexShrink: 0,
                }}
              >
                {zh ? '选择文件夹…' : 'Browse…'}
              </button>
            ) : (
              <DirectoryBrowser key={selectedMachine} machine={selectedMachine || null} lang={lang}
                disabled={busy} initialPath={folderDraft || folders[folders.length - 1]?.path} onSelect={handleAddFolder} />
            )}
          </div>

          {existingOpenTasks.length > 0 && (
            <div
              style={{
                marginTop: 2,
                padding: '6px 10px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'color-mix(in srgb, var(--ansi3) 12%, transparent)',
                color: 'var(--ansi3)',
                fontSize: 12,
                lineHeight: 1.45,
              }}
            >
              {zh
                ? `台账里已有「${nameValidation.name}」的 ${existingOpenTasks.length} 件未完线程，新启动的 PM 会自动接手。`
                : `Ledger already has ${existingOpenTasks.length} open ${
                    existingOpenTasks.length === 1 ? 'thread' : 'threads'
                  } for "${nameValidation.name}" — the new PM will pick them up.`}
            </div>
          )}
        </div>

        {/* 4. Coordinator Agent Kind */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--muted)' }}>
            {zh ? '协调者 Agent' : 'Coordinator agent'}
          </span>
          <div
            role="radiogroup"
            aria-label={zh ? '协调者 Agent' : 'Coordinator agent'}
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
              gap: 4,
              padding: 3,
              borderRadius: 'var(--radius-xl)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border)',
            }}
          >
            {agentOptions.map((opt) => {
              const selected = opt.kind === effectiveAgentKind;
              const agentFacts = !selectedMachine ? setupStatus?.agents?.[opt.kind] : undefined;
              const detected = agentFacts ? agentFacts.detected : undefined;
              const renamed = opt.label.trim().toLowerCase() !== String(opt.kind).trim().toLowerCase();
              const baseTitle = renamed ? `${opt.label} (${opt.kind})` : opt.label;

              return (
                <button
                  key={opt.kind}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-provider-kind={opt.kind}
                  disabled={busy}
                  onClick={() => handleAgentKindChange(opt.kind)}
                  title={
                    detected === false
                      ? `${baseTitle} (${zh ? '本机未检测到配置目录' : 'not detected locally'})`
                      : baseTitle
                  }
                  style={{
                    height: 32,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-md)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    fontSize: 12.5,
                    fontWeight: selected ? 600 : 400,
                    backgroundColor: selected ? 'var(--raised)' : 'transparent',
                    color: selected ? 'var(--foreground)' : 'var(--muted)',
                    transition: 'background-color 130ms ease, color 130ms ease',
                  }}
                >
                  <span
                    style={{
                      width: 6.5,
                      height: 6.5,
                      borderRadius: '999px',
                      backgroundColor: selected ? opt.accentColor : 'var(--dim)',
                      opacity: detected === false && !selected ? 0.45 : 1,
                      flexShrink: 0,
                    }}
                  />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {opt.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 5. Optional Model */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <label
              htmlFor="dudu-new-model-input"
              style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--muted)' }}
            >
              {zh ? '模型（可选）' : 'Model (optional)'}
            </label>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {modelPresets.map((preset) => {
                const active = model.trim() === preset.value;
                const displayLabel = zh && preset.labelZh ? preset.labelZh : preset.label;
                return (
                  <button
                    key={preset.value || '__default__'}
                    type="button"
                    disabled={busy}
                    onClick={() => setModel(preset.value)}
                    title={preset.value || displayLabel}
                    style={{
                      height: 22,
                      maxWidth: '100%',
                      padding: '0 7px',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 11,
                      fontWeight: active ? 600 : 400,
                      backgroundColor: active ? 'var(--selected)' : 'var(--background)',
                      border: `1px solid ${active ? 'var(--accent)' : 'var(--border-subtle)'}`,
                      color: active ? 'var(--foreground)' : 'var(--muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {displayLabel}
                  </button>
                );
              })}
            </div>
          </div>

          <input
            id="dudu-new-model-input"
            type="text"
            value={model}
            disabled={busy}
            onChange={(e) => setModel(e.target.value)}
            placeholder={
              zh
                ? '留空使用默认模型，或输入模型名（如 opus / sonnet / gpt-5）'
                : 'Leave blank for default, or enter model ID (e.g. opus, sonnet, gpt-5)'
            }
            className="font-mono"
            style={{
              height: 34,
              padding: '0 11px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border)',
              outline: 'none',
              fontSize: 12.5,
              color: 'var(--foreground)',
            }}
          />
        </div>

        {/* Error Display */}
        {errorMsg && (
          <div
            role="alert"
            className="selectable-text"
            style={{
              padding: '8px 11px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
              border: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
              color: 'var(--ansi1)',
              fontSize: 12.5,
              lineHeight: 1.45,
              wordBreak: 'break-word',
            }}
          >
            {zh ? `启动失败：${errorMsg}` : `Failed to start PM: ${errorMsg}`}
          </div>
        )}

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingTop: 4,
            gap: 10,
          }}
        >
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            {busy
              ? zh
                ? '正在通过 herdr-core 启动 PM 会话…'
                : 'Starting PM session via herdr-core…'
              : zh
                ? 'PM 将在后台启动并打开对话视图'
                : 'Starts PM in background and opens conversation'}
          </span>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              onClick={handleClose}
              disabled={busy}
              style={{
                height: 34,
                padding: '0 12px',
                borderRadius: 'var(--radius-lg)',
                color: 'var(--muted)',
                fontSize: 13,
              }}
            >
              {zh ? '取消' : 'Cancel'}
            </button>

            <button
              type="submit"
              disabled={!canSubmit}
              style={{
                height: 34,
                padding: '0 14px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: canSubmit ? 'var(--solid)' : 'var(--raised)',
                color: canSubmit ? 'var(--solid-fg)' : 'var(--dim)',
                fontSize: 13,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                opacity: canSubmit ? 1 : 0.65,
              }}
            >
              {busy && <SpinnerIcon size={13} />}
              <span>{busy ? (zh ? '正在创建…' : 'Starting…') : zh ? '创建 · ⌘↵' : 'Create · ⌘↵'}</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

export default NewProjectModal;
