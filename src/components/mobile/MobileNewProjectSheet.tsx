import { DirectoryBrowser } from '../ui/DirectoryBrowser';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, Folder, Loader2, Plus, Server, Trash2, X } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord } from '../../bridge/types';
import {
  addProjectFolder,
  buildNewProjectMachineOptions,
  buildStartProjectArgs,
  COORDINATOR_AGENT_OPTIONS,
  type CoordinatorAgentKind,
  extractFolderBasename,
  findExistingOpenTasksForNewProject,
  getAgentModelPresetsForMachine,
  mergeDraftFolderPaths,
  needsRemoteSpaceAttach,
  type NewProjectFolderEntry,
  parseStartProjectStdout,
  removeProjectFolder,
  resolveCreatedProjectTarget,
  t,
  validateNewProjectName,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { attachMobileSheetDrag } from './mobileGestures';
import { isHostReachable, type MobileConnectionStatus, type RemoteHostRecord } from './mobileHostAdapter';
import { useMobileKeyboard } from './useMobileKeyboard';

export interface MobileNewProjectCreatedPayload {
  pmKey: string;
  slug: string;
  machine: string;
  displayName: string;
}

export interface MobileNewProjectSheetProps {
  open: boolean;
  activeHost: RemoteHostRecord | null;
  connectionStatus: MobileConnectionStatus;
  portalContainer?: HTMLElement | null;
  onClose: () => void;
  onCreated: (created: MobileNewProjectCreatedPayload) => void;
}

export const MobileNewProjectSheet: React.FC<MobileNewProjectSheetProps> = ({
  open,
  activeHost,
  connectionStatus,
  portalContainer = null,
  onClose,
  onCreated,
}) => {
  const {
    projectChats,
    mergedState,
    machines,
    setupStatus,
    lang,
    refreshAll,
    refreshRemote,
  } = useApp();

  const zh = lang === 'zh';
  const [selectedMachine, setSelectedMachine] = useState<string>('');
  const [projectName, setProjectName] = useState<string>('');
  const [nameManuallyEdited, setNameManuallyEdited] = useState<boolean>(false);
  const [nameTouched, setNameTouched] = useState<boolean>(false);
  const [folders, setFolders] = useState<NewProjectFolderEntry[]>([]);
  const [folderDraft, setFolderDraft] = useState<string>('');
  const [agentKind, setAgentKind] = useState<CoordinatorAgentKind>('claude');
  const [model, setModel] = useState<string>('');
  const [started, setStarted] = useState<{ name: string; parsed: ReturnType<typeof parseStartProjectStdout>; attached: boolean; spaceId?: string } | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const keyboard = useMobileKeyboard(open);

  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Reset form each time sheet opens
  useEffect(() => {
    if (!open) return;
    setStarted(null);
    setSelectedMachine('');
    setProjectName('');
    setNameManuallyEdited(false);
    setNameTouched(false);
    setFolders([]);
    setFolderDraft('');
    setAgentKind('claude');
    setModel('');
    setBusy(false);
    setErrorMsg('');
  }, [open]);

  // Drag-to-dismiss on header handle (disabled while submitting)
  useEffect(() => {
    if (!open) return;
    const surfaceEl = surfaceRef.current;
    if (!surfaceEl) return;
    return attachMobileSheetDrag({
      surfaceEl,
      backdropEl: backdropRef.current,
      multiDetent: false,
      onDismiss: () => {
        if (!busyRef.current) onCloseRef.current();
      },
    });
  }, [open]);

  // Escape key closes sheet (desktop browser preview / hardware keyboard on iPad)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-directory-picker]')) return;
      if (e.key === 'Escape' && !busyRef.current) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  const machineOptions = useMemo(
    () =>
      buildNewProjectMachineOptions({
        machines,
        pms: mergedState.pms,
        quickSessions: mergedState.quick_sessions,
        hostLabel: activeHost?.name || 'Local',
        hostConnected: isHostReachable(connectionStatus),
      }),
    [machines, mergedState.pms, mergedState.quick_sessions, activeHost?.name, connectionStatus],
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

  const modelPresets = useMemo(
    () =>
      getAgentModelPresetsForMachine({
        kind: agentKind,
        machine: selectedMachine,
        pms: mergedState.pms,
        tasks: mergedState.tasks,
        quickSessions: mergedState.quick_sessions,
      }),
    [agentKind, selectedMachine, mergedState.pms, mergedState.tasks, mergedState.quick_sessions],
  );

  const handleClose = useCallback(() => {
    if (busy) return;
    onClose();
  }, [busy, onClose]);

  const handleAddFolder = useCallback((path: string) => {
    const clean = path.trim();
    if (!clean || busy) return;
    const nextFolders = addProjectFolder(folders, clean);
    setFolders(nextFolders);
    setFolderDraft('');
    setErrorMsg('');
    if (!nameManuallyEdited && !projectName.trim() && nextFolders.length > 0) {
      const autoName = extractFolderBasename(nextFolders[0].path);
      if (autoName) {
        setProjectName(autoName);
      }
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

  const handleSelectMachine = useCallback(
    (nextMachine: string) => {
      if (busy) return;
      setSelectedMachine(nextMachine);
      setModel('');
      setErrorMsg('');
    },
    [busy],
  );

  const handleSelectKind = useCallback(
    (nextKind: CoordinatorAgentKind) => {
      if (busy) return;
      setAgentKind(nextKind);
      setModel('');
      setErrorMsg('');
    },
    [busy],
  );

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      if (busyRef.current) return;

      setNameTouched(true);
      if (!started && !nameValidation.ok) {
        setErrorMsg(nameValidation.error);
        nameInputRef.current?.focus();
        return;
      }

      const name = started?.name ?? nameValidation.name;
      const finalFolders = mergeDraftFolderPaths(folders, folderDraft);
      const args = buildStartProjectArgs({
        name,
        folders: finalFolders,
        kind: agentKind,
        model,
        machine: selectedMachine,
      });

      busyRef.current = true;
      setBusy(true);
      setErrorMsg('');

      try {
        projectChats.assertCurrentHost();
        let parsed = started?.parsed ?? null;
        if (!started) {
          const res = await tauriBridge.pmExec(args, selectedMachine || null, null);
          if (res.code !== 0) throw new Error((res.stderr || res.stdout || '').trim() || `pm start exited with code ${res.code}`);
          projectChats.assertCurrentHost();
          parsed = parseStartProjectStdout(res.stdout);
          setStarted({ name, parsed, attached: false });
        }

        // Stage 2 for remote hc machines: bind 1:1 Herdr Space (hc label + herdr-app rename + remote pm project set-space)
        if (needsRemoteSpaceAttach(selectedMachine) && !started?.attached) {
          const createdTerminal = String(parsed?.terminal ?? '').trim();
          const createdDisplay = String(parsed?.display_name ?? '').trim() || name;
          const createdSlug = resolveCreatedProjectTarget({
            parsed, machine: selectedMachine, fallbackName: name, folders: finalFolders, latestPms: mergedState.pms,
          }).slug;
          if (!createdTerminal && !started) {
            await Promise.all([refreshAll(), refreshRemote()]);
            setErrorMsg(
              zh
                ? `项目已在 ${selectedMachine} 启动，但未返回终端地址，无法自动挂载 Herdr Space。`
                : `Project started on ${selectedMachine}, but no terminal address was returned to attach its Herdr Space.`,
            );
            return;
          }
          try {
            if (createdTerminal) {
              if (started?.spaceId) {
                // The terminal and tab are already attached. Retry only registration.
                const registration = await tauriBridge.pmExec([
                  'project', 'set-space', createdSlug, started.spaceId, '--space-name', createdDisplay,
                ], selectedMachine);
                if (registration.code !== 0) throw new Error(registration.stderr || registration.stdout ||
                  (zh ? '项目空间登记失败' : 'Space registration failed'));
              } else {
                const result = await tauriBridge.hcAttachRemoteSpace({
                  machine: selectedMachine,
                  terminal: createdTerminal,
                  displayName: createdDisplay,
                  slug: createdSlug,
                });
                if (!result.ok) throw new Error(zh ? '空间挂载失败' : 'Space attachment failed');
                if (!result.setSpaceOk) {
                  setStarted({ name, parsed, attached: false, spaceId: result.spaceId });
                  setErrorMsg(zh ? '项目和空间已创建，远端登记失败。请重试登记。'
                    : 'Project and Space created. Remote registration failed. Retry registration.');
                  return;
                }
              }
              setStarted({ name, parsed, attached: true });
            }
          } catch (attachErr) {
            await Promise.all([refreshAll(), refreshRemote()]);
            const detail = attachErr instanceof Error ? attachErr.message : String(attachErr);
            setErrorMsg(
              zh
                ? `项目已在 ${selectedMachine} 启动，但挂载 Herdr Space 失败：${detail}`
                : `Project started on ${selectedMachine}, but attaching Herdr Space failed: ${detail}`,
            );
            return;
          }
        }

        projectChats.assertCurrentHost();
        // Refresh local & remote states so the new project (with space_id) appears immediately in the list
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
            /* fallback to parsed/computed target */
          }
        }

        const target = resolveCreatedProjectTarget({
          parsed,
          machine: selectedMachine,
          fallbackName: name,
          folders: finalFolders,
          latestPms,
        });

        projectChats.assertCurrentHost();
        onCreated({
          pmKey: target.pmKey,
          slug: target.slug,
          machine: selectedMachine,
          displayName: target.displayName,
        });
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [
      started,
      projectChats,
      nameValidation,
      folders,
      folderDraft,
      agentKind,
      model,
      selectedMachine,
      zh,
      refreshAll,
      refreshRemote,
      mergedState.pms,
      onCreated,
    ],
  );

  if (!open) return null;

  const canSubmit = (Boolean(started) || nameValidation.ok) && !busy && Boolean(selectedMachineOption?.connected ?? true);
  let submitLabel = zh ? '创建项目' : 'Create project';
  if (started) {
    submitLabel = started.parsed?.terminal && !started.attached && needsRemoteSpaceAttach(selectedMachine)
      ? (zh ? '重试挂载' : 'Retry attachment')
      : (zh ? '打开已创建项目' : 'Open created project');
  }
  if (started?.spaceId && !started.attached) submitLabel = zh ? '重试登记' : 'Retry registration';
  const kbActive = keyboard.isOpen;
  const maxHeightExpr = kbActive
    ? 'calc(100% - max(24px, var(--mobile-safe-top, env(safe-area-inset-top))) - 8px)'
    : 'calc(100dvh - max(24px, var(--mobile-safe-top, env(safe-area-inset-top))) - 12px)';

  const sheetNode = (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="mobile-new-project-title"
      data-testid="mobile-new-project-sheet"
      style={{
        position: 'fixed',
        left: 0,
        right: 0,
        top: keyboard.viewportTop,
        bottom: keyboard.bottomOffset,
        zIndex: 225,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-end',
      }}
    >
      <div
        ref={backdropRef}
        data-testid="mobile-new-project-backdrop"
        className="m-scrim--entering"
        onClick={handleClose}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundColor: 'var(--m-scrim)',
        }}
      />

      <div
        ref={surfaceRef}
        data-testid="mobile-new-project-surface"
        className="m-sheet--entering"
        style={{
          position: 'relative',
          zIndex: 1,
          width: '100%',
          maxHeight: maxHeightExpr,
          borderRadius: '30px 30px 0 0',
          backgroundColor: 'var(--m-sheet)',
          borderTop: '1px solid var(--m-line-strong)',
          boxShadow: 'var(--shadow-sheet)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          color: 'var(--m-ink)',
        }}
      >
        {/* Draggable Grabber + Top Bar */}
        <div
          data-sheet-drag-zone="header"
          style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, touchAction: 'none' }}
        >
          <div
            style={{
              width: 36,
              height: 4,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-ink-3)',
              opacity: 0.4,
              margin: '9px auto 2px',
              flexShrink: 0,
            }}
          />

          <div
            style={{
              padding: '6px 18px 10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexShrink: 0,
            }}
          >
            <button
              type="button"
              data-testid="mobile-new-project-close"
              className="mobile-circle-btn"
              disabled={busy}
              aria-label={zh ? '关闭' : 'Close'}
              onClick={handleClose}
            >
              <X size={16} />
            </button>

            <h2
              id="mobile-new-project-title"
              style={{
                margin: 0,
                fontSize: 15.5,
                fontWeight: 600,
                color: 'var(--m-ink)',
              }}
            >
              {t(lang, 'newProject')}
            </h2>

            <span style={{ width: 36 }} />
          </div>
        </div>

        {/* Scrollable Form Body */}
        <form
          id="mobile-new-project-form"
          onSubmit={(e) => void handleSubmit(e)}
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <fieldset
            disabled={busy || Boolean(started)}
            className="scrollbar-hidden"
            data-testid="mobile-new-project-scroll-body"
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              overscrollBehaviorY: 'contain',
              WebkitOverflowScrolling: 'touch',
              padding: '4px 18px 16px',
              border: 0,
              margin: 0,
              minWidth: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: 16,
            }}
          >
            {/* 1. Target Machine */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--m-ink-2)' }}>
                  {zh ? '目标机器' : 'Target machine'}
                </span>
                <span style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                  {selectedMachine
                    ? `ssh:${selectedMachine}`
                    : zh
                      ? '当前网关主机'
                      : 'Gateway host'}
                </span>
              </div>

              <div
                role="radiogroup"
                aria-label={zh ? '目标机器' : 'Target machine'}
                data-testid="mobile-new-project-machine-list"
                className="scrollbar-hidden"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  overflowX: 'auto',
                  overscrollBehaviorX: 'contain',
                  WebkitOverflowScrolling: 'touch',
                  paddingBottom: 2,
                }}
              >
                {machineOptions.map((m) => {
                  const selected = m.value === selectedMachine;
                  const testId = m.isHost
                    ? 'mobile-new-project-machine-local'
                    : `mobile-new-project-machine-${m.value}`;
                  return (
                    <button
                      key={m.value || '__local__'}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={testId}
                      disabled={busy || (!m.isHost && !m.connected)}
                      onClick={() => handleSelectMachine(m.value)}
                      style={{
                        height: 36,
                        padding: '0 12px',
                        borderRadius: 'var(--radius-pill)',
                        backgroundColor: selected ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                        border: selected
                          ? '1px solid transparent'
                          : '1px solid var(--m-line)',
                        color: selected
                          ? 'var(--m-cta-ink)'
                          : m.connected
                            ? 'var(--m-ink)'
                            : 'var(--m-ink-3)',
                        opacity: !m.isHost && !m.connected ? 0.5 : 1,
                        fontSize: 13,
                        fontWeight: selected ? 600 : 500,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      <span
                        style={{
                          width: 6.5,
                          height: 6.5,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: m.connected
                            ? selected
                              ? 'var(--m-dot-work)'
                              : 'var(--m-dot-work)'
                            : 'var(--m-ink-3)',
                          flexShrink: 0,
                        }}
                      />
                      <Server size={12.5} style={{ opacity: 0.72, flexShrink: 0 }} />
                      <span>{m.label}</span>
                      {!m.isHost && !m.connected && (
                        <span style={{ fontSize: 11, opacity: 0.75 }}>
                          {zh ? '离线' : 'offline'}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. Project Name */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <label
                  htmlFor="mobile-new-project-name"
                  style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--m-ink-2)' }}
                >
                  {zh ? '项目名称' : 'Project name'}
                </label>
                <span style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                  {effectiveFolders.length === 0
                    ? zh
                      ? '零目录也可直接建项目'
                      : 'Ready with 0 folders'
                    : nameValidation.name
                      ? `space: "${nameValidation.name}"`
                      : ''}
                </span>
              </div>

              <input
                ref={nameInputRef}
                id="mobile-new-project-name"
                data-testid="mobile-new-project-name"
                type="text"
                value={projectName}
                disabled={busy}
                autoCapitalize="none"
                autoCorrect="off"
                onChange={(e) => {
                  setProjectName(e.target.value);
                  setNameManuallyEdited(Boolean(e.target.value.trim()));
                  setNameTouched(true);
                  setErrorMsg('');
                }}
                onBlur={() => setNameTouched(true)}
                placeholder={
                  derivedFolderName ||
                  (zh ? '输入项目名称（display name / slug）' : 'Project name (display name / slug)')
                }
                style={{
                  height: 44,
                  padding: '0 13px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--m-surface-2)',
                  border:
                    nameTouched && !nameValidation.ok
                      ? '1px solid var(--m-dot-warn)'
                      : '1px solid var(--m-line)',
                  color: 'var(--m-ink)',
                  fontSize: 16,
                  outline: 'none',
                  width: '100%',
                }}
              />

              {!started && nameTouched && !nameValidation.ok && (
                <span
                  data-testid="mobile-new-project-name-error"
                  style={{ fontSize: 12, color: 'var(--m-dot-warn)' }}
                >
                  {nameValidation.error}
                </span>
              )}
            </div>

            {/* 3. Workspace Folders (0..N equal folders) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <label
                  htmlFor="mobile-new-project-folder-input"
                  style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--m-ink-2)' }}
                >
                  {selectedMachine
                    ? zh
                      ? `${selectedMachine} 上的工作区文件夹`
                      : `Folders on ${selectedMachine}`
                    : zh
                      ? '工作区文件夹'
                      : 'Workspace folders'}
                </label>
                <span style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                  {effectiveFolders.length > 0
                    ? zh
                      ? `可选 · 已关联 ${effectiveFolders.length} 个`
                      : `Optional · ${effectiveFolders.length} linked`
                    : zh
                      ? '可选 · 留空即零目录项目'
                      : 'Optional · 0 linked'}
                </span>
              </div>

              {folders.length > 0 && (
                <div
                  data-testid="mobile-new-project-folder-list"
                  style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                  {folders.map((entry, idx) => (
                    <div
                      key={entry.path}
                      data-testid={`mobile-new-project-folder-row-${idx}`}
                      style={{
                        minHeight: 40,
                        padding: '6px 10px',
                        borderRadius: 'var(--radius-xl)',
                        backgroundColor: 'var(--m-surface-2)',
                        border: '1px solid var(--m-line)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                      }}
                    >
                      <Folder size={14} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
                      <span
                        className="font-mono"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 12.5,
                          color: 'var(--m-ink)',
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
                          padding: '2px 7px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--m-surface)',
                          color: 'var(--m-ink-2)',
                          flexShrink: 0,
                        }}
                      >
                        {entry.alias}
                      </span>
                      <button
                        type="button"
                        data-testid={`mobile-new-project-folder-remove-${idx}`}
                        disabled={busy}
                        onClick={() => handleRemoveFolder(entry.path)}
                        aria-label={zh ? '移除文件夹' : 'Remove folder'}
                        style={{
                          width: 26,
                          height: 26,
                          borderRadius: 'var(--radius-pill)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--m-ink-3)',
                          flexShrink: 0,
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
                <input
                  id="mobile-new-project-folder-input"
                  data-testid="mobile-new-project-folder-input"
                  type="text"
                  value={folderDraft}
                  disabled={busy}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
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
                        ? '如 ~/project/repos/app（可留空或添加多个）'
                        : 'e.g. ~/project/repos/app (optional, repeatable)'
                  }
                  className="font-mono"
                  style={{
                    flexBasis: '100%',
                    minWidth: 0,
                    height: 42,
                    padding: '0 12px',
                    borderRadius: 'var(--radius-card)',
                    backgroundColor: 'var(--m-surface-2)',
                    border: '1px solid var(--m-line)',
                    color: 'var(--m-ink)',
                    fontSize: 16,
                    outline: 'none',
                  }}
                />
                <button
                  type="button"
                  data-testid="mobile-new-project-add-folder-btn"
                  disabled={busy || !folderDraft.trim()}
                  onClick={() => handleAddFolder(folderDraft)}
                  style={{
                    height: 42,
                    padding: '0 13px',
                    borderRadius: 'var(--radius-card)',
                    backgroundColor: folderDraft.trim()
                      ? 'var(--m-surface-3, var(--m-surface-2))'
                      : 'var(--m-surface-2)',
                    border: '1px solid var(--m-line)',
                    color: folderDraft.trim() ? 'var(--m-ink)' : 'var(--m-ink-3)',
                    fontSize: 13,
                    fontWeight: 550,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    flexShrink: 0,
                  }}
                >
                  <Plus size={14} />
                  <span>{zh ? '添加' : 'Add'}</span>
                </button>
                <DirectoryBrowser mobile key={selectedMachine} machine={selectedMachine || null} lang={lang}
                  disabled={busy} initialPath={folderDraft || folders[folders.length - 1]?.path} onSelect={handleAddFolder} />
              </div>

              {existingOpenTasks.length > 0 && (
                <div
                  data-testid="mobile-new-project-open-tasks-hint"
                  style={{
                    padding: '8px 11px',
                    borderRadius: 'var(--radius-xl)',
                    backgroundColor: 'var(--m-surface-2)',
                    border: '1px solid var(--m-line)',
                    color: 'var(--m-ink-2)',
                    fontSize: 12,
                    lineHeight: 1.45,
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 7,
                  }}
                >
                  <AlertCircle
                    size={14}
                    style={{ color: 'var(--m-dot-wait)', flexShrink: 0, marginTop: 1 }}
                  />
                  <span>
                    {zh
                      ? `台账里已有「${nameValidation.name}」的 ${existingOpenTasks.length} 件未完线程，新启动的 PM 会自动接手。`
                      : `Ledger already has ${existingOpenTasks.length} open ${
                          existingOpenTasks.length === 1 ? 'thread' : 'threads'
                        } for "${nameValidation.name}" — the new PM will pick them up.`}
                  </span>
                </div>
              )}
            </div>

            {/* 4. Coordinator Agent */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <span style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--m-ink-2)' }}>
                {zh ? '协调 Agent' : 'Coordinator agent'}
              </span>

              <div
                role="radiogroup"
                aria-label={zh ? '协调 Agent' : 'Coordinator agent'}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                  gap: 7,
                }}
              >
                {COORDINATOR_AGENT_OPTIONS.map((opt) => {
                  const selected = opt.kind === agentKind;
                  const localFacts = !selectedMachine ? setupStatus?.agents?.[opt.kind] : undefined;
                  const notDetected = localFacts ? localFacts.detected === false : false;

                  return (
                    <button
                      key={opt.kind}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={`mobile-new-project-kind-${opt.kind}`}
                      disabled={busy}
                      onClick={() => handleSelectKind(opt.kind)}
                      style={{
                        height: 40,
                        padding: '0 10px',
                        borderRadius: 'var(--radius-card)',
                        backgroundColor: selected ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                        border: selected
                          ? '1px solid transparent'
                          : '1px solid var(--m-line)',
                        color: selected ? 'var(--m-cta-ink)' : 'var(--m-ink)',
                        opacity: notDetected && !selected ? 0.6 : 1,
                        fontSize: 13.5,
                        fontWeight: selected ? 600 : 500,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                      }}
                    >
                      <span
                        style={{
                          width: 6.5,
                          height: 6.5,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: selected ? opt.accentColor : opt.accentColor,
                          opacity: selected ? 1 : 0.72,
                          flexShrink: 0,
                        }}
                      />
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {opt.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 5. Model (Optional — per-machine presets + custom input) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <label
                  htmlFor="mobile-new-project-model-input"
                  style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--m-ink-2)' }}
                >
                  {zh ? '模型（可选）' : 'Model (optional)'}
                </label>
                <span style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                  {zh ? '留空按机器默认配置' : 'Blank uses machine default'}
                </span>
              </div>

              <div
                className="scrollbar-hidden"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  overflowX: 'auto',
                  overscrollBehaviorX: 'contain',
                  WebkitOverflowScrolling: 'touch',
                  paddingBottom: 2,
                }}
              >
                {modelPresets.map((preset) => {
                  const active = model.trim() === preset.value;
                  const chipLabel = zh && preset.labelZh ? preset.labelZh : preset.label;
                  return (
                    <button
                      key={preset.value || '__default__'}
                      type="button"
                      data-testid={`mobile-new-project-model-chip-${preset.value || 'default'}`}
                      disabled={busy}
                      onClick={() => setModel(preset.value)}
                      style={{
                        height: 30,
                        padding: '0 11px',
                        borderRadius: 'var(--radius-pill)',
                        backgroundColor: active ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                        border: active
                          ? '1px solid transparent'
                          : '1px solid var(--m-line)',
                        color: active ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                        fontSize: 12.5,
                        fontWeight: active ? 600 : 500,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      {active && <Check size={12} />}
                      <span>{chipLabel}</span>
                    </button>
                  );
                })}
              </div>

              <input
                id="mobile-new-project-model-input"
                data-testid="mobile-new-project-model-input"
                type="text"
                value={model}
                disabled={busy}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => setModel(e.target.value)}
                placeholder={
                  zh
                    ? '留空使用默认模型，或输入自定义模型 ID…'
                    : 'Leave blank for default, or enter model ID…'
                }
                className="font-mono"
                style={{
                  height: 40,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--m-surface-2)',
                  border: '1px solid var(--m-line)',
                  color: 'var(--m-ink)',
                  fontSize: 16,
                  outline: 'none',
                  width: '100%',
                }}
              />
            </div>

            {/* Error Banner */}
            {errorMsg && (
              <div
                role="alert"
                data-testid="mobile-new-project-error"
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'color-mix(in srgb, var(--m-dot-warn) 12%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--m-dot-warn) 34%, transparent)',
                  color: 'var(--m-dot-warn)',
                  fontSize: 12.5,
                  lineHeight: 1.45,
                  wordBreak: 'break-word',
                }}
              >
                {errorMsg}
              </div>
            )}
          </fieldset>

          {/* Sticky Footer CTA */}
          <div
            data-testid="mobile-new-project-footer"
            data-keyboard-open={kbActive ? 'true' : 'false'}
            style={{
              flexShrink: 0,
              borderTop: '1px solid var(--m-line)',
              backgroundColor: 'var(--m-sheet)',
              padding: kbActive
                ? '10px 18px 8px'
                : '10px 18px calc(14px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <button
              type="submit"
              data-testid="mobile-new-project-submit"
              disabled={!canSubmit}
              className="m-press-cta"
              style={{
                width: '100%',
                height: 46,
                borderRadius: 'var(--radius-modal)',
                backgroundColor: canSubmit ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                color: canSubmit ? 'var(--m-cta-ink)' : 'var(--m-ink-3)',
                fontSize: 15,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                opacity: canSubmit ? 1 : 0.7,
              }}
            >
              {busy && <Loader2 size={16} className="spinner" />}
              <span>
                {busy ? (zh ? '正在处理…' : 'Working…') : submitLabel}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return portalContainer ? createPortal(sheetNode, portalContainer) : sheetNode;
};

export default MobileNewProjectSheet;
