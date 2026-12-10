import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  Columns2,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  FolderOpen,
  History,
  Loader2,
  Lock,
  RotateCcw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import {
  buildMemoryMarkdown,
  clock,
  closeSideTab,
  DEFAULT_TYPE_TOPIC,
  DOC_INITIAL_BYTES,
  DOC_MAX_BYTES,
  fileName,
  formatBytes,
  isImagePath,
  isSensitiveRepoFallbackPath,
  isWritableDoc,
  machineClockOffsetMs,
  makeSidePanelStorageKey,
  MEMORY_TOPICS,
  normalizeDocLocation,
  parseFrontmatter,
  resolveRepoDiskPath,
  resolveSafeLocalDiskPath,
  type SideTab,
  slugifyMemoryName,
  t,
  todayDateString,
  updateSideTab,
} from '../../domain';
import { copyTextToClipboard } from '../../domain/clipboard';
import { useApp } from '../../state/AppContext';
import { HighlightedCodeViewer } from './codeHighlight';
import { MarkdownContent } from './MarkdownContent';
import { resolvePmSlug, SAVE_AND_CLOSE_TAB_EVENT } from './splitUtils';

import { resolveEffectiveLedgerHome, resolveDocTabImageDiskPath, splitTabRootAndPath } from './docPaths';
export { resolveEffectiveLedgerHome, resolveDocTabImageDiskPath } from './docPaths';

export interface DocTabViewProps {
  tab: SideTab;
  requestDelete?: boolean;
  isFocused?: boolean;
}

type DocMode = 'read' | 'edit' | 'history';
type EditorLayout = 'source' | 'split' | 'preview';

interface DocEditorDraftSnapshot {
  docPath: string;
  isNewDoc: boolean;
  loadedText: string;
  loadedVersion: string | null;
  loadedSize: number;
  hasLoadedInitial: boolean;
  editorLayout: EditorLayout;
  draftPathName: string;
  draftBody: string;
  memName: string;
  memDesc: string;
  memType: string;
  memTopic: string;
  saveError: string;
  versionConflict: boolean;
  serializedDraft: string;
  targetRelPath: string;
  revision: number;
}

type DocSaveSyncEvent =
  | {
      kind: 'saved';
      docPath: string;
      isNewDoc: boolean;
      loadedText: string;
      loadedVersion: string | null;
      exitEditMode: boolean;
    }
  | {
      kind: 'error';
      versionConflict: boolean;
      saveError: string;
    };

type DocSaveSyncListener = (event: DocSaveSyncEvent) => void;

const docEditorDraftCache = new Map<string, DocEditorDraftSnapshot>();
const docSaveSyncListeners = new Map<string, Set<DocSaveSyncListener>>();
let docDraftRevisionSeq = 1;

function nextDocDraftRevision(): number {
  docDraftRevisionSeq += 1;
  return docDraftRevisionSeq;
}

function subscribeDocSaveSync(key: string, listener: DocSaveSyncListener): () => void {
  let set = docSaveSyncListeners.get(key);
  if (!set) {
    set = new Set();
    docSaveSyncListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = docSaveSyncListeners.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) docSaveSyncListeners.delete(key);
  };
}

function notifyDocSaveSync(key: string, event: DocSaveSyncEvent): void {
  const listeners = docSaveSyncListeners.get(key);
  if (!listeners) return;
  for (const fn of listeners) {
    fn(event);
  }
}

export function makeDocDraftCacheKey(
  pmKey: string,
  tabKey: string,
  hostId?: string | null,
): string {
  const scope = makeSidePanelStorageKey(hostId, pmKey);
  return `${scope}::${tabKey}`;
}

export function clearDocEditorDraft(
  pmKey: string,
  tabKey: string,
  hostId?: string | null,
): void {
  docEditorDraftCache.delete(makeDocDraftCacheKey(pmKey, tabKey, hostId));
}

export function clearAllDocEditorDrafts(): void {
  docEditorDraftCache.clear();
  docSaveSyncListeners.clear();
}

interface HistoryItem {
  version?: string;
  id?: string;
  at?: string;
  modified?: string;
  path?: string;
  name?: string;
  by?: string;
  writer?: string;
  action?: string;
  why?: string;
  size?: number;
  [key: string]: unknown;
}

function decodeBase64Utf8(b64: string): string | null {
  try {
    const clean = String(b64 ?? '').replace(/\s+/g, '');
    if (!clean) return '';
    let bytes: Uint8Array;
    if (typeof atob === 'function') {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(clean, 'base64'));
    } else {
      return null;
    }
    // Reject obvious binary files containing NUL bytes
    const sampleLen = Math.min(bytes.length, 4096);
    for (let i = 0; i < sampleLen; i += 1) {
      if (bytes[i] === 0) return null;
    }
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    return typeof Buffer !== 'undefined' ? Buffer.from(bytes).toString('utf8') : null;
  } catch {
    return null;
  }
}

export function DocTabView({ tab, requestDelete, isFocused = true }: DocTabViewProps) {
  const {
    hostId,
    activePm,
    activeWorkbenchScope,
    bootstrap,
    lang,
    ledgerTick,
    remoteTick,
    mergedState,
    sidePanel,
    dispatchSidePanel,
    openLocalFileInPanel,
    setLightboxImage,
    refreshAll,
    refreshRemote,
  } = useApp();

  const isQuickScope = activeWorkbenchScope?.kind === 'quick';
  const effectivePm = isQuickScope ? activeWorkbenchScope.linkedPm : activePm;
  const scopeOwnerKey = isQuickScope
    ? `quick:${activeWorkbenchScope.quickId}`
    : activePm?.name ?? '';

  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const draftCacheKey = makeDocDraftCacheKey(scopeOwnerKey, tab.key, hostId);
  const cachedDraft = docEditorDraftCache.get(draftCacheKey);

  const initialLoc = useMemo(() => splitTabRootAndPath(tab), [tab]);
  const [docRoot] = useState(initialLoc.root);
  const [docPath, setDocPath] = useState(() => cachedDraft?.docPath ?? initialLoc.path);
  const [isNewDoc, setIsNewDoc] = useState(() => cachedDraft?.isNewDoc ?? Boolean(tab.payload?.isNew));

  const isMemory = docRoot === 'memory' || docRoot === 'personal';
  const writable =
    tab.payload?.readOnly !== true &&
    tab.payload?.writable !== false &&
    isWritableDoc({ root: docRoot, path: docPath });
  const supportsHistory = docRoot === 'docs' || docRoot === 'memory' || docRoot === 'personal';
  const slug = useMemo(() => resolvePmSlug(effectivePm), [effectivePm]);

  const payloadMode = tab.payload?.mode as DocMode | undefined;
  const [mode, setModeState] = useState<DocMode>(() =>
    payloadMode === 'edit' && writable
      ? 'edit'
      : payloadMode === 'history' && supportsHistory
        ? 'history'
        : 'read',
  );

  useEffect(() => {
    if (payloadMode && payloadMode !== mode) {
      if (payloadMode === 'read' || (payloadMode === 'edit' && writable) || (payloadMode === 'history' && supportsHistory)) {
        if (payloadMode !== 'edit') {
          docEditorDraftCache.delete(draftCacheKey);
        }
        setModeState(payloadMode);
      }
    }
  }, [payloadMode, mode, writable, supportsHistory, draftCacheKey]);

  const setMode = useCallback(
    (next: DocMode) => {
      modeRef.current = next;
      if (next !== 'edit') {
        docEditorDraftCache.delete(draftCacheKey);
      }
      setModeState(next);
      dispatchSidePanel((prev) =>
        updateSideTab(prev, tab.key, {
          payload: { ...(tab.payload || {}), mode: next },
        }),
      );
    },
    [dispatchSidePanel, tab.key, tab.payload, draftCacheKey],
  );

  // Loaded Document State (hydrated from in-memory draft cache across split/drag remounts)
  const [loadedText, setLoadedText] = useState<string>(() => cachedDraft?.loadedText ?? '');
  const [loadedVersion, setLoadedVersion] = useState<string | null>(() => cachedDraft?.loadedVersion ?? null);
  const [loadedSize, setLoadedSize] = useState<number>(() => cachedDraft?.loadedSize ?? 0);
  const [hasLoadedInitial, setHasLoadedInitial] = useState<boolean>(
    () => cachedDraft?.hasLoadedInitial ?? Boolean(tab.payload?.isNew),
  );
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string>('');
  const [showFullBytes, setShowFullBytes] = useState<boolean>(false);

  // Image Preview State
  const [imageDataUrl, setImageDataUrl] = useState<string>('');
  const [imageDiskPath, setImageDiskPath] = useState<string>('');
  const isImage = useMemo(() => isImagePath(docPath), [docPath]);

  // Editor State
  const [editorLayout, setEditorLayout] = useState<EditorLayout>(() => cachedDraft?.editorLayout ?? 'split');
  const [draftPathName, setDraftPathName] = useState<string>(() => cachedDraft?.draftPathName ?? docPath);
  const [draftBody, setDraftBody] = useState<string>(() => cachedDraft?.draftBody ?? '');
  const [memName, setMemName] = useState<string>(
    () => cachedDraft?.memName ?? fileName(docPath).replace(/\.md$/i, ''),
  );
  const [memDesc, setMemDesc] = useState<string>(() => cachedDraft?.memDesc ?? '');
  const [memType, setMemType] = useState<string>(
    () => cachedDraft?.memType ?? (docRoot === 'personal' ? 'user' : 'project'),
  );
  const [memTopic, setMemTopic] = useState<string>(() => cachedDraft?.memTopic ?? 'architecture');
  const [saving, setSaving] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string>(() => cachedDraft?.saveError ?? '');
  const [versionConflict, setVersionConflict] = useState<boolean>(() => cachedDraft?.versionConflict ?? false);

  // In-doc Find State + Markdown Preview/Source + Copy State
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [mdReadMode, setMdReadMode] = useState<'preview' | 'source'>('preview');
  const [copiedContent, setCopiedContent] = useState(false);

  // Delete Confirm State
  const [confirmDelete, setConfirmDelete] = useState(Boolean(requestDelete && writable && !tab.dirty));
  const [deleting, setDeleting] = useState(false);

  // History State
  const [historyItems, setHistoryItems] = useState<HistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [restoringVer, setRestoringVer] = useState<string | null>(null);

  const hydrateEditorFromText = useCallback(
    (raw: string) => {
      if (isMemory) {
        const parsed = parseFrontmatter(raw);
        if (parsed.hasFrontmatter) {
          setMemName(parsed.fields.name || fileName(docPath).replace(/\.md$/i, ''));
          setMemDesc(parsed.fields.description || '');
          setMemType(parsed.fields.type || (docRoot === 'personal' ? 'user' : 'project'));
          setMemTopic(
            parsed.fields.topic ||
              DEFAULT_TYPE_TOPIC[parsed.fields.type || 'project'] ||
              'architecture',
          );
          setDraftBody(parsed.body);
          return;
        }
      }
      setDraftBody(raw);
    },
    [isMemory, docPath, docRoot],
  );

  const hasActivePm = Boolean(effectivePm);
  const activePmKey = scopeOwnerKey;
  const activePmMachine = isQuickScope
    ? activeWorkbenchScope.session.machine ?? null
    : effectivePm?.machine ?? null;
  const activePmRepo = effectivePm?.repo ?? '';
  const activePmFolders = effectivePm?.folders;
  const activePmConversation = effectivePm?.conversation;
  const activePmWorktrees = effectivePm?.worktrees;
  const modeRef = React.useRef(mode);
  modeRef.current = mode;
  const hasLoadedInitialRef = React.useRef(hasLoadedInitial);
  hasLoadedInitialRef.current = hasLoadedInitial;
  const fetchSeqRef = React.useRef(0);
  const activePmKeyRef = React.useRef(activePmKey);
  activePmKeyRef.current = activePmKey;
  const hostIdRef = React.useRef(hostId);
  hostIdRef.current = hostId;
  const isMountedRef = React.useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const currentTargetRelPath = useMemo(
    () =>
      isMemory
        ? `${slugifyMemoryName(memName) || 'memory'}.md`
        : (draftPathName.trim() || docPath || 'notes.md').replace(/^\/+/, ''),
    [isMemory, memName, draftPathName, docPath],
  );

  const currentSerializedDraft = useMemo(() => {
    if (!isMemory) return draftBody;
    return buildMemoryMarkdown({
      name: memName,
      description: memDesc,
      type: memType,
      topic: memTopic,
      body: draftBody,
      existingRaw: loadedText,
    });
  }, [isMemory, memName, memDesc, memType, memTopic, draftBody, loadedText]);

  const draftRevisionRef = React.useRef<number>(cachedDraft?.revision ?? nextDocDraftRevision());
  const prevDraftContentRef = React.useRef<{ text: string; path: string }>({
    text: cachedDraft?.serializedDraft ?? currentSerializedDraft,
    path: cachedDraft?.targetRelPath ?? currentTargetRelPath,
  });
  if (
    mode === 'edit' &&
    (prevDraftContentRef.current.text !== currentSerializedDraft ||
      prevDraftContentRef.current.path !== currentTargetRelPath)
  ) {
    draftRevisionRef.current = nextDocDraftRevision();
    prevDraftContentRef.current = {
      text: currentSerializedDraft,
      path: currentTargetRelPath,
    };
  }

  const draftSnapshotRef = React.useRef<DocEditorDraftSnapshot>({
    docPath,
    isNewDoc,
    loadedText,
    loadedVersion,
    loadedSize,
    hasLoadedInitial,
    editorLayout,
    draftPathName,
    draftBody,
    memName,
    memDesc,
    memType,
    memTopic,
    saveError,
    versionConflict,
    serializedDraft: currentSerializedDraft,
    targetRelPath: currentTargetRelPath,
    revision: draftRevisionRef.current,
  });
  draftSnapshotRef.current = {
    docPath,
    isNewDoc,
    loadedText,
    loadedVersion,
    loadedSize,
    hasLoadedInitial,
    editorLayout,
    draftPathName,
    draftBody,
    memName,
    memDesc,
    memType,
    memTopic,
    saveError,
    versionConflict,
    serializedDraft: currentSerializedDraft,
    targetRelPath: currentTargetRelPath,
    revision: draftRevisionRef.current,
  };

  // Persist in-memory editing draft + loaded version so split/drag/merge remounts never lose edits
  useEffect(() => {
    if (mode === 'edit') {
      docEditorDraftCache.set(draftCacheKey, { ...draftSnapshotRef.current });
    }
  }, [
    mode,
    draftCacheKey,
    docPath,
    isNewDoc,
    loadedText,
    loadedVersion,
    loadedSize,
    hasLoadedInitial,
    editorLayout,
    draftPathName,
    draftBody,
    memName,
    memDesc,
    memType,
    memTopic,
    saveError,
    versionConflict,
    currentSerializedDraft,
    currentTargetRelPath,
  ]);

  useEffect(() => {
    const key = draftCacheKey;
    return () => {
      if (modeRef.current === 'edit') {
        const existing = docEditorDraftCache.get(key);
        if (!existing || existing.revision <= draftSnapshotRef.current.revision) {
          docEditorDraftCache.set(key, { ...draftSnapshotRef.current });
        }
      }
    };
  }, [draftCacheKey]);

  // Receive save completion / error / conflict broadcasts even when a pre-split instance started the save
  const hydrateEditorRef = React.useRef(hydrateEditorFromText);
  hydrateEditorRef.current = hydrateEditorFromText;
  useEffect(() => {
    return subscribeDocSaveSync(draftCacheKey, (event) => {
      if (event.kind === 'error') {
        setVersionConflict(event.versionConflict);
        setSaveError(event.saveError);
        setSaving(false);
        return;
      }
      setDocPath(event.docPath);
      setDraftPathName(event.docPath);
      setIsNewDoc(event.isNewDoc);
      setLoadedText(event.loadedText);
      setLoadedSize(event.loadedText.length);
      if (event.loadedVersion !== null) {
        setLoadedVersion(event.loadedVersion);
      }
      setHasLoadedInitial(true);
      setVersionConflict(false);
      setSaveError('');
      setSaving(false);
      if (event.exitEditMode) {
        modeRef.current = 'read';
        hydrateEditorRef.current(event.loadedText);
        setModeState('read');
      }
    });
  }, [draftCacheKey]);

  const fetchDoc = useCallback(async (opts?: { forceHydrate?: boolean }) => {
    if (!docPath) return;
    const reqSeq = ++fetchSeqRef.current;
    const targetPmKey = activePmKey;
    const normalizedLoc = normalizeDocLocation(docRoot, docPath);
    const effectiveRoot = normalizedLoc.root;
    const effectivePath = normalizedLoc.path;
    if (effectiveRoot !== 'local' && (!hasActivePm || !slug)) return;

    if (isNewDoc) {
      setLoadedText('');
      setLoadedVersion(null);
      setHasLoadedInitial(true);
      return;
    }

    const effectiveLedgerHome = resolveEffectiveLedgerHome({
      machine: activePmMachine,
      mergedHome: mergedState.home,
      bootstrapHome: bootstrap?.ledgerHome,
      conversationPath: activePmConversation,
    });

    const repoCtx = {
      repo: activePmRepo,
      folders: activePmFolders,
      ledgerHome: activePmMachine ? undefined : (mergedState.home || bootstrap?.ledgerHome || ''),
      slug,
      conversation: activePmConversation,
      worktrees: activePmWorktrees,
      machine: activePmMachine ?? undefined,
    };

    if (isImage) {
      setLoading(true);
      setLoadError('');
      try {
        const diskPath = resolveDocTabImageDiskPath({
          effectiveRoot,
          docPath: effectivePath,
          slug,
          ledgerHome: effectiveLedgerHome,
          activePmRepo,
          repoCtx,
        });
        if (!diskPath) {
          setLoadError(
            lang === 'zh'
              ? '无法解析安全的图片路径（路径无效或项目未关联工作区目录）'
              : 'Could not resolve a safe image path (invalid path or no workspace folder linked).',
          );
          return;
        }
        const res = await tauriBridge.readLocalFileBase64(diskPath, activePmMachine);
        if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
        if (res.dataBase64) {
          setImageDataUrl(`data:${res.mime || 'image/png'};base64,${res.dataBase64}`);
          setImageDiskPath(diskPath);
          setLoadedSize(res.bytes || 0);
        } else {
          setLoadError(lang === 'zh' ? '无法读取图片内容' : 'Could not read image data.');
        }
      } catch (err) {
        if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (reqSeq === fetchSeqRef.current && activePmKeyRef.current === targetPmKey) {
          setLoading(false);
        }
      }
      return;
    }

    const readTextFromDiskFallback = async (): Promise<boolean> => {
      if (typeof tauriBridge.readLocalFileBase64 !== 'function') return false;
      const diskPath =
        effectiveRoot === 'memory' || effectiveRoot === 'personal'
          ? resolveDocTabImageDiskPath({
              effectiveRoot,
              docPath: effectivePath,
              slug,
              ledgerHome: effectiveLedgerHome,
              activePmRepo,
              repoCtx,
            })
          : effectiveRoot === 'repo' && !isSensitiveRepoFallbackPath(effectivePath)
            ? resolveRepoDiskPath(effectivePath, repoCtx)
            : null;
      if (!diskPath) return false;
      try {
        const rawFile = await tauriBridge.readLocalFileBase64(
          diskPath,
          activePmMachine,
          DOC_MAX_BYTES,
        );
        if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return true;
        if (rawFile?.dataBase64) {
          const decoded = decodeBase64Utf8(rawFile.dataBase64);
          if (decoded !== null) {
            setLoadedText(decoded);
            setLoadedSize(Number(rawFile.bytes) || decoded.length);
            setLoadedVersion(null);
            setHasLoadedInitial(true);
            setLoadError('');
            if (opts?.forceHydrate || modeRef.current !== 'edit') {
              hydrateEditorFromText(decoded);
              if (opts?.forceHydrate) {
                dispatchSidePanel((prev) => updateSideTab(prev, tab.key, { dirty: false }));
              }
            }
            return true;
          }
        }
      } catch {
        /* fall through */
      }
      return false;
    };

    setLoading(true);
    setLoadError('');
    try {
      if (effectiveRoot === 'local') {
        const diskPath = resolveSafeLocalDiskPath(effectivePath);
        if (!diskPath) {
          setLoadError(
            lang === 'zh'
              ? '安全策略禁止读取该路径（无效路径或敏感文件）'
              : 'Access denied: cannot read this path (invalid or sensitive file).',
          );
          return;
        }
        if (typeof tauriBridge.readLocalFileBase64 !== 'function') {
          setLoadError(lang === 'zh' ? '当前环境不支持直接读取本地文件' : 'Local file reading is unavailable.');
          return;
        }
        const rawFile = await tauriBridge.readLocalFileBase64(
          diskPath,
          activePmMachine,
          DOC_MAX_BYTES,
        );
        if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
        if (!rawFile?.dataBase64) {
          setLoadError(lang === 'zh' ? '无法读取文件内容' : 'Could not read file content.');
          return;
        }
        const decoded = decodeBase64Utf8(rawFile.dataBase64);
        if (decoded === null) {
          setLoadError(
            lang === 'zh'
              ? '该文件为二进制文件，无法在面板内直接预览文本内容'
              : 'Binary file cannot be previewed as text.',
          );
          return;
        }
        setLoadedText(decoded);
        setLoadedSize(Number(rawFile.bytes) || decoded.length);
        setLoadedVersion(null);
        setHasLoadedInitial(true);
        if (opts?.forceHydrate || modeRef.current !== 'edit') {
          hydrateEditorFromText(decoded);
          if (opts?.forceHydrate) {
            dispatchSidePanel((prev) => updateSideTab(prev, tab.key, { dirty: false }));
          }
        }
        return;
      }

      // `pm.py project file` intentionally excludes `MEMORY.md` index files, so read
      // `<ledgerHome>/projects/<slug>/memory/MEMORY.md` (or `<ledgerHome>/memory/MEMORY.md`)
      // directly via the contained `readLocalFileBase64` bridge first.
      if (
        (effectiveRoot === 'memory' || effectiveRoot === 'personal') &&
        effectivePath === 'MEMORY.md'
      ) {
        const loadedFromDisk = await readTextFromDiskFallback();
        if (loadedFromDisk) return;
      }

      const res = await tauriBridge.pmProjectQuery<{
        root?: string;
        path?: string;
        text?: string;
        size?: number;
        version?: string;
      }>('file', ['--root', effectiveRoot, '--', slug, effectivePath], activePmMachine);
      if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;

      const text = typeof res === 'string' ? res : String(res?.text ?? '');
      const wasLoaded = hasLoadedInitialRef.current;
      setLoadedText(text);
      setLoadedSize(Number(res?.size) || text.length);
      setLoadedVersion(res?.version ? String(res.version) : null);
      setHasLoadedInitial(true);
      if (opts?.forceHydrate || modeRef.current !== 'edit' || !wasLoaded) {
        if (opts?.forceHydrate) {
          docEditorDraftCache.delete(draftCacheKey);
        }
        hydrateEditorFromText(text);
        if (opts?.forceHydrate) {
          dispatchSidePanel((prev) => updateSideTab(prev, tab.key, { dirty: false }));
        }
      }
    } catch (err) {
      if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
      // Fallback for untracked/gitignored repo files or memory index files via strictly
      // contained `readLocalFileBase64`.
      if (await readTextFromDiskFallback()) return;
      if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqSeq === fetchSeqRef.current && activePmKeyRef.current === targetPmKey) {
        setLoading(false);
      }
    }
  }, [
    hasActivePm,
    activePmKey,
    activePmMachine,
    activePmRepo,
    activePmFolders,
    activePmConversation,
    activePmWorktrees,
    mergedState.home,
    slug,
    docRoot,
    docPath,
    isNewDoc,
    isImage,
    bootstrap?.ledgerHome,
    lang,
    hydrateEditorFromText,
    dispatchSidePanel,
    tab.key,
    draftCacheKey,
  ]);

  const activeRemoteTick = activePmMachine ? remoteTick : 0;

  // Initial load & refresh on ledgerTick / remoteTick (only when not actively editing dirty draft,
  // or when mounted into edit mode before initial load completed)
  useEffect(() => {
    if (mode !== 'edit' || (!isNewDoc && !hasLoadedInitial)) {
      void fetchDoc();
    }
  }, [fetchDoc, ledgerTick, activeRemoteTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const editDisabled = !isNewDoc && (!hasLoadedInitial || loading);

  // Initialize editor fields when entering edit mode
  const enterEditMode = useCallback(() => {
    if (!isNewDoc && (!hasLoadedInitial || loading)) return;
    hydrateEditorFromText(loadedText);
    setDraftPathName(docPath);
    setSaveError('');
    setVersionConflict(false);
    setMode('edit');
  }, [isNewDoc, hasLoadedInitial, loading, hydrateEditorFromText, loadedText, docPath, setMode]);

  const serializedDraft = currentSerializedDraft;

  const isDirty = useMemo(() => {
    if (mode !== 'edit') return false;
    if (isNewDoc) return Boolean(draftBody.trim() || memDesc.trim());
    return serializedDraft.trim() !== loadedText.trim();
  }, [mode, isNewDoc, draftBody, memDesc, serializedDraft, loadedText]);

  // Sync dirty dot onto SideTab
  useEffect(() => {
    if (Boolean(tab.dirty) !== isDirty) {
      dispatchSidePanel((prev) => updateSideTab(prev, tab.key, { dirty: isDirty }));
    }
  }, [isDirty, tab.dirty, tab.key, dispatchSidePanel]);

  const handleSave = useCallback(
    async (opts: { forceOverwrite?: boolean; closeAfter?: boolean } = {}) => {
      if (!activePm || !slug || !writable || saving) return;
      setSaving(true);
      setSaveError('');

      const targetRelPath = currentTargetRelPath;
      const submittedKey = draftCacheKey;
      const submittedHostId = hostId;
      const submittedText = serializedDraft;
      const submittedRev = draftRevisionRef.current;

      const args = ['project', 'save', '--root', docRoot, `--text=${submittedText}`];
      if (!opts.forceOverwrite) {
        if (isNewDoc) {
          args.push('--if-version=new');
        } else if (loadedVersion) {
          args.push(`--if-version=${loadedVersion}`);
        }
      }
      args.push('--', slug, targetRelPath);

      try {
        const res = await tauriBridge.pmExec(args, activePm.machine, activePm.repo);
        const combinedOut = `${res.stdout || ''}\n${res.stderr || ''}`;
        if (res.code === 4 || /"error"\s*:\s*"conflict"/i.test(combinedOut)) {
          const conflictMsg =
            lang === 'zh'
              ? '磁盘上的文件版本已变更，请选择重新加载或强制覆盖。'
              : 'File changed on disk since you started editing.';
          const curCache = docEditorDraftCache.get(submittedKey);
          if (curCache) {
            docEditorDraftCache.set(submittedKey, {
              ...curCache,
              versionConflict: true,
              saveError: conflictMsg,
            });
          }
          notifyDocSaveSync(submittedKey, {
            kind: 'error',
            versionConflict: true,
            saveError: conflictMsg,
          });
          return;
        }
        if (res.code !== 0) {
          const errMsg = (res.stderr || res.stdout || `Save failed (${res.code})`).trim();
          const curCache = docEditorDraftCache.get(submittedKey);
          if (curCache) {
            docEditorDraftCache.set(submittedKey, {
              ...curCache,
              versionConflict: false,
              saveError: errMsg,
            });
          }
          notifyDocSaveSync(submittedKey, {
            kind: 'error',
            versionConflict: false,
            saveError: errMsg,
          });
          return;
        }

        let savedVersion: string | null = null;
        try {
          const parsedOut = JSON.parse(res.stdout.trim()) as { version?: string };
          if (parsedOut?.version) savedVersion = String(parsedOut.version);
        } catch {
          /* refresh via fetchDoc */
        }

        // Check whether newer edits arrived while this save was in flight (same instance OR post-split remount)
        const latestCache = docEditorDraftCache.get(submittedKey);
        const currentLiveText = isMountedRef.current
          ? draftSnapshotRef.current.serializedDraft
          : latestCache?.serializedDraft;
        const currentLivePath = isMountedRef.current
          ? draftSnapshotRef.current.targetRelPath
          : latestCache?.targetRelPath;
        const currentLiveRev = isMountedRef.current
          ? draftRevisionRef.current
          : (latestCache?.revision ?? submittedRev);
        const draftChangedSinceSubmit =
          currentLiveRev > submittedRev ||
          (currentLiveText !== undefined && currentLiveText !== submittedText) ||
          (currentLivePath !== undefined && currentLivePath !== targetRelPath);

        if (draftChangedSinceSubmit) {
          // User continued editing during in-flight save: update baseline version/text ONLY; keep draft & edit mode!
          if (latestCache) {
            docEditorDraftCache.set(submittedKey, {
              ...latestCache,
              docPath: targetRelPath,
              isNewDoc: false,
              loadedText: submittedText,
              loadedVersion: savedVersion ?? latestCache.loadedVersion,
              hasLoadedInitial: true,
              versionConflict: false,
              saveError: '',
            });
          }
          notifyDocSaveSync(submittedKey, {
            kind: 'saved',
            docPath: targetRelPath,
            isNewDoc: false,
            loadedText: submittedText,
            loadedVersion: savedVersion,
            exitEditMode: false,
          });
          if (hostIdRef.current === submittedHostId) {
            dispatchSidePanel((prev) =>
              updateSideTab(prev, tab.key, {
                title: fileName(targetRelPath),
                dirty: true,
                payload: {
                  root: docRoot,
                  path: targetRelPath,
                  isNew: false,
                  mode: 'edit',
                },
              }),
            );
          }
          await refreshAll();
          return;
        }

        modeRef.current = 'read';
        docEditorDraftCache.delete(submittedKey);
        notifyDocSaveSync(submittedKey, {
          kind: 'saved',
          docPath: targetRelPath,
          isNewDoc: false,
          loadedText: submittedText,
          loadedVersion: savedVersion,
          exitEditMode: !opts.closeAfter,
        });

        if (hostIdRef.current === submittedHostId) {
          dispatchSidePanel((prev) => {
            const updated = updateSideTab(prev, tab.key, {
              title: fileName(targetRelPath),
              dirty: false,
              payload: {
                root: docRoot,
                path: targetRelPath,
                isNew: false,
                mode: 'read',
              },
            });
            return opts.closeAfter ? closeSideTab(updated, tab.key, { force: true }) : updated;
          });
        }

        if (!opts.closeAfter && isMountedRef.current) {
          void fetchDoc();
        }
        await refreshAll();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const curCache = docEditorDraftCache.get(submittedKey);
        if (curCache) {
          docEditorDraftCache.set(submittedKey, {
            ...curCache,
            versionConflict: false,
            saveError: errMsg,
          });
        }
        notifyDocSaveSync(submittedKey, {
          kind: 'error',
          versionConflict: false,
          saveError: errMsg,
        });
      } finally {
        if (isMountedRef.current) {
          setSaving(false);
        }
      }
    },
    [
      activePm,
      hostId,
      slug,
      writable,
      saving,
      currentTargetRelPath,
      docRoot,
      serializedDraft,
      isNewDoc,
      loadedVersion,
      lang,
      dispatchSidePanel,
      tab.key,
      tab.payload,
      draftCacheKey,
      fetchDoc,
      refreshAll,
    ],
  );

  // Listen for `Cmd+S` / `Ctrl+S` while editing — only when workbench is visibly open AND focus is inside this editor/pane
  useEffect(() => {
    if (mode !== 'edit' || !sidePanel.panelOpen || sidePanel.showingIndex) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        const rootEl = rootRef.current;
        if (!rootEl || rootEl.closest('[aria-hidden="true"]')) return;
        const targetNode =
          e.target instanceof Node && e.target !== document
            ? e.target
            : document.activeElement;
        if (!targetNode) return;

        const targetInsideThisDoc = rootEl.contains(targetNode);
        if (!targetInsideThisDoc) {
          const targetEl = targetNode instanceof Element ? targetNode : null;
          const ownPaneEl = rootEl.closest('[data-workbench-pane-id]');
          const targetInOwnPane = Boolean(ownPaneEl && ownPaneEl.contains(targetNode));
          const insideAnotherDoc = Boolean(targetEl?.closest('[data-doc-tab-root="true"]'));
          if (!targetInOwnPane || insideAnotherDoc || !isFocused) {
            return;
          }
        }
        e.preventDefault();
        e.stopPropagation();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, sidePanel.panelOpen, sidePanel.showingIndex, isFocused, handleSave]);

  // Listen for "Save & close" event from SplitWorkbench dirty confirmation banner
  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tabKey?: string }>).detail;
      if (detail?.tabKey === tab.key) {
        void handleSave({ closeAfter: true });
      }
    };
    window.addEventListener(SAVE_AND_CLOSE_TAB_EVENT, handler);
    return () => window.removeEventListener(SAVE_AND_CLOSE_TAB_EVENT, handler);
  }, [tab.key, handleSave]);

  // Fetch History when entering `history` mode
  const fetchHistory = useCallback(async () => {
    if (!activePm || !slug || !supportsHistory) return;
    setHistoryLoading(true);
    try {
      const args = ['--root', docRoot, '--', slug];
      if (docPath) args.push(docPath);
      const res = await tauriBridge.pmProjectQuery<{ items?: HistoryItem[] }>(
        'history',
        args,
        activePm.machine,
      );
      setHistoryItems(Array.isArray(res?.items) ? res.items : []);
    } catch {
      setHistoryItems([]);
    } finally {
      setHistoryLoading(false);
    }
  }, [activePm, slug, supportsHistory, docRoot, docPath]);

  useEffect(() => {
    if (mode === 'history') {
      void fetchHistory();
    }
  }, [mode, fetchHistory]);

  const handleRestoreVersion = useCallback(
    async (item: HistoryItem) => {
      if (!activePm || !slug) return;
      const ver = String(item.version || item.id || '');
      const targetRel = String(item.path || docPath || '');
      setRestoringVer(ver || '__latest__');
      try {
        const args = ['project', 'restore', '--root', docRoot];
        if (ver) args.push(`--version=${ver}`);
        args.push('--', slug, targetRel);
        const res = await tauriBridge.pmExec(args, activePm.machine, activePm.repo);
        if (res.code === 0) {
          setMode('read');
          await fetchDoc();
          await refreshAll();
        }
      } finally {
        setRestoringVer(null);
      }
    },
    [activePm, slug, docPath, docRoot, setMode, fetchDoc, refreshAll],
  );

  const handleDeleteDoc = useCallback(async () => {
    if (!activePm || !slug || !writable || deleting) return;
    setDeleting(true);
    try {
      const args = ['project', 'delete', '--root', docRoot];
      if (loadedVersion) args.push(`--if-version=${loadedVersion}`);
      args.push('--', slug, docPath);
      const res = await tauriBridge.pmExec(args, activePm.machine, activePm.repo);
      if (res.code === 0) {
        modeRef.current = 'read';
        docEditorDraftCache.delete(draftCacheKey);
        dispatchSidePanel((prev) => closeSideTab(prev, tab.key, { force: true }));
        await (activePm.machine ? refreshRemote() : refreshAll());
      } else {
        setLoadError((res.stderr || res.stdout || `Delete failed`).trim());
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
    }
  }, [activePm, slug, writable, deleting, docRoot, loadedVersion, docPath, dispatchSidePanel, tab.key, refreshAll, refreshRemote]);

  const parsedReadFrontmatter = useMemo(() => parseFrontmatter(loadedText), [loadedText]);

  const readDisplayBody = useMemo(() => {
    const raw = isMemory && parsedReadFrontmatter.hasFrontmatter
      ? parsedReadFrontmatter.body
      : loadedText;
    if (!showFullBytes && raw.length > DOC_INITIAL_BYTES) {
      return raw.slice(0, DOC_INITIAL_BYTES);
    }
    return raw;
  }, [isMemory, parsedReadFrontmatter, loadedText, showFullBytes]);

  const findTerms = useMemo(() => {
    const q = findQuery.trim();
    return q ? [q] : [];
  }, [findQuery]);

  const findMatchCount = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q || !loadedText) return 0;
    let count = 0;
    let idx = 0;
    const low = loadedText.toLowerCase();
    while ((idx = low.indexOf(q, idx)) >= 0) {
      count++;
      idx += q.length;
    }
    return count;
  }, [findQuery, loadedText]);

  const baseDir = useMemo(() => {
    const idx = docPath.lastIndexOf('/');
    return idx >= 0 ? docPath.slice(0, idx) : '';
  }, [docPath]);

  const isMarkdownFile = /\.(?:md|markdown)$/i.test(docPath) || isMemory;
  const canOpenExternalLocal = Boolean(
    docRoot === 'local' &&
      docPath &&
      !activePmMachine &&
      !tauriBridge.isRemoteModeActive() &&
      !tauriBridge.isIosOrMobilePlatform() &&
      tauriBridge.isTauri(),
  );

  return (
    <div
      ref={rootRef}
      data-doc-tab-root="true"
      data-doc-tab-key={tab.key}
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
    >
      {/* Context Sub-Toolbar */}
      <div
        style={{
          minHeight: 36,
          padding: '4px 12px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
          {!writable && <Lock size={11.5} style={{ color: 'var(--dim)', flexShrink: 0 }} />}
          <span
            className="font-mono selectable-text"
            style={{
              fontSize: 11.5,
              color: 'var(--muted)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {docRoot === 'local' ? docPath : `${docRoot}/${docPath}`}
          </span>
          {loadedSize > 0 && (
            <span className="tabular-nums" style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}>
              {formatBytes(loadedSize)}
            </span>
          )}
        </div>

        {/* Mode Switch & Document Actions */}
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 2,
              padding: 2,
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
            }}
          >
            <button
              type="button"
              onClick={() => setMode('read')}
              style={{
                height: 24,
                padding: '0 8px',
                borderRadius: 'var(--radius-xs)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11.5,
                fontWeight: mode === 'read' ? 600 : 400,
                color: mode === 'read' ? 'var(--foreground)' : 'var(--muted)',
                backgroundColor: mode === 'read' ? 'var(--raised)' : 'transparent',
              }}
            >
              <Eye size={11.5} />
              <span>{lang === 'zh' ? '阅读' : 'Read'}</span>
            </button>

            {mode === 'read' && isMarkdownFile && !isImage && (
              <>
                <button
                  type="button"
                  data-testid="doc-mode-preview"
                  onClick={() => setMdReadMode('preview')}
                  style={{
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-xs)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 11.5,
                    fontWeight: mdReadMode === 'preview' ? 600 : 400,
                    color: mdReadMode === 'preview' ? 'var(--foreground)' : 'var(--muted)',
                    backgroundColor: mdReadMode === 'preview' ? 'var(--raised)' : 'transparent',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <Eye size={11.5} />
                  <span>{lang === 'zh' ? '预览' : 'Preview'}</span>
                </button>
                <button
                  type="button"
                  data-testid="doc-mode-source"
                  onClick={() => setMdReadMode('source')}
                  style={{
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-xs)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    fontSize: 11.5,
                    fontWeight: mdReadMode === 'source' ? 600 : 400,
                    color: mdReadMode === 'source' ? 'var(--foreground)' : 'var(--muted)',
                    backgroundColor: mdReadMode === 'source' ? 'var(--raised)' : 'transparent',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <Code2 size={11.5} />
                  <span>{lang === 'zh' ? '源码' : 'Source'}</span>
                </button>
              </>
            )}

            {writable && !isImage && (
              <button
                type="button"
                data-testid="doc-edit-btn"
                disabled={editDisabled}
                onClick={enterEditMode}
                style={{
                  height: 24,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-xs)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 11.5,
                  fontWeight: mode === 'edit' ? 600 : 400,
                  color: mode === 'edit' ? 'var(--foreground)' : 'var(--muted)',
                  backgroundColor: mode === 'edit' ? 'var(--raised)' : 'transparent',
                  opacity: editDisabled ? 0.45 : 1,
                  cursor: editDisabled ? 'not-allowed' : 'pointer',
                }}
              >
                <Edit3 size={11.5} />
                <span>{t(lang, 'editDoc')}</span>
              </button>
            )}

            {supportsHistory && !isNewDoc && (
              <button
                type="button"
                onClick={() => setMode('history')}
                style={{
                  height: 24,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-xs)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 11.5,
                  fontWeight: mode === 'history' ? 600 : 400,
                  color: mode === 'history' ? 'var(--foreground)' : 'var(--muted)',
                  backgroundColor: mode === 'history' ? 'var(--raised)' : 'transparent',
                }}
              >
                <History size={11.5} />
                <span>{lang === 'zh' ? '历史' : 'History'}</span>
              </button>
            )}
          </div>

          {canOpenExternalLocal && (
            <>
              <button
                type="button"
                data-testid="doc-open-in-system-btn"
                onClick={() => void tauriBridge.openInSystem(docPath)}
                title={lang === 'zh' ? '在系统默认应用中打开' : 'Open in System'}
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 'var(--radius-md)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--muted)',
                }}
              >
                <ExternalLink size={13} />
              </button>
              <button
                type="button"
                data-testid="doc-reveal-in-finder-btn"
                onClick={() => void tauriBridge.revealInFinder(docPath)}
                title={lang === 'zh' ? '在访达中显示' : 'Reveal in Finder'}
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 'var(--radius-md)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--muted)',
                }}
              >
                <FolderOpen size={13} />
              </button>
            </>
          )}

          {mode === 'read' && !isImage && loadedText && (
            <button
              type="button"
              data-testid="doc-copy-btn"
              onClick={() => {
                void copyTextToClipboard(loadedText).then((ok) => {
                  if (!ok) return;
                  setCopiedContent(true);
                  window.setTimeout(() => setCopiedContent(false), 1500);
                });
              }}
              title={lang === 'zh' ? '复制全文' : 'Copy content'}
              style={{
                height: 26,
                padding: '0 8px',
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11.5,
                color: copiedContent ? 'var(--done)' : 'var(--muted)',
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              {copiedContent ? <Check size={12.5} /> : <Copy size={12.5} />}
              <span>{copiedContent ? (lang === 'zh' ? '已复制' : 'Copied') : lang === 'zh' ? '复制' : 'Copy'}</span>
            </button>
          )}

          {mode === 'read' && !isImage && (
            <button
              type="button"
              onClick={() => setFindOpen((prev) => !prev)}
              title={t(lang, 'findInDoc')}
              style={{
                width: 26,
                height: 26,
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: findOpen ? 'var(--accent)' : 'var(--muted)',
              }}
            >
              <Search size={13} />
            </button>
          )}

          {writable && !isNewDoc && mode !== 'edit' && (
            <button
              type="button"
              onClick={() => setConfirmDelete((prev) => !prev)}
              title={lang === 'zh' ? '删除（保留历史可恢复）' : 'Delete (kept in history)'}
              style={{
                width: 26,
                height: 26,
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: confirmDelete ? 'var(--ansi1)' : 'var(--muted)',
              }}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Inline Delete Confirmation */}
      {confirmDelete && (
        <div
          style={{
            padding: '7px 12px',
            backgroundColor: 'color-mix(in srgb, var(--ansi1) 12%, var(--background))',
            borderBottom: '1px solid color-mix(in srgb, var(--ansi1) 30%, transparent)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: 12,
          }}
        >
          <span>
            {lang === 'zh' ? '确定移入历史归档？可随时从「历史」恢复。' : 'Delete document? Recoverable from History.'}
          </span>
          <div style={{ display: 'inline-flex', gap: 6 }}>
            <button
              type="button"
              disabled={deleting || loading}
              onClick={() => void handleDeleteDoc()}
              style={{
                padding: '3px 8px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--ansi1)',
                color: 'var(--on-emphasis)',
                fontSize: 11.5,
                fontWeight: 600,
              }}
            >
              {lang === 'zh' ? '确认删除' : 'Delete'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmDelete(false)}
              style={{ padding: '3px 8px', fontSize: 11.5, color: 'var(--muted)' }}
            >
              {lang === 'zh' ? '取消' : 'Cancel'}
            </button>
          </div>
        </div>
      )}

      {/* In-Doc Search Bar */}
      {findOpen && mode === 'read' && (
        <div
          style={{
            padding: '6px 12px',
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--surface)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <Search size={13} style={{ color: 'var(--dim)' }} />
          <input
            type="text"
            autoFocus
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            placeholder={t(lang, 'findInDoc')}
            style={{
              flex: 1,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              fontSize: 12.5,
            }}
          />
          {findQuery && (
            <span className="tabular-nums" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
              {findMatchCount} {lang === 'zh' ? '处匹配' : 'matches'}
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              setFindOpen(false);
              setFindQuery('');
            }}
            style={{ color: 'var(--muted)', display: 'inline-flex' }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Main Content By Mode */}
      {mode === 'edit' ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {/* Editor Controls & Metadata Header */}
          <div
            style={{
              padding: '8px 14px',
              borderBottom: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--surface)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {isMemory ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <input
                  type="text"
                  value={memName}
                  onChange={(e) => setMemName(e.target.value)}
                  placeholder={lang === 'zh' ? '记忆标识名 (slug)' : 'Memory slug'}
                  className="font-mono"
                  style={{
                    flex: '1 1 140px',
                    height: 28,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--background)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                />
                <select
                  value={memType}
                  onChange={(e) => setMemType(e.target.value)}
                  style={{
                    height: 28,
                    padding: '0 6px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--background)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                >
                  {(docRoot === 'personal'
                    ? ['user', 'feedback', 'reference']
                    : ['project', 'feedback', 'reference', 'pitfall']
                  ).map((tp) => (
                    <option key={tp} value={tp}>
                      {t(lang, `memType_${tp}`)}
                    </option>
                  ))}
                </select>
                {docRoot !== 'personal' && (
                  <select
                    value={memTopic}
                    onChange={(e) => setMemTopic(e.target.value)}
                    style={{
                      height: 28,
                      padding: '0 6px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--background)',
                      border: '1px solid var(--border)',
                      fontSize: 12,
                    }}
                  >
                    {MEMORY_TOPICS.map((top) => (
                      <option key={top} value={top}>
                        {t(lang, `topic_${top}`)}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="text"
                  value={memDesc}
                  onChange={(e) => setMemDesc(e.target.value)}
                  placeholder={lang === 'zh' ? '一句话摘要描述…' : 'One-line description…'}
                  style={{
                    flex: '2 1 220px',
                    height: 28,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--background)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                />
              </div>
            ) : isNewDoc ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className="font-mono" style={{ fontSize: 12, color: 'var(--muted)' }}>
                  docs/
                </span>
                <input
                  type="text"
                  value={draftPathName}
                  onChange={(e) => setDraftPathName(e.target.value)}
                  placeholder="design-notes.md"
                  className="font-mono"
                  style={{
                    flex: 1,
                    height: 28,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--background)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                />
              </div>
            ) : null}

            {/* Layout Switch + Save / Cancel */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div
                style={{
                  display: 'inline-flex',
                  gap: 2,
                  padding: 2,
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                {(
                  [
                    { id: 'source' as const, label: lang === 'zh' ? '源码' : 'Source' },
                    { id: 'split' as const, label: lang === 'zh' ? '分屏预览' : 'Split' },
                    { id: 'preview' as const, label: lang === 'zh' ? '预览' : 'Preview' },
                  ] as const
                ).map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    onClick={() => setEditorLayout(l.id)}
                    style={{
                      height: 23,
                      padding: '0 8px',
                      borderRadius: 'var(--radius-xs)',
                      fontSize: 11.5,
                      color: editorLayout === l.id ? 'var(--foreground)' : 'var(--muted)',
                      backgroundColor: editorLayout === l.id ? 'var(--raised)' : 'transparent',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                    }}
                  >
                    {l.id === 'split' && <Columns2 size={11} />}
                    <span>{l.label}</span>
                  </button>
                ))}
              </div>

              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  onClick={() => {
                    dispatchSidePanel((prev) => updateSideTab(prev, tab.key, { dirty: false }));
                    setMode('read');
                  }}
                  style={{
                    height: 26,
                    padding: '0 9px',
                    borderRadius: 'var(--radius-md)',
                    fontSize: 12,
                    color: 'var(--muted)',
                  }}
                >
                  {t(lang, 'cancelEdit')}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  style={{
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--accent)',
                    color: 'var(--accent-fg)',
                    fontSize: 12,
                    fontWeight: 600,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  {saving ? <Loader2 size={12} className="spinner" /> : <Save size={12} />}
                  <span>{t(lang, 'saveEdit')}</span>
                </button>
              </div>
            </div>

            {/* Version Conflict Banner */}
            {versionConflict && (
              <div
                style={{
                  padding: '8px 10px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'color-mix(in srgb, var(--blocked) 14%, var(--background))',
                  border: '1px solid color-mix(in srgb, var(--blocked) 40%, transparent)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--blocked)' }}>
                  <AlertTriangle size={13.5} />
                  <span>{saveError}</span>
                </div>
                <div style={{ display: 'inline-flex', gap: 6 }}>
                  <button
                    type="button"
                    data-testid="doc-conflict-reload-btn"
                    onClick={async () => {
                      setVersionConflict(false);
                      setSaveError('');
                      await fetchDoc({ forceHydrate: true });
                    }}
                    style={{
                      padding: '3px 8px',
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      fontSize: 11.5,
                    }}
                  >
                    {lang === 'zh' ? '重新加载磁盘版本' : 'Reload disk version'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSave({ forceOverwrite: true })}
                    style={{
                      padding: '3px 8px',
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--blocked)',
                      color: 'var(--on-emphasis)',
                      fontSize: 11.5,
                      fontWeight: 600,
                    }}
                  >
                    {lang === 'zh' ? '强制覆盖保存' : 'Overwrite anyway'}
                  </button>
                </div>
              </div>
            )}

            {saveError && !versionConflict && (
              <div style={{ fontSize: 11.5, color: 'var(--ansi1)' }}>{saveError}</div>
            )}
          </div>

          {/* Split / Source / Preview Editor Area */}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
            {(editorLayout === 'source' || editorLayout === 'split') && (
              <textarea
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
                data-allow-esc-pass="true"
                placeholder={lang === 'zh' ? '输入 Markdown 正文…' : 'Write Markdown…'}
                className="font-mono"
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: '100%',
                  padding: '14px 16px',
                  background: 'var(--background)',
                  border: 'none',
                  borderRight: editorLayout === 'split' ? '1px solid var(--border)' : 'none',
                  outline: 'none',
                  resize: 'none',
                  fontSize: 12.5,
                  lineHeight: 1.6,
                  color: 'var(--foreground)',
                }}
              />
            )}
            {(editorLayout === 'preview' || editorLayout === 'split') && (
              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: '100%',
                  overflowY: 'auto',
                  padding: '14px 18px 24px',
                  backgroundColor:
                    editorLayout === 'split'
                      ? 'color-mix(in srgb, var(--surface) 35%, var(--background))'
                      : 'var(--background)',
                }}
              >
                <MarkdownContent markdown={draftBody} baseRoot={docRoot} baseDir={baseDir} />
              </div>
            )}
          </div>
        </div>
      ) : mode === 'history' ? (
        /* ---- History & One-Click Restore View ---- */
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: '12px 14px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          {historyLoading ? (
            <div
              style={{
                padding: '28px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                color: 'var(--muted)',
                fontSize: 12.5,
              }}
            >
              <Loader2 size={15} className="spinner" />
              <span>{lang === 'zh' ? '正在读取历史版本…' : 'Loading version history…'}</span>
            </div>
          ) : historyItems.length === 0 ? (
            <div
              style={{
                padding: '28px 14px',
                textAlign: 'center',
                color: 'var(--dim)',
                fontSize: 12.5,
              }}
            >
              {lang === 'zh' ? '暂无历史备份记录' : 'No saved history versions yet.'}
            </div>
          ) : (
            historyItems.map((item, idx) => {
              const ver = String(item.version || item.id || '');
              const rawStamp = item.at || item.modified;
              const stamp = rawStamp
                ? clock(
                    {
                      at: String(rawStamp),
                      at_ms: item.at_ms,
                      ts_ms: item.ts_ms,
                      tz: item.tz,
                    },
                    todayDateString(),
                    machineClockOffsetMs(mergedState, activePmMachine),
                  )
                : ver;
              const who = String(item.by || item.writer || '');
              return (
                <div
                  key={`${ver}:${idx}`}
                  style={{
                    padding: '9px 12px',
                    borderRadius: 'var(--radius-lg)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="font-mono tabular-nums" style={{ fontSize: 12, fontWeight: 600 }}>
                        {stamp || `#${idx + 1}`}
                      </span>
                      {who && <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>{who}</span>}
                      {item.size ? (
                        <span className="tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
                          {formatBytes(item.size)}
                        </span>
                      ) : null}
                    </div>
                    {item.why && (
                      <div style={{ marginTop: 2, fontSize: 11.5, color: 'var(--muted)' }}>
                        {String(item.why)}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={restoringVer !== null}
                    onClick={() => void handleRestoreVersion(item)}
                    style={{
                      height: 26,
                      padding: '0 9px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--background)',
                      border: '1px solid var(--border)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: 11.5,
                      fontWeight: 500,
                      color: 'var(--accent)',
                      flexShrink: 0,
                    }}
                  >
                    {restoringVer === (ver || '__latest__') ? (
                      <Loader2 size={11.5} className="spinner" />
                    ) : (
                      <RotateCcw size={11.5} />
                    )}
                    <span>{t(lang, 'restore')}</span>
                  </button>
                </div>
              );
            })
          )}
        </div>
      ) : (
        /* ---- Read View (Markdown / Code / Image) ---- */
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: '16px 24px 28px',
          }}
        >
          <div style={{ maxWidth: 680, margin: '0 auto' }}>
            {loading && !loadedText && !imageDataUrl ? (
              <div
                style={{
                  padding: '32px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  color: 'var(--muted)',
                  fontSize: 12.5,
                }}
              >
                <Loader2 size={15} className="spinner" />
                <span>{lang === 'zh' ? '正在读取文档…' : 'Loading document…'}</span>
              </div>
            ) : loadError ? (
              <div
                style={{
                  padding: '14px 16px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'color-mix(in srgb, var(--ansi1) 10%, var(--surface))',
                  border: '1px solid color-mix(in srgb, var(--ansi1) 30%, transparent)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  fontSize: 12.5,
                  color: 'var(--ansi1)',
                }}
              >
                <span>{loadError}</span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {canOpenExternalLocal && (
                    <button
                      type="button"
                      onClick={() => void tauriBridge.openInSystem(docPath)}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--surface)',
                        color: 'var(--foreground)',
                        fontSize: 11.5,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      <ExternalLink size={11.5} />
                      <span>{lang === 'zh' ? '在系统中打开' : 'Open in System'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => dispatchSidePanel((prev) => closeSideTab(prev, tab.key, { force: true }))}
                    style={{
                      padding: '4px 10px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--surface)',
                      color: 'var(--foreground)',
                      fontSize: 11.5,
                    }}
                  >
                    {t(lang, 'sideTabClose')}
                  </button>
                </div>
              </div>
            ) : isImage ? (
              imageDataUrl ? (
                <div style={{ textAlign: 'center' }}>
                  <img
                    src={imageDataUrl}
                    alt={fileName(docPath)}
                    onClick={() =>
                      setLightboxImage({
                        src: imageDataUrl,
                        path: imageDiskPath || undefined,
                        machine: activePm?.machine ?? null,
                        alt: fileName(docPath),
                      })
                    }
                    style={{
                      maxWidth: '100%',
                      borderRadius: 'var(--radius-xl)',
                      border: '1px solid var(--border)',
                      cursor: 'zoom-in',
                    }}
                  />
                </div>
              ) : null
            ) : (
              <>
                {/* Memory Frontmatter Card */}
                {isMemory && parsedReadFrontmatter.hasFrontmatter && (
                  <div
                    style={{
                      marginBottom: 14,
                      padding: '10px 12px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                      {parsedReadFrontmatter.fields.type && (
                        <span
                          style={{
                            padding: '1px 6px',
                            borderRadius: 'var(--radius-xs)',
                            fontSize: 11,
                            fontWeight: 600,
                            backgroundColor: 'var(--selected)',
                            color: 'var(--accent)',
                          }}
                        >
                          {t(lang, `memType_${parsedReadFrontmatter.fields.type}`)}
                        </span>
                      )}
                      {parsedReadFrontmatter.fields.topic && (
                        <span
                          style={{
                            padding: '1px 6px',
                            borderRadius: 'var(--radius-xs)',
                            fontSize: 11,
                            backgroundColor: 'var(--raised)',
                            color: 'var(--muted)',
                          }}
                        >
                          {t(lang, `topic_${parsedReadFrontmatter.fields.topic}`)}
                        </span>
                      )}
                      {parsedReadFrontmatter.fields.modified && (
                        <span className="tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
                          {parsedReadFrontmatter.fields.modified}
                        </span>
                      )}
                    </div>
                    {parsedReadFrontmatter.fields.description && (
                      <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                        {parsedReadFrontmatter.fields.description}
                      </div>
                    )}
                    {parsedReadFrontmatter.fields.quote && (
                      <div style={{ fontSize: 12, fontStyle: 'italic', color: 'var(--dim)' }}>
                        {t(lang, 'memQuote', parsedReadFrontmatter.fields.quote)}
                      </div>
                    )}
                  </div>
                )}

                {isMarkdownFile && mdReadMode === 'preview' ? (
                  <div data-testid="doc-markdown-preview">
                    <MarkdownContent
                      markdown={readDisplayBody}
                      pm={effectivePm}
                      baseRoot={docRoot}
                      baseDir={baseDir}
                      machine={activePmMachine}
                      highlightTerms={findTerms}
                      onOpenLocalFile={openLocalFileInPanel}
                    />
                  </div>
                ) : (
                  <HighlightedCodeViewer
                    code={readDisplayBody}
                    filePath={docPath}
                    lang={lang}
                    findTerms={findTerms}
                    testId={isMarkdownFile ? 'doc-markdown-source' : 'doc-code-viewer'}
                  />
                )}

                {!showFullBytes && loadedText.length > DOC_INITIAL_BYTES && (
                  <button
                    type="button"
                    onClick={() => setShowFullBytes(true)}
                    style={{
                      marginTop: 14,
                      padding: '6px 12px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      fontSize: 12,
                      color: 'var(--accent)',
                    }}
                  >
                    {lang === 'zh'
                      ? `显示完整文档 (${formatBytes(loadedSize)})`
                      : `Show full document (${formatBytes(loadedSize)})`}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
