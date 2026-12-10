import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronDown, Folder, Link2, Loader2 } from 'lucide-react';
import tauriBridge, { isAndroidPlatform } from '../../bridge/tauri';
import type { PmRecord, QuickSessionRecord, StagedAttachment } from '../../bridge/types';
import {
  buildQuickStartArgs,
  findQuickPreset,
  formatQuickExecError,
  type Lang,
  makeClientMsgId,
  projectDisplayName,
  QUICK_ENGINE_PRESETS,
  quickAttachmentPlaceholderText,
  quickProjectSlugForPm,
  readQuickPrefs,
  saveQuickPrefs,
  t,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { isImeComposingKeyEvent } from '../conversation/InlineQuoteRemarkPopover';
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import { QuickComposerErrorBar } from '../quick/QuickFeedback';
import {
  handleQuickContainerDrop,
  handleQuickTextareaPaste,
  mergeUniqueAttachments,
  resolveQuickAttachmentsDir,
  stageQuickBrowserFiles,
} from '../quick/useQuickAttachments';
import { StagedAttachmentChip } from '../shared/AttachmentChips';
import { MobileAttachButton } from './MobileAttachButton';
import type { RemoteHostRecord } from './mobileHostAdapter';
import { useMobileKeyboard } from './useMobileKeyboard';
import { useQuickMachine } from './useQuickMachine';

export interface MobileQuickCreateComposerTestIds {
  container?: string;
  input?: string;
  send?: string;
  attachBtn?: string;
  fileInput?: string;
  attachments?: string;
  sendError?: string;
  machinePicker?: string;
  machineOptLocal?: string;
  machineOptPrefix?: string;
  machinePill?: string;
  presetPicker?: string;
  presetOptPrefix?: string;
  presetPill?: string;
  projectPicker?: string;
  projectOptNone?: string;
  projectOptPrefix?: string;
  projectPill?: string;
}

export interface MobileQuickCreateComposerProps {
  /** `'floating-bar'` renders the frosted floating composer docked above bottom inset (Quick List); `'embedded'` renders inline inside a modal/sheet (Home Quick Dispatch). */
  variant: 'floating-bar' | 'embedded';
  activeHost: RemoteHostRecord | null;
  /** Whether the composer is currently visible/active (gates keyboard listener). */
  active?: boolean;
  /** Show the project-link selector pill (enabled in Quick List). */
  showProjectPicker?: boolean;
  initialProjectSlug?: string | null;
  initialMachine?: string | null;
  focusOnMount?: boolean;
  /** Controlled draft value (optional; lets Home modal preserve text when switching between Quick and PM targets). */
  draft?: string;
  onDraftChange?: (next: string) => void;
  /** Optional ref to allow parent to close open picker popovers (e.g. Android Back). */
  closePickerRef?: React.MutableRefObject<(() => boolean) | null>;
  onPickerOpenChange?: (open: boolean) => void;
  onCreated: (quickId: string, session: QuickSessionRecord | null) => void;
  testIds?: MobileQuickCreateComposerTestIds;
  lang?: Lang;
}

const DEFAULT_FLOAT_TEST_IDS: Required<MobileQuickCreateComposerTestIds> = {
  container: 'quick-list-composer',
  input: 'quick-list-composer-input',
  send: 'quick-list-composer-send',
  attachBtn: 'quick-list-attach-btn',
  fileInput: 'quick-list-file-input',
  attachments: 'quick-list-attachments',
  sendError: 'quick-list-send-error',
  machinePicker: 'quick-list-machine-picker',
  machineOptLocal: 'quick-list-machine-opt-local',
  machineOptPrefix: 'quick-list-machine-opt-',
  machinePill: 'quick-list-machine-pill',
  presetPicker: 'quick-list-preset-picker',
  presetOptPrefix: 'quick-list-preset-opt-',
  presetPill: 'quick-list-preset-pill',
  projectPicker: 'quick-list-project-picker',
  projectOptNone: 'quick-list-project-option-none',
  projectOptPrefix: 'quick-list-project-option-',
  projectPill: 'quick-list-project-pill',
};

const DEFAULT_EMBEDDED_TEST_IDS: Required<MobileQuickCreateComposerTestIds> = {
  container: 'quick-dispatch-composer',
  input: 'inbox-quick-dispatch-textarea',
  send: 'inbox-quick-dispatch-send',
  attachBtn: 'quick-dispatch-attach-btn',
  fileInput: 'quick-dispatch-file-input',
  attachments: 'quick-dispatch-attachments',
  sendError: 'quick-dispatch-send-error',
  machinePicker: 'quick-machine-picker',
  machineOptLocal: 'quick-machine-opt-local',
  machineOptPrefix: 'quick-machine-opt-',
  machinePill: 'quick-machine-pill',
  presetPicker: 'quick-preset-picker',
  presetOptPrefix: 'quick-preset-opt-',
  presetPill: 'quick-preset-pill',
  projectPicker: 'quick-dispatch-project-picker',
  projectOptNone: 'quick-dispatch-project-option-none',
  projectOptPrefix: 'quick-dispatch-project-option-',
  projectPill: 'quick-dispatch-project-pill',
};

export const MobileQuickCreateComposer: React.FC<MobileQuickCreateComposerProps> = ({
  variant,
  activeHost,
  active = true,
  showProjectPicker = false,
  initialProjectSlug = null,
  initialMachine = null,
  focusOnMount = false,
  draft: controlledDraft,
  onDraftChange,
  closePickerRef,
  onPickerOpenChange,
  onCreated,
  testIds: testIdsProp,
  lang: langProp,
}) => {
  const {
    mergedState,
    bootstrap,
    machines,
    projectChats,
    lang: appLang,
    refreshAll,
    refreshRemote,
  } = useApp();
  const lang = langProp ?? appLang;
  const zh = lang === 'zh';
  const isFloating = variant === 'floating-bar';

  const ids = useMemo<Required<MobileQuickCreateComposerTestIds>>(
    () => ({
      ...(isFloating ? DEFAULT_FLOAT_TEST_IDS : DEFAULT_EMBEDDED_TEST_IDS),
      ...(testIdsProp ?? {}),
    }),
    [isFloating, testIdsProp],
  );

  const attachmentsDir = useMemo(
    () => resolveQuickAttachmentsDir(mergedState.home || bootstrap?.ledgerHome),
    [mergedState.home, bootstrap?.ledgerHome],
  );

  const [uncontrolledDraft, setUncontrolledDraft] = useState('');
  const draft = controlledDraft !== undefined ? controlledDraft : uncontrolledDraft;
  const setDraft = useCallback(
    (next: string | ((prev: string) => string)) => {
      if (controlledDraft !== undefined) {
        const resolved = typeof next === 'function' ? next(controlledDraft) : next;
        onDraftChange?.(resolved);
      } else {
        setUncontrolledDraft(next);
      }
    },
    [controlledDraft, onDraftChange],
  );

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  // Seed with the prefilled machine so the remembered one never renders first: otherwise the
  // project-validity effect below sees a mismatched machine and drops initialProjectSlug.
  const { machine: selectedMachine, chooseMachine } = useQuickMachine(
    projectChats.hostId,
    machines,
    initialMachine,
  );
  const [selectedPresetId, setSelectedPresetId] = useState<string>(() => readQuickPrefs().presetId);
  const [selectedProjectSlug, setSelectedProjectSlug] = useState<string>(() =>
    String(initialProjectSlug ?? '').trim(),
  );
  const [pickerMenu, setPickerMenu] = useState<'machine' | 'preset' | 'project' | null>(null);
  const [attachments, setAttachments] = useState<StagedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const keyboard = useMobileKeyboard(active);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const seqRef = useRef<number>(1);
  const prevMachineRef = useRef<string>(selectedMachine);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Auto-clear staged attachments & mismatched project link whenever target machine changes
  const handleSelectMachine = useCallback(
    (nextMachine: string) => {
      const clean = nextMachine.trim();
      if (clean !== selectedMachine) {
        setAttachments([]);
        setSelectedProjectSlug('');
        setSendError('');
      }
      chooseMachine(clean);
      setPickerMenu(null);
    },
    [selectedMachine, chooseMachine],
  );

  useEffect(() => {
    if (prevMachineRef.current !== selectedMachine) {
      prevMachineRef.current = selectedMachine;
      setAttachments([]);
    }
  }, [selectedMachine]);

  useEffect(() => {
    if (initialProjectSlug !== null && initialProjectSlug !== undefined) {
      setSelectedProjectSlug(String(initialProjectSlug).trim());
    }
    if (initialMachine !== null && initialMachine !== undefined) {
      const clean = String(initialMachine).trim();
      if (clean !== prevMachineRef.current) {
        setAttachments([]);
      }
      chooseMachine(clean);
    }
    if (focusOnMount && active) {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [initialProjectSlug, initialMachine, focusOnMount, active, chooseMachine]);

  useEffect(() => {
    onPickerOpenChange?.(Boolean(pickerMenu));
  }, [pickerMenu, onPickerOpenChange]);

  useEffect(() => {
    if (!closePickerRef) return;
    closePickerRef.current = () => {
      if (pickerMenu) {
        setPickerMenu(null);
        return true;
      }
      return false;
    };
    return () => {
      closePickerRef.current = null;
    };
  }, [closePickerRef, pickerMenu]);

  const activeProjects = useMemo<PmRecord[]>(
    () => (mergedState.pms ?? []).filter((p) => !p.archived),
    [mergedState.pms],
  );

  const composerProjects = useMemo<PmRecord[]>(
    () => activeProjects.filter((p) => String(p.machine ?? '').trim() === selectedMachine),
    [activeProjects, selectedMachine],
  );

  // If selectedProjectSlug no longer belongs to selectedMachine's projects, clear it
  useEffect(() => {
    if (!showProjectPicker || !selectedProjectSlug) return;
    const stillValid = composerProjects.some(
      (p) => quickProjectSlugForPm(p) === selectedProjectSlug,
    );
    if (!stillValid && activeProjects.length > 0) {
      setSelectedProjectSlug('');
    }
  }, [showProjectPicker, selectedProjectSlug, composerProjects, activeProjects.length]);

  const selectedProjectName = useMemo(() => {
    if (!selectedProjectSlug) return '';
    const hit = composerProjects.find((p) => quickProjectSlugForPm(p) === selectedProjectSlug);
    return hit ? projectDisplayName(hit) : selectedProjectSlug;
  }, [selectedProjectSlug, composerProjects]);

  const handleUploadFiles = useCallback(
    async (files: File[]) => {
      if (!files.length || uploading) return;
      const targetMachine = selectedMachine;
      setUploading(true);
      setSendError('');
      try {
        const res = await stageQuickBrowserFiles(files, {
          destDir: attachmentsDir,
          machine: targetMachine || null,
          terminal: null,
          lang,
          useMobileAdapter: true,
        });
        if (!mountedRef.current || prevMachineRef.current !== targetMachine) return;
        if (res.staged.length > 0) {
          setAttachments((prev) => mergeUniqueAttachments(prev, res.staged));
        }
        if (res.error) {
          setSendError(res.error);
        }
      } finally {
        if (mountedRef.current) setUploading(false);
      }
    },
    [uploading, attachmentsDir, selectedMachine, lang],
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const targetMachine = selectedMachine;
      const res = await handleQuickTextareaPaste(e, {
        destDir: attachmentsDir,
        machine: targetMachine || null,
        terminal: null,
        lang,
        useMobileAdapter: true,
        disabled: uploading || sending,
      });
      if (!res.handled || !mountedRef.current || prevMachineRef.current !== targetMachine) return;
      if (res.staged.length > 0) {
        setAttachments((prev) => mergeUniqueAttachments(prev, res.staged));
        setSendError('');
      }
      if (res.error) {
        setSendError(res.error);
      }
    },
    [attachmentsDir, selectedMachine, lang, uploading, sending],
  );

  const handleDrop = useCallback(
    async (e: React.DragEvent<HTMLDivElement>) => {
      setDragOver(false);
      const targetMachine = selectedMachine;
      setUploading(true);
      try {
        const res = await handleQuickContainerDrop(e, {
          destDir: attachmentsDir,
          machine: targetMachine || null,
          terminal: null,
          lang,
          useMobileAdapter: true,
          disabled: sending,
        });
        if (!mountedRef.current || prevMachineRef.current !== targetMachine) return;
        if (res.staged.length > 0) {
          setAttachments((prev) => mergeUniqueAttachments(prev, res.staged));
          setSendError('');
        }
        if (res.error) {
          setSendError(res.error);
        }
      } finally {
        if (mountedRef.current) setUploading(false);
      }
    },
    [attachmentsDir, selectedMachine, lang, sending],
  );

  const handleSubmit = useCallback(async () => {
    const attachPaths = attachments.map((a) => a.path);
    const trimmed =
      draft.trim() || (attachPaths.length > 0 ? quickAttachmentPlaceholderText(lang) : '');
    if (!trimmed || sending) return;
    setSending(true);
    setSendError('');
    try {
      const msgId = makeClientMsgId(Date.now(), seqRef.current++);
      const argv = buildQuickStartArgs({
        text: trimmed,
        presetId: selectedPresetId,
        project: showProjectPicker && selectedProjectSlug ? selectedProjectSlug : undefined,
        msgId,
        attachments: attachPaths,
        asyncSend: true,
      });
      projectChats.assertCurrentHost();
      const res = await tauriBridge.pmExec(argv, selectedMachine || null);
      projectChats.assertCurrentHost();
      if (!mountedRef.current) return;
      if (res.code !== 0) {
        setSendError(formatQuickExecError(lang, 'start', res));
        return;
      }
      let rawId = '';
      let created: QuickSessionRecord | null = null;
      try {
        const parsed = JSON.parse(res.stdout.trim()) as {
          id?: string;
          session?: QuickSessionRecord;
        };
        rawId = String(parsed?.id || parsed?.session?.id || '').trim();
        if (parsed?.session) created = parsed.session;
      } catch {
        /* ignore */
      }
      const qualifiedId =
        selectedMachine && rawId && !rawId.startsWith(`${selectedMachine}/`)
          ? `${selectedMachine}/${rawId}`
          : rawId;
      const normalized: QuickSessionRecord | null = created
        ? {
            ...created,
            id: qualifiedId || created.id,
            sourceId: rawId || created.id,
            machine: selectedMachine || created.machine || '',
            project_slug:
              created.project_slug ?? (showProjectPicker ? selectedProjectSlug || null : null),
            project_name:
              created.project_name ??
              (showProjectPicker ? selectedProjectName || selectedProjectSlug || null : null),
          }
        : null;
      setDraft('');
      setAttachments([]);
      setPickerMenu(null);
      void (selectedMachine ? refreshRemote() : refreshAll());
      onCreated(qualifiedId, normalized);
    } catch (err) {
      if (mountedRef.current) {
        setSendError(formatQuickExecError(lang, 'start', err));
      }
    } finally {
      if (mountedRef.current) {
        setSending(false);
      }
    }
  }, [
    attachments,
    draft,
    sending,
    lang,
    selectedPresetId,
    showProjectPicker,
    selectedProjectSlug,
    selectedProjectName,
    projectChats,
    selectedMachine,
    setDraft,
    refreshRemote,
    refreshAll,
    onCreated,
  ]);

  const activePreset = findQuickPreset(selectedPresetId);
  const canSend = Boolean(draft.trim() || attachments.length > 0) && !sending;
  const fileAccept = isAndroidPlatform()
    ? '*/*'
    : 'image/*,.md,.txt,.json,.pdf,.py,.ts,.tsx,.rs,.go';

  const machinePickerEl = pickerMenu === 'machine' && (
    <div
      data-testid={ids.machinePicker}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        padding: 6,
        borderRadius: isFloating ? 'var(--radius-card)' : 'var(--radius-modal)',
        backgroundColor: isFloating ? 'var(--m-surface)' : 'var(--m-surface-2)',
        border: '1px solid var(--m-line)',
      }}
    >
      <button
        type="button"
        data-testid={ids.machineOptLocal}
        onClick={() => handleSelectMachine('')}
        style={{
          height: isFloating ? 32 : 34,
          padding: '0 10px',
          borderRadius: 'var(--radius-lg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: !selectedMachine
            ? isFloating
              ? 'var(--m-surface-2)'
              : 'var(--m-surface)'
            : 'transparent',
          fontSize: isFloating ? 12.5 : 13,
          color: 'var(--m-ink)',
        }}
      >
        <span>{activeHost?.name || 'Local'}</span>
        {!selectedMachine && <Check size={isFloating ? 13 : 14} style={{ color: 'var(--m-dot-work)' }} />}
      </button>
      {machines
        .filter((m) => m.name)
        .map((m) => (
          <button
            key={m.name}
            type="button"
            data-testid={`${ids.machineOptPrefix}${m.name}`}
            disabled={m.state !== 'connected'}
            onClick={() => handleSelectMachine(m.name)}
            style={{
              height: isFloating ? 32 : 34,
              padding: '0 10px',
              borderRadius: 'var(--radius-lg)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              backgroundColor:
                selectedMachine === m.name
                  ? isFloating
                    ? 'var(--m-surface-2)'
                    : 'var(--m-surface)'
                  : 'transparent',
              fontSize: isFloating ? 12.5 : 13,
              color: m.state === 'connected' ? 'var(--m-ink)' : 'var(--m-ink-3)',
              opacity: m.state === 'connected' ? 1 : 0.55,
            }}
          >
            <span className="font-mono">ssh:{m.name}</span>
            {selectedMachine === m.name ? (
              <Check size={isFloating ? 13 : 14} style={{ color: 'var(--m-dot-work)' }} />
            ) : !isFloating && m.state !== 'connected' ? (
              <span style={{ fontSize: 11 }}>{m.why || m.state || (zh ? '离线' : 'offline')}</span>
            ) : null}
          </button>
        ))}
    </div>
  );

  const presetPickerEl = pickerMenu === 'preset' && (
    <div
      data-testid={ids.presetPicker}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        padding: 6,
        borderRadius: isFloating ? 'var(--radius-card)' : 'var(--radius-modal)',
        backgroundColor: isFloating ? 'var(--m-surface)' : 'var(--m-surface-2)',
        border: '1px solid var(--m-line)',
        maxHeight: isFloating ? 200 : 220,
        overflowY: 'auto',
      }}
    >
      {QUICK_ENGINE_PRESETS.map((p) => {
        const selected = p.id === selectedPresetId;
        return (
          <button
            key={p.id}
            type="button"
            data-testid={`${ids.presetOptPrefix}${p.id}`}
            onClick={() => {
              setSelectedPresetId(p.id);
              saveQuickPrefs({ presetId: p.id });
              setPickerMenu(null);
            }}
            style={{
              height: isFloating ? 32 : 34,
              padding: '0 10px',
              borderRadius: 'var(--radius-lg)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              backgroundColor: selected
                ? isFloating
                  ? 'var(--m-surface-2)'
                  : 'var(--m-surface)'
                : 'transparent',
              fontSize: isFloating ? 12.5 : 13,
              color: 'var(--m-ink)',
            }}
          >
            <span>{zh ? p.labelZh : p.labelEn}</span>
            {selected && <Check size={isFloating ? 13 : 14} style={{ color: 'var(--m-dot-work)' }} />}
          </button>
        );
      })}
    </div>
  );

  const projectPickerEl = showProjectPicker && pickerMenu === 'project' && (
    <div
      data-testid={ids.projectPicker}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        padding: 6,
        borderRadius: 'var(--radius-card)',
        backgroundColor: 'var(--m-surface)',
        border: '1px solid var(--m-line)',
        maxHeight: 200,
        overflowY: 'auto',
      }}
    >
      <button
        type="button"
        data-testid={ids.projectOptNone}
        onClick={() => {
          setSelectedProjectSlug('');
          setPickerMenu(null);
        }}
        style={{
          height: 32,
          padding: '0 10px',
          borderRadius: 'var(--radius-lg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: !selectedProjectSlug ? 'var(--m-surface-2)' : 'transparent',
          fontSize: 12.5,
        }}
      >
        <span>{t(lang, 'quickNoProjectOption')}</span>
        {!selectedProjectSlug && <Check size={13} style={{ color: 'var(--m-dot-work)' }} />}
      </button>
      {composerProjects.map((pm) => {
        const pSlug = quickProjectSlugForPm(pm);
        const isSelected = selectedProjectSlug === pSlug;
        return (
          <button
            key={pm.name}
            type="button"
            data-testid={`${ids.projectOptPrefix}${pSlug}`}
            onClick={() => {
              setSelectedProjectSlug(pSlug);
              setPickerMenu(null);
            }}
            style={{
              height: 32,
              padding: '0 10px',
              borderRadius: 'var(--radius-lg)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              backgroundColor: isSelected ? 'var(--m-surface-2)' : 'transparent',
              fontSize: 12.5,
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {projectDisplayName(pm)}
            </span>
            {isSelected && <Check size={13} style={{ color: 'var(--m-dot-work)', flexShrink: 0 }} />}
          </button>
        );
      })}
    </div>
  );

  const containerStyle: React.CSSProperties = isFloating
    ? {
        position: 'absolute',
        left: 12,
        right: 12,
        bottom: keyboard.isOpen
          ? '8px'
          : 'calc(12px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
        zIndex: 25,
        borderRadius: 'var(--radius-sheet-lg)',
        backgroundColor: 'var(--m-glass)',
        backdropFilter: 'blur(24px) saturate(160%)',
        WebkitBackdropFilter: 'blur(24px) saturate(160%)',
        border: dragOver ? '1px dashed var(--accent)' : '1px solid var(--m-glass-border)',
        boxShadow: 'var(--shadow-float)',
        padding: '10px 12px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }
    : {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        borderRadius: dragOver ? 'var(--radius-card)' : undefined,
        outline: dragOver ? '1px dashed var(--accent)' : undefined,
      };

  return (
    <div
      data-testid={ids.container}
      data-keyboard-open={keyboard.isOpen ? 'true' : 'false'}
      onDragEnter={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(e) => void handleDrop(e)}
      style={containerStyle}
    >
      {isFloating && machinePickerEl}
      {isFloating && presetPickerEl}
      {isFloating && projectPickerEl}

      {isFloating && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 12,
              fontWeight: 550,
              color: 'var(--m-ink)',
            }}
          >
            <NoWorkspaceIcon size={13} />
            <span>{t(lang, 'noWorkspace')}</span>
          </span>
          <span style={{ color: 'var(--m-ink-3)', fontSize: 12 }}>·</span>
          <button
            type="button"
            data-testid={ids.machinePill}
            onClick={() => setPickerMenu((prev) => (prev === 'machine' ? null : 'machine'))}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 12,
              color: 'var(--m-ink-2)',
            }}
          >
            <span>{selectedMachine ? `ssh:${selectedMachine}` : activeHost?.name || 'Local'}</span>
            <ChevronDown size={11} />
          </button>
          {showProjectPicker && (
            <>
              <span style={{ color: 'var(--m-ink-3)', fontSize: 12 }}>·</span>
              <button
                type="button"
                data-testid={ids.projectPill}
                onClick={() => setPickerMenu((prev) => (prev === 'project' ? null : 'project'))}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  height: 22,
                  padding: '0 7px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: selectedProjectSlug ? 'var(--m-surface-2)' : 'transparent',
                  border: selectedProjectSlug
                    ? '1px solid var(--m-line-strong)'
                    : '1px solid var(--m-line)',
                  fontSize: 11.5,
                  fontWeight: selectedProjectSlug ? 550 : 450,
                  color: selectedProjectSlug ? 'var(--m-ink)' : 'var(--m-ink-2)',
                  maxWidth: 148,
                }}
              >
                {selectedProjectSlug ? (
                  <Folder size={11} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                ) : (
                  <Link2 size={11} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
                )}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {selectedProjectSlug ? selectedProjectName : t(lang, 'quickLinkProject')}
                </span>
                <ChevronDown size={10} style={{ flexShrink: 0 }} />
              </button>
            </>
          )}
        </div>
      )}

      {attachments.length > 0 && (
        <div
          data-testid={ids.attachments}
          style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}
        >
          {attachments.map((att) => (
            <StagedAttachmentChip
              key={att.path}
              item={att}
              variant="mobile"
              lang={lang}
              machine={selectedMachine || null}
              onRemove={(path) => setAttachments((prev) => prev.filter((x) => x.path !== path))}
            />
          ))}
        </div>
      )}

      <textarea
        ref={textareaRef}
        data-testid={ids.input}
        rows={isFloating ? 2 : 3}
        value={draft}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          const nextVal = e.currentTarget.value;
          setDraft((prev) => (prev === nextVal ? prev : nextVal));
        }}
        onChange={(e) => setDraft(e.target.value)}
        onPaste={(e) => void handlePaste(e)}
        onKeyDown={(e) => {
          if (isImeComposingKeyEvent(e, composingRef.current)) return;
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void handleSubmit();
          }
        }}
        placeholder={t(lang, 'quickComposerPlaceholder')}
        style={{
          width: '100%',
          minHeight: isFloating ? 42 : 74,
          resize: 'none',
          border: 'none',
          outline: 'none',
          background: 'transparent',
          fontSize: 16,
          lineHeight: isFloating ? 1.4 : 1.45,
          color: 'var(--m-ink)',
        }}
      />

      {sendError && (
        <QuickComposerErrorBar
          message={sendError}
          lang={lang}
          variant="mobile"
          testId={ids.sendError}
          onRetry={canSend ? () => void handleSubmit() : undefined}
          onDismiss={() => setSendError('')}
        />
      )}

      {!isFloating && machinePickerEl}
      {!isFloating && presetPickerEl}
      {!isFloating && projectPickerEl}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
          <MobileAttachButton
            buttonTestId={ids.attachBtn}
            inputTestId={ids.fileInput}
            ariaLabel={zh ? '添加附件' : 'Add attachment'}
            accept={fileAccept}
            busy={uploading}
            size={isFloating ? 28 : 30}
            iconSize={isFloating ? 14 : 15}
            loaderSize={isFloating ? 12 : 13}
            isKeyboardOpen={keyboard.isOpen}
            inputToBlurRef={textareaRef}
            onSelectFiles={handleUploadFiles}
          />

          {!isFloating && (
            <button
              type="button"
              data-testid={ids.machinePill}
              className="m-press-pill"
              onClick={() => setPickerMenu((prev) => (prev === 'machine' ? null : 'machine'))}
              style={{
                height: 30,
                padding: '0 10px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                color: 'var(--m-ink)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                maxWidth: 150,
              }}
            >
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-dot-work)',
                  flexShrink: 0,
                }}
              />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {selectedMachine ? `ssh:${selectedMachine}` : activeHost?.name || 'Local'}
              </span>
              <ChevronDown size={11} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
            </button>
          )}

          <button
            type="button"
            data-testid={ids.presetPill}
            className={isFloating ? undefined : 'm-press-pill'}
            onClick={() => setPickerMenu((prev) => (prev === 'preset' ? null : 'preset'))}
            style={{
              height: isFloating ? 28 : 30,
              padding: '0 10px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              color: 'var(--m-ink)',
              fontSize: 12,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: isFloating ? 4 : 5,
              maxWidth: 160,
            }}
          >
            <span style={{ fontSize: 11, color: isFloating ? undefined : 'var(--m-ink-2)' }}>
              {activePreset.badge}
            </span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activePreset.id === 'auto' ? (zh ? '自动' : 'Auto') : activePreset.shortLabel}
            </span>
            <ChevronDown size={11} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
          </button>
        </div>

        <button
          type="button"
          data-testid={ids.send}
          disabled={!canSend}
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleSubmit()}
          style={{
            width: isFloating ? 32 : 34,
            height: isFloating ? 32 : 34,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: canSend ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
            color: canSend ? 'var(--m-cta-ink)' : 'var(--m-ink-3)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          {sending ? (
            <Loader2 size={isFloating ? 14 : 15} className="spinner" />
          ) : (
            <ArrowUp size={isFloating ? 15 : 16} strokeWidth={2.4} />
          )}
        </button>
      </div>
    </div>
  );
};

export default MobileQuickCreateComposer;
