import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  File as FileIcon,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Info,
  Loader2,
  RefreshCw,
  Search,
  WrapText,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { DirEntryItem } from '../../bridge/types';
import {
  formatBytes,
  isImagePath,
  projectFolders,
  shortPath,
  type SideTab,
  t,
  updateSideTab,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { MarkdownContent } from './MarkdownContent';

export interface FilesTabViewProps {
  tab: SideTab;
  panelWidth?: number;
}

const FILES_PREVIEW_MAX_BYTES = 512 * 1024; // 512 KB soft limit
const FILES_FORCE_MAX_BYTES = 2 * 1024 * 1024; // 2 MB hard limit

const KNOWN_BINARY_EXTS = new Set([
  'pdf',
  'zip',
  'gz',
  'tgz',
  'tar',
  '7z',
  'rar',
  'bz2',
  'xz',
  'wasm',
  'exe',
  'dll',
  'so',
  'dylib',
  'a',
  'o',
  'obj',
  'class',
  'jar',
  'pyc',
  'pyo',
  'icns',
  'ttf',
  'otf',
  'woff',
  'woff2',
  'eot',
  'mp3',
  'wav',
  'flac',
  'ogg',
  'mp4',
  'mov',
  'avi',
  'mkv',
  'webm',
  'sqlite',
  'sqlite3',
  'db',
  'bin',
  'dmg',
  'pkg',
  'iso',
]);

function fileExt(path: string): string {
  const base = path.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function isKnownBinaryFile(path: string): boolean {
  const ext = fileExt(path);
  return Boolean(ext && KNOWN_BINARY_EXTS.has(ext));
}

function isMarkdownFile(path: string): boolean {
  const ext = fileExt(path);
  return ext === 'md' || ext === 'markdown' || ext === 'mdx';
}

function isCodeFile(path: string): boolean {
  const ext = fileExt(path);
  return [
    'ts',
    'tsx',
    'js',
    'jsx',
    'mjs',
    'cjs',
    'rs',
    'py',
    'go',
    'java',
    'kt',
    'swift',
    'c',
    'cc',
    'cpp',
    'h',
    'hpp',
    'cs',
    'rb',
    'php',
    'sh',
    'zsh',
    'bash',
    'css',
    'scss',
    'html',
    'xml',
    'json',
    'yaml',
    'yml',
    'toml',
    'sql',
  ].includes(ext);
}

function decodeBase64Text(b64: string): { ok: true; text: string } | { ok: false; binary: true } {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  if (!clean) return { ok: true, text: '' };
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
    return { ok: false, binary: true };
  }

  const sampleLen = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (bytes[i] === 0) return { ok: false, binary: true };
  }
  const text =
    typeof TextDecoder !== 'undefined'
      ? new TextDecoder('utf-8', { fatal: false }).decode(bytes)
      : Buffer.from(bytes).toString('utf8');
  return { ok: true, text };
}

function normalizePathSlashes(raw: string): string {
  const unified = String(raw ?? '').trim().replace(/\\/g, '/');
  if (unified === '/' || /^[A-Za-z]:\/$/.test(unified)) return unified;
  return unified.replace(/\/+$/, '');
}

function isAbsoluteAnyPath(raw: string): boolean {
  const trimmed = String(raw ?? '').trim();
  return (
    trimmed.startsWith('/') ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  );
}

export function joinRootPath(root: string, rel: string): string {
  const cleanRelRaw = String(rel ?? '').trim();
  if (!cleanRelRaw) return root;
  if (isAbsoluteAnyPath(cleanRelRaw)) {
    return cleanRelRaw;
  }
  const useBackslash = /^[A-Za-z]:\\/.test(root) && !root.includes('/');
  const cleanRoot = normalizePathSlashes(root);
  const cleanRel = cleanRelRaw.replace(/\\/g, '/').replace(/^\/+/, '');
  const joined = cleanRoot ? `${cleanRoot}/${cleanRel}` : cleanRel;
  return useBackslash ? joined.replace(/\//g, '\\') : joined;
}

export function relativeToRoots(roots: string[], full: string): string {
  const normFull = normalizePathSlashes(full);
  const fullIsWin = /^[A-Za-z]:\//.test(normFull);
  for (const rawRoot of roots) {
    const normRoot = normalizePathSlashes(rawRoot);
    if (!normRoot) continue;
    if (fullIsWin) {
      if (normFull.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
        return normFull.slice(normRoot.length + 1);
      }
    } else if (normFull.startsWith(`${normRoot}/`)) {
      return normFull.slice(normRoot.length + 1);
    }
  }
  return normFull;
}

function isMissingEntriesRouteError(err: unknown): boolean {
  if (err && typeof err === 'object' && 'status' in err && Number((err as { status?: unknown }).status) === 404) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b404\b|api route not found|not_found|unknown command.*list_dir_entries/i.test(msg);
}

interface PreviewState {
  path: string;
  relPath: string;
  size: number;
  status: 'idle' | 'loading' | 'text' | 'image' | 'binary' | 'too-large' | 'error';
  text?: string;
  imageUrl?: string;
  error?: string;
}

function renderEntryIcon(entry: DirEntryItem, expanded: boolean) {
  if (entry.isDir) {
    return expanded ? (
      <FolderOpen size={13.5} style={{ color: 'var(--muted)', flexShrink: 0 }} />
    ) : (
      <Folder size={13.5} style={{ color: 'var(--muted)', flexShrink: 0 }} />
    );
  }
  if (isImagePath(entry.path)) {
    return <ImageIcon size={13} style={{ color: 'var(--dim)', flexShrink: 0 }} />;
  }
  if (isMarkdownFile(entry.path)) {
    return <FileText size={13} style={{ color: 'var(--dim)', flexShrink: 0 }} />;
  }
  if (isCodeFile(entry.path)) {
    return <FileCode2 size={13} style={{ color: 'var(--dim)', flexShrink: 0 }} />;
  }
  return <FileIcon size={13} style={{ color: 'var(--dim)', flexShrink: 0 }} />;
}

export function FilesTabView({ tab, panelWidth = 600 }: FilesTabViewProps) {
  const {
    activePm,
    activeWorkbenchScope,
    bootstrap,
    lang,
    dispatchSidePanel,
    openLocalFileInPanel,
    setLightboxImage,
  } = useApp();
  const zh = lang === 'zh';

  const isQuickScope = activeWorkbenchScope?.kind === 'quick';
  const effectivePm =
    activeWorkbenchScope?.kind === 'quick' ? activeWorkbenchScope.linkedPm : activePm;

  const folders = useMemo(() => {
    if (activeWorkbenchScope?.kind === 'quick') {
      const list: Array<{ alias: string; path: string }> = [];
      const cwd = String(activeWorkbenchScope.session.cwd || '').trim();
      if (cwd) {
        list.push({ alias: zh ? '沙箱' : 'sandbox', path: cwd });
      }
      if (activeWorkbenchScope.linkedPm) {
        for (const f of projectFolders(activeWorkbenchScope.linkedPm)) {
          if (!list.some((x) => x.path === f.path)) {
            list.push(f);
          }
        }
      }
      return list;
    }
    return projectFolders(activePm);
  }, [activeWorkbenchScope, activePm, zh]);
  const machine =
    activeWorkbenchScope?.kind === 'quick'
      ? activeWorkbenchScope.session.machine || null
      : activePm?.machine || null;

  const initialFolderPath =
    typeof tab.payload?.folderPath === 'string' &&
    folders.some((f) => f.path === tab.payload?.folderPath)
      ? tab.payload.folderPath
      : folders[0]?.path ?? '';

  const [activeFolderPath, setActiveFolderPath] = useState<string>(initialFolderPath);
  const [resolvedRootPath, setResolvedRootPath] = useState<string>(initialFolderPath);

  useEffect(() => {
    if (!folders.length) {
      setActiveFolderPath('');
      setResolvedRootPath('');
      return;
    }
    if (!folders.some((f) => f.path === activeFolderPath)) {
      setActiveFolderPath(folders[0].path);
      setResolvedRootPath(folders[0].path);
    }
  }, [folders, activeFolderPath]);

  const candidateRoots = useMemo(
    () => [resolvedRootPath, activeFolderPath].filter(Boolean),
    [resolvedRootPath, activeFolderPath],
  );
  const effectiveJoinRoot = resolvedRootPath || activeFolderPath;

  const [entriesByDir, setEntriesByDir] = useState<Record<string, DirEntryItem[]>>({});
  const [truncatedDirs, setTruncatedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [treeError, setTreeError] = useState<string>('');
  const [legacyFallbackNotice, setLegacyFallbackNotice] = useState<boolean>(false);
  const [legacyFallbackFiles, setLegacyFallbackFiles] = useState<string[] | null>(null);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [indexedFiles, setIndexedFiles] = useState<string[] | null>(null);
  const [indexingSearch, setIndexingSearch] = useState<boolean>(false);
  const [indexRefreshTick, setIndexRefreshTick] = useState<number>(0);

  const [selectedPath, setSelectedPath] = useState<string>(
    typeof tab.payload?.selectedPath === 'string' ? tab.payload.selectedPath : '',
  );
  const [preview, setPreview] = useState<PreviewState>({
    path: '',
    relPath: '',
    size: 0,
    status: 'idle',
  });
  const [mdMode, setMdMode] = useState<'preview' | 'source'>('preview');
  const [wrapLines, setWrapLines] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [narrowPane, setNarrowPane] = useState<'tree' | 'preview'>('tree');

  const dirReqSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const indexFetchSeqRef = useRef(0);
  const indexStartedKeyRef = useRef<string>('');

  const isNarrow = panelWidth < 520;
  const folderScopeKey = `${machine ?? ''}\0${activeFolderPath}`;

  const loadDirectory = useCallback(
    async (dirPath: string) => {
      if (!dirPath) return;
      const reqSeq = dirReqSeqRef.current;
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
      if (dirPath === activeFolderPath) {
        setTreeError('');
        setLegacyFallbackNotice(false);
        setLegacyFallbackFiles(null);
      }
      try {
        const res = await tauriBridge.listDirEntries(dirPath, machine);
        if (reqSeq !== dirReqSeqRef.current) return;
        const resolved = res.current || dirPath;
        if (dirPath === activeFolderPath && res.current) {
          setResolvedRootPath(res.current);
        }
        setEntriesByDir((prev) => ({
          ...prev,
          [dirPath]: res.entries,
          ...(resolved !== dirPath ? { [resolved]: res.entries } : {}),
        }));
        setTruncatedDirs((prev) => ({
          ...prev,
          [dirPath]: Boolean(res.truncated),
          ...(resolved !== dirPath ? { [resolved]: Boolean(res.truncated) } : {}),
        }));
      } catch (err) {
        if (reqSeq !== dirReqSeqRef.current) return;
        if (dirPath === activeFolderPath && isMissingEntriesRouteError(err)) {
          // Graceful fallback for older host gateways that do not expose `/api/v1/fs/entries` yet
          try {
            const fallbackList = await tauriBridge.repoFiles(activeFolderPath, machine, 5000);
            if (reqSeq !== dirReqSeqRef.current) return;
            const list = Array.isArray(fallbackList) ? fallbackList : [];
            setLegacyFallbackNotice(true);
            setLegacyFallbackFiles(list);
            setIndexedFiles(list);
            indexStartedKeyRef.current = folderScopeKey;
            return;
          } catch {
            /* fall through to friendly upgrade error */
          }
          setTreeError(
            zh
              ? '当前网关版本暂不支持目录树接口（/api/v1/fs/entries），请升级主机端 dudu 服务。'
              : 'This gateway version does not support directory listing (/api/v1/fs/entries). Upgrade the host service to browse folders.',
          );
          return;
        }
        if (dirPath === activeFolderPath) {
          setTreeError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqSeq === dirReqSeqRef.current) {
          setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }));
        }
      }
    },
    [machine, activeFolderPath, folderScopeKey, zh],
  );

  // Reset and load root directory when project / folder changes
  useEffect(() => {
    dirReqSeqRef.current += 1;
    indexFetchSeqRef.current += 1;
    indexStartedKeyRef.current = '';
    setResolvedRootPath(activeFolderPath);
    setEntriesByDir({});
    setTruncatedDirs({});
    setExpandedDirs(new Set());
    setIndexedFiles(null);
    setIndexingSearch(false);
    setTreeError('');
    setLegacyFallbackNotice(false);
    setLegacyFallbackFiles(null);
    if (activeFolderPath) {
      void loadDirectory(activeFolderPath);
    }
  }, [activeFolderPath, machine, loadDirectory]);

  // Cancel any in-flight index request only on unmount
  useEffect(
    () => () => {
      indexFetchSeqRef.current += 1;
    },
    [],
  );

  // Lazily fetch flat repo index once per folder scope (and rebuild when refreshed) when user enters a filename search query.
  // Never depends on `indexingSearch` state so typing or toggling loading never cancels itself.
  useEffect(() => {
    const q = searchQuery.trim();
    if (!q || !activeFolderPath) return;
    if (indexStartedKeyRef.current === folderScopeKey) return;

    indexStartedKeyRef.current = folderScopeKey;
    const seq = ++indexFetchSeqRef.current;
    setIndexingSearch(true);
    void tauriBridge
      .repoFiles(activeFolderPath, machine, 5000)
      .then((list) => {
        if (seq !== indexFetchSeqRef.current) return;
        setIndexedFiles(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (seq !== indexFetchSeqRef.current) return;
        setIndexedFiles([]);
      })
      .finally(() => {
        if (seq === indexFetchSeqRef.current) {
          setIndexingSearch(false);
        }
      });
  }, [searchQuery, activeFolderPath, machine, folderScopeKey, indexRefreshTick]);

  const loadFilePreview = useCallback(
    async (fullPath: string, knownSize: number = 0, forceLarge: boolean = false) => {
      const seq = ++previewSeqRef.current;
      const relPath = relativeToRoots(candidateRoots, fullPath);
      setSelectedPath(fullPath);
      setCopied(false);
      if (isNarrow) setNarrowPane('preview');

      dispatchSidePanel((prev) =>
        updateSideTab(prev, tab.key, {
          payload: {
            ...(tab.payload || {}),
            folderPath: activeFolderPath,
            selectedPath: fullPath,
          },
        }),
      );

      if (isKnownBinaryFile(fullPath)) {
        setPreview({
          path: fullPath,
          relPath,
          size: knownSize,
          status: 'binary',
        });
        return;
      }

      if (!forceLarge && !isImagePath(fullPath) && knownSize > FILES_PREVIEW_MAX_BYTES) {
        setPreview({
          path: fullPath,
          relPath,
          size: knownSize,
          status: 'too-large',
        });
        return;
      }

      setPreview({
        path: fullPath,
        relPath,
        size: knownSize,
        status: 'loading',
      });

      try {
        const limit = isImagePath(fullPath)
          ? 10 * 1024 * 1024
          : forceLarge
            ? FILES_FORCE_MAX_BYTES
            : FILES_PREVIEW_MAX_BYTES;
        const res = await tauriBridge.readLocalFileBase64(fullPath, machine, limit);
        if (seq !== previewSeqRef.current) return;

        if (isImagePath(fullPath)) {
          if (res.dataBase64) {
            setPreview({
              path: fullPath,
              relPath,
              size: res.bytes || knownSize,
              status: 'image',
              imageUrl: `data:${res.mime || 'image/png'};base64,${res.dataBase64}`,
            });
          } else {
            setPreview({
              path: fullPath,
              relPath,
              size: res.bytes || knownSize,
              status: 'error',
              error: zh ? '无法读取图片内容' : 'Could not load image.',
            });
          }
          return;
        }

        const decoded = decodeBase64Text(res.dataBase64);
        if (!decoded.ok) {
          setPreview({
            path: fullPath,
            relPath,
            size: res.bytes || knownSize,
            status: 'binary',
          });
          return;
        }

        setPreview({
          path: fullPath,
          relPath,
          size: res.bytes || decoded.text.length,
          status: 'text',
          text: decoded.text,
        });
      } catch (err) {
        if (seq !== previewSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (/exceeds.*(?:max size|limit)/i.test(msg)) {
          setPreview({
            path: fullPath,
            relPath,
            size: knownSize,
            status: 'too-large',
          });
          return;
        }
        setPreview({
          path: fullPath,
          relPath,
          size: knownSize,
          status: 'error',
          error: msg,
        });
      }
    },
    [candidateRoots, activeFolderPath, machine, isNarrow, dispatchSidePanel, tab.key, tab.payload, zh],
  );

  // Restore previously selected file if present
  const restoredOnceRef = useRef(false);
  useEffect(() => {
    if (restoredOnceRef.current) return;
    if (selectedPath && activeFolderPath) {
      restoredOnceRef.current = true;
      void loadFilePreview(selectedPath);
    }
  }, [selectedPath, activeFolderPath, loadFilePreview]);

  const toggleDir = useCallback(
    (entry: DirEntryItem) => {
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        if (next.has(entry.path)) {
          next.delete(entry.path);
        } else {
          next.add(entry.path);
          if (!entriesByDir[entry.path]) {
            void loadDirectory(entry.path);
          }
        }
        return next;
      });
    },
    [entriesByDir, loadDirectory],
  );

  const handleRefresh = useCallback(() => {
    dirReqSeqRef.current += 1;
    indexFetchSeqRef.current += 1;
    indexStartedKeyRef.current = '';
    setEntriesByDir({});
    setTruncatedDirs({});
    if (!searchQuery.trim()) {
      setIndexedFiles(null);
      setIndexingSearch(false);
    } else {
      // Keep active query and immediately rebuild the search index
      setIndexRefreshTick((n) => n + 1);
    }
    if (activeFolderPath) {
      void loadDirectory(activeFolderPath);
      for (const dir of expandedDirs) {
        void loadDirectory(dir);
      }
    }
    if (selectedPath) {
      void loadFilePreview(selectedPath, preview.size);
    }
  }, [
    searchQuery,
    activeFolderPath,
    expandedDirs,
    loadDirectory,
    selectedPath,
    loadFilePreview,
    preview.size,
  ]);

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !activeFolderPath) return [];
    const tokens = q.split(/\s+/).filter(Boolean);

    const byRel = new Map<string, string>();
    if (indexedFiles) {
      for (const rel of indexedFiles) {
        const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '');
        if (cleanRel) byRel.set(cleanRel, joinRootPath(effectiveJoinRoot, cleanRel));
      }
    }
    for (const entries of Object.values(entriesByDir)) {
      for (const item of entries) {
        if (!item.isDir) {
          const rel = relativeToRoots(candidateRoots, item.path);
          if (!byRel.has(rel)) {
            byRel.set(rel, item.path);
          }
        }
      }
    }

    const out: Array<{ rel: string; full: string }> = [];
    for (const [rel, full] of byRel.entries()) {
      const low = rel.toLowerCase();
      if (tokens.every((tok) => low.includes(tok))) {
        out.push({ rel, full });
        if (out.length >= 200) break;
      }
    }
    out.sort((a, b) => a.rel.localeCompare(b.rel));
    return out;
  }, [searchQuery, activeFolderPath, effectiveJoinRoot, candidateRoots, indexedFiles, entriesByDir]);

  const handleCopyContent = useCallback(async () => {
    if (!preview.text) return;
    try {
      await navigator.clipboard?.writeText(preview.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore clipboard block */
    }
  }, [preview.text]);

  const renderTreeNodes = (dirPath: string, depth: number): React.ReactNode => {
    const entries = entriesByDir[dirPath] ?? [];
    const isTruncated = Boolean(truncatedDirs[dirPath]);
    return (
      <>
        {entries.map((entry) => {
          const expanded = entry.isDir && expandedDirs.has(entry.path);
          const selected = !entry.isDir && selectedPath === entry.path;
          const loading = entry.isDir && Boolean(loadingDirs[entry.path]);
          return (
            <React.Fragment key={entry.path}>
              <button
                type="button"
                data-testid={`files-tree-row-${entry.name}`}
                onClick={() => {
                  if (entry.isDir) {
                    toggleDir(entry);
                  } else {
                    void loadFilePreview(entry.path, entry.size);
                  }
                }}
                title={entry.path}
                className="transition-craft"
                style={{
                  width: '100%',
                  height: 27,
                  paddingLeft: 8 + depth * 14,
                  paddingRight: 8,
                  borderRadius: 'var(--radius-sm)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 12.5,
                  backgroundColor: selected ? 'var(--selected)' : 'transparent',
                  color: selected ? 'var(--foreground)' : entry.isDir ? 'var(--foreground)' : 'var(--muted)',
                  fontWeight: selected ? 500 : 400,
                  textAlign: 'left',
                }}
                onMouseEnter={(e) => {
                  if (!selected) e.currentTarget.style.backgroundColor = 'var(--hover)';
                }}
                onMouseLeave={(e) => {
                  if (!selected) e.currentTarget.style.backgroundColor = 'transparent';
                }}
              >
                {entry.isDir ? (
                  <span
                    style={{
                      width: 12,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--dim)',
                      flexShrink: 0,
                    }}
                  >
                    {loading ? (
                      <Loader2 size={11} className="spinner" />
                    ) : expanded ? (
                      <ChevronDown size={12} />
                    ) : (
                      <ChevronRight size={12} />
                    )}
                  </span>
                ) : (
                  <span style={{ width: 12, flexShrink: 0 }} />
                )}
                {renderEntryIcon(entry, expanded)}
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {entry.name}
                </span>
              </button>
              {expanded && renderTreeNodes(entry.path, depth + 1)}
            </React.Fragment>
          );
        })}
        {isTruncated && (
          <div
            data-testid="files-truncated-notice"
            style={{
              paddingLeft: 12 + depth * 14,
              paddingRight: 8,
              paddingTop: 5,
              paddingBottom: 5,
              fontSize: 11,
              color: 'var(--blocked)',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <Info size={11.5} style={{ flexShrink: 0 }} />
            <span>
              {zh
                ? '仅显示前 2000 项，请用上方搜索定位更多文件'
                : 'Showing first 2,000 entries — use search above for more'}
            </span>
          </div>
        )}
      </>
    );
  };

  if (!folders.length) {
    return (
      <div
        data-testid="files-tab-empty"
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          padding: 24,
          color: 'var(--muted)',
          fontSize: 12.5,
        }}
      >
        <Folder size={22} style={{ color: 'var(--dim)' }} />
        <span>{t(lang, 'workbenchFilesNoFolder')}</span>
      </div>
    );
  }

  const showTreePane = !isNarrow || narrowPane === 'tree';
  const showPreviewPane = !isNarrow || narrowPane === 'preview';
  const rootEntries = entriesByDir[activeFolderPath] ?? [];
  const rootLoading = Boolean(loadingDirs[activeFolderPath]) && rootEntries.length === 0;
  const codeLines = preview.status === 'text' && preview.text !== undefined ? preview.text.split('\n') : [];

  return (
    <div
      data-testid="files-tab-view"
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--background)',
      }}
    >
      {/* Top Folder & Search Bar */}
      <div
        style={{
          padding: '7px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexShrink: 0,
        }}
      >
        {folders.length > 1 ? (
          <select
            data-testid="files-folder-select"
            value={activeFolderPath}
            onChange={(e) => setActiveFolderPath(e.target.value)}
            style={{
              height: 28,
              maxWidth: 160,
              padding: '0 8px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              fontSize: 12,
              color: 'var(--foreground)',
              outline: 'none',
            }}
          >
            {folders.map((f) => (
              <option key={f.path} value={f.path}>
                {f.alias}
              </option>
            ))}
          </select>
        ) : (
          <span
            className="font-mono"
            title={activeFolderPath}
            style={{
              fontSize: 11.5,
              color: 'var(--muted)',
              maxWidth: 140,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            {machine ? `${machine}:` : ''}
            {shortPath(activeFolderPath, bootstrap?.homeDir)}
          </span>
        )}

        <div
          style={{
            flex: 1,
            minWidth: 0,
            height: 28,
            padding: '0 8px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Search size={12.5} style={{ color: 'var(--dim)', flexShrink: 0 }} />
          <input
            type="text"
            data-testid="files-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t(lang, 'workbenchFilesSearchPlaceholder')}
            style={{
              flex: 1,
              minWidth: 0,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              fontSize: 12,
              color: 'var(--foreground)',
            }}
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label={zh ? '清空搜索' : 'Clear search'}
              style={{ color: 'var(--dim)', display: 'inline-flex' }}
            >
              <X size={12} />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          title={zh ? '刷新目录' : 'Refresh'}
          aria-label={zh ? '刷新目录' : 'Refresh'}
          className="transition-craft"
          style={{
            width: 28,
            height: 28,
            borderRadius: 'var(--radius-md)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--muted)',
            flexShrink: 0,
          }}
        >
          <RefreshCw size={13} />
        </button>
      </div>

      {/* Main Split: File Tree + Read-Only Preview */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
        {showTreePane && (
          <div
            data-testid="files-tree-pane"
            style={{
              width: isNarrow ? '100%' : Math.min(240, Math.max(180, Math.round(panelWidth * 0.34))),
              flexShrink: 0,
              borderRight: isNarrow ? 'none' : '1px solid var(--border-subtle)',
              overflowY: 'auto',
              padding: '6px 6px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 1,
            }}
          >
            {legacyFallbackNotice && (
              <div
                data-testid="files-legacy-gateway-notice"
                style={{
                  margin: '2px 2px 6px',
                  padding: '6px 8px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border-subtle)',
                  fontSize: 11,
                  color: 'var(--muted)',
                  lineHeight: 1.4,
                }}
              >
                {zh
                  ? '旧版网关不支持目录展开，已回退为仓库文件索引视图。'
                  : 'Legacy gateway lacks folder browsing; showing repo file index fallback.'}
              </div>
            )}

            {treeError ? (
              <div
                data-testid="files-tree-error"
                style={{
                  padding: '10px 8px',
                  fontSize: 12,
                  color: 'var(--ansi1)',
                  lineHeight: 1.45,
                }}
              >
                {treeError}
              </div>
            ) : searchQuery.trim() ? (
              indexingSearch && searchMatches.length === 0 ? (
                <div
                  style={{
                    padding: '16px 8px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                    color: 'var(--muted)',
                  }}
                >
                  <Loader2 size={13} className="spinner" />
                  <span>{zh ? '正在检索项目文件…' : 'Searching project files…'}</span>
                </div>
              ) : searchMatches.length === 0 ? (
                <div style={{ padding: '16px 8px', fontSize: 12, color: 'var(--dim)' }}>
                  {zh ? '没有匹配的文件' : 'No matching files'}
                </div>
              ) : (
                searchMatches.map(({ rel, full }) => {
                  const selected = selectedPath === full;
                  const base = rel.split('/').pop() || rel;
                  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
                  return (
                    <button
                      key={rel}
                      type="button"
                      data-testid={`files-search-row-${base}`}
                      onClick={() => void loadFilePreview(full)}
                      title={rel}
                      className="transition-craft"
                      style={{
                        width: '100%',
                        padding: '5px 8px',
                        borderRadius: 'var(--radius-sm)',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: 1,
                        backgroundColor: selected ? 'var(--selected)' : 'transparent',
                        color: selected ? 'var(--foreground)' : 'var(--muted)',
                        textAlign: 'left',
                      }}
                    >
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: selected ? 500 : 400,
                          color: 'var(--foreground)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: '100%',
                        }}
                      >
                        {base}
                      </span>
                      {dir && (
                        <span
                          className="font-mono"
                          style={{
                            fontSize: 10.5,
                            color: 'var(--dim)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            maxWidth: '100%',
                          }}
                        >
                          {dir}
                        </span>
                      )}
                    </button>
                  );
                })
              )
            ) : legacyFallbackFiles ? (
              legacyFallbackFiles.length === 0 ? (
                <div style={{ padding: '16px 8px', fontSize: 12, color: 'var(--dim)' }}>
                  {zh ? '仓库暂无可列出文件' : 'No files indexed in repository'}
                </div>
              ) : (
                legacyFallbackFiles.slice(0, 500).map((rel) => {
                  const full = joinRootPath(effectiveJoinRoot, rel);
                  const selected = selectedPath === full;
                  const base = rel.split('/').pop() || rel;
                  return (
                    <button
                      key={rel}
                      type="button"
                      data-testid={`files-fallback-row-${base}`}
                      onClick={() => void loadFilePreview(full)}
                      title={rel}
                      style={{
                        width: '100%',
                        padding: '5px 8px',
                        borderRadius: 'var(--radius-sm)',
                        fontSize: 12,
                        color: selected ? 'var(--foreground)' : 'var(--muted)',
                        backgroundColor: selected ? 'var(--selected)' : 'transparent',
                        textAlign: 'left',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {rel}
                    </button>
                  );
                })
              )
            ) : rootLoading ? (
              <div
                style={{
                  padding: '18px 8px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                  color: 'var(--muted)',
                }}
              >
                <Loader2 size={13} className="spinner" />
                <span>{zh ? '正在加载目录…' : 'Loading directory…'}</span>
              </div>
            ) : rootEntries.length === 0 ? (
              <div style={{ padding: '16px 8px', fontSize: 12, color: 'var(--dim)' }}>
                {zh ? '目录为空' : 'Directory is empty'}
              </div>
            ) : (
              renderTreeNodes(activeFolderPath, 0)
            )}
          </div>
        )}

        {showPreviewPane && (
          <div
            data-testid="files-preview-pane"
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {preview.status === 'idle' ? (
              <div
                style={{
                  flex: 1,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  padding: 24,
                  color: 'var(--dim)',
                  fontSize: 12.5,
                  textAlign: 'center',
                }}
              >
                <FileCode2 size={20} style={{ opacity: 0.7 }} />
                <span>{t(lang, 'workbenchFilesSelectHint')}</span>
              </div>
            ) : (
              <>
                {/* Preview Sub-Header */}
                <div
                  style={{
                    minHeight: 34,
                    padding: '4px 10px',
                    borderBottom: '1px solid var(--border-subtle)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexShrink: 0,
                    backgroundColor: 'var(--background)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                    {isNarrow && (
                      <button
                        type="button"
                        onClick={() => setNarrowPane('tree')}
                        aria-label={zh ? '返回文件树' : 'Back to tree'}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 'var(--radius-sm)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--muted)',
                          flexShrink: 0,
                        }}
                      >
                        <ArrowLeft size={13} />
                      </button>
                    )}
                    <span
                      className="font-mono selectable-text"
                      title={preview.path}
                      style={{
                        fontSize: 11.5,
                        color: 'var(--foreground)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {preview.relPath}
                    </span>
                    {preview.size > 0 && (
                      <span
                        className="tabular-nums"
                        style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}
                      >
                        {formatBytes(preview.size)}
                      </span>
                    )}
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    {preview.status === 'text' && isMarkdownFile(preview.path) && (
                      <div
                        style={{
                          display: 'inline-flex',
                          padding: 2,
                          gap: 2,
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--surface)',
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => setMdMode('preview')}
                          style={{
                            height: 22,
                            padding: '0 7px',
                            borderRadius: 'var(--radius-xs)',
                            fontSize: 11,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            color: mdMode === 'preview' ? 'var(--foreground)' : 'var(--muted)',
                            backgroundColor: mdMode === 'preview' ? 'var(--raised)' : 'transparent',
                          }}
                        >
                          <Eye size={11} />
                          <span>{zh ? '预览' : 'Preview'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setMdMode('source')}
                          style={{
                            height: 22,
                            padding: '0 7px',
                            borderRadius: 'var(--radius-xs)',
                            fontSize: 11,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            color: mdMode === 'source' ? 'var(--foreground)' : 'var(--muted)',
                            backgroundColor: mdMode === 'source' ? 'var(--raised)' : 'transparent',
                          }}
                        >
                          <Code2 size={11} />
                          <span>{zh ? '源码' : 'Source'}</span>
                        </button>
                      </div>
                    )}

                    {preview.status === 'text' && !(isMarkdownFile(preview.path) && mdMode === 'preview') && (
                      <button
                        type="button"
                        onClick={() => setWrapLines((v) => !v)}
                        title={zh ? '自动换行' : 'Toggle word wrap'}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 'var(--radius-sm)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: wrapLines ? 'var(--accent)' : 'var(--muted)',
                        }}
                      >
                        <WrapText size={12.5} />
                      </button>
                    )}

                    {preview.status === 'text' && (
                      <button
                        type="button"
                        onClick={() => void handleCopyContent()}
                        title={zh ? '复制内容' : 'Copy content'}
                        style={{
                          width: 24,
                          height: 24,
                          borderRadius: 'var(--radius-sm)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: copied ? 'var(--working)' : 'var(--muted)',
                        }}
                      >
                        {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
                      </button>
                    )}
                  </div>
                </div>

                {/* Preview Body */}
                <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
                  {preview.status === 'loading' ? (
                    <div
                      style={{
                        padding: 24,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        color: 'var(--muted)',
                        fontSize: 12.5,
                      }}
                    >
                      <Loader2 size={14} className="spinner" />
                      <span>{zh ? '正在读取文件…' : 'Reading file…'}</span>
                    </div>
                  ) : preview.status === 'binary' ? (
                    <div
                      data-testid="files-binary-notice"
                      style={{
                        padding: 28,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 8,
                        textAlign: 'center',
                        color: 'var(--muted)',
                        fontSize: 12.5,
                      }}
                    >
                      <AlertTriangle size={20} style={{ color: 'var(--dim)' }} />
                      <div>{t(lang, 'workbenchFilesBinaryNotice')}</div>
                      {preview.size > 0 && (
                        <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                          {formatBytes(preview.size)}
                        </div>
                      )}
                    </div>
                  ) : preview.status === 'too-large' ? (
                    <div
                      data-testid="files-large-notice"
                      style={{
                        padding: 28,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 10,
                        textAlign: 'center',
                        color: 'var(--muted)',
                        fontSize: 12.5,
                      }}
                    >
                      <AlertTriangle size={20} style={{ color: 'var(--blocked)' }} />
                      <div>
                        {t(
                          lang,
                          'workbenchFilesLargeNotice',
                          preview.size > 0 ? formatBytes(preview.size) : '> 512 KB',
                        )}
                      </div>
                      {preview.size <= FILES_FORCE_MAX_BYTES && (
                        <button
                          type="button"
                          data-testid="files-load-anyway-btn"
                          onClick={() => void loadFilePreview(preview.path, preview.size, true)}
                          style={{
                            height: 28,
                            padding: '0 12px',
                            borderRadius: 'var(--radius-md)',
                            backgroundColor: 'var(--surface)',
                            border: '1px solid var(--border)',
                            color: 'var(--foreground)',
                            fontSize: 12,
                            fontWeight: 500,
                          }}
                        >
                          {t(lang, 'workbenchFilesLoadAnyway')}
                        </button>
                      )}
                    </div>
                  ) : preview.status === 'error' ? (
                    <div style={{ padding: 20, fontSize: 12.5, color: 'var(--ansi1)' }}>
                      {preview.error}
                    </div>
                  ) : preview.status === 'image' && preview.imageUrl ? (
                    <div
                      style={{
                        padding: 20,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        minHeight: '100%',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setLightboxImage({
                            src: preview.imageUrl!,
                            path: preview.path,
                            machine,
                            alt: preview.relPath,
                          })
                        }
                        style={{
                          cursor: 'zoom-in',
                          borderRadius: 'var(--radius-lg)',
                          overflow: 'hidden',
                          border: '1px solid var(--border-subtle)',
                          backgroundColor: 'var(--surface)',
                        }}
                      >
                        <img
                          src={preview.imageUrl}
                          alt={preview.relPath}
                          style={{ maxWidth: '100%', maxHeight: 480, display: 'block' }}
                        />
                      </button>
                    </div>
                  ) : preview.status === 'text' && isMarkdownFile(preview.path) && mdMode === 'preview' ? (
                    <div
                      data-testid="files-markdown-preview"
                      className="selectable-text"
                      style={{ padding: '16px 18px' }}
                    >
                      <MarkdownContent
                        markdown={preview.text || ''}
                        pm={effectivePm}
                        baseRoot={isQuickScope ? 'local' : 'repo'}
                        baseDir={isQuickScope ? effectiveJoinRoot : undefined}
                        machine={machine}
                        onOpenLocalFile={openLocalFileInPanel}
                      />
                    </div>
                  ) : (
                    <div
                      data-testid="files-code-preview"
                      className="selectable-text font-mono"
                      style={{
                        padding: '10px 0',
                        fontSize: 12,
                        lineHeight: 1.58,
                        color: 'var(--foreground)',
                      }}
                    >
                      {codeLines.map((line, idx) => (
                        <div
                          key={idx}
                          style={{
                            display: 'flex',
                            paddingRight: 14,
                            minHeight: 19,
                          }}
                        >
                          <span
                            className="tabular-nums"
                            style={{
                              width: 44,
                              paddingRight: 12,
                              textAlign: 'right',
                              color: 'var(--dim)',
                              userSelect: 'none',
                              flexShrink: 0,
                              fontSize: 11,
                            }}
                          >
                            {idx + 1}
                          </span>
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
                              wordBreak: wrapLines ? 'break-word' : 'normal',
                            }}
                          >
                            {line || ' '}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default FilesTabView;
