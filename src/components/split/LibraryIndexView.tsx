import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { MAX_ATTACHMENT_UPLOAD_BYTES } from '../../bridge/remote';
import tauriBridge from '../../bridge/tauri';
import {
  groupLibraryDocs,
  isImagePath,
  type LibraryDocRow,
  makeSideTabKey,
  normalizeDocRoot,
  t,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { MobileAttachButton } from '../mobile/MobileAttachButton';
import { useDocContextMenu, type DocumentIndexProps } from './useDocContextMenu';
import { resolvePmSlug } from './splitUtils';

export function LibraryIndexView({ onRequestDelete }: DocumentIndexProps = {}) {
  const docMenu = useDocContextMenu();
  const {
    activePm,
    adaptiveLayout,
    lang,
    ledgerTick,
    remoteTick,
    sidePanel,
    openDocInPanel,
    refreshAll,
  } = useApp();
  const useBrowserFilePicker =
    adaptiveLayout.isTouchAdaptive ||
    tauriBridge.isIosOrMobilePlatform() ||
    tauriBridge.isRemoteModeActive();

  const activePmKey = activePm?.name ?? '';
  const activePmKeyRef = useRef(activePmKey);
  activePmKeyRef.current = activePmKey;
  const fetchSeqRef = useRef(0);

  const [libraryState, setLibraryState] = useState<{ projectKey: string; data: unknown }>({
    projectKey: activePmKey,
    data: null,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [query, setQuery] = useState('');
  const [closedFolders, setClosedFolders] = useState<Set<string>>(() => new Set());
  const [uploading, setUploading] = useState(false);

  const rawLibrary = libraryState.projectKey === activePmKey ? libraryState.data : null;

  const slug = useMemo(() => resolvePmSlug(activePm), [activePm]);
  const hasActivePm = Boolean(activePm);
  const activePmMachine = activePm?.machine ?? null;
  const currentYear = useMemo(() => String(new Date().getFullYear()), []);

  useEffect(() => {
    fetchSeqRef.current += 1;
    setLibraryState({ projectKey: activePmKey, data: null });
    setError('');
    setUploadError('');
  }, [activePmKey]);

  const fetchLibrary = useCallback(async () => {
    if (!hasActivePm || !slug) return;
    const targetPmKey = activePmKey;
    const reqSeq = ++fetchSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const data = await tauriBridge.pmProjectQuery('library', [slug], activePmMachine);
      if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
      setLibraryState({ projectKey: targetPmKey, data });
    } catch (err) {
      if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqSeq === fetchSeqRef.current && activePmKeyRef.current === targetPmKey) {
        setLoading(false);
      }
    }
  }, [hasActivePm, activePmKey, activePmMachine, slug]);

  const activeRemoteTick = activePmMachine ? remoteTick : 0;

  useEffect(() => {
    void fetchLibrary();
  }, [fetchLibrary, ledgerTick, activeRemoteTick]);

  const sections = useMemo(
    () =>
      groupLibraryDocs(rawLibrary, {
        closedFolders,
        lang,
        currentYear,
      }),
    [rawLibrary, closedFolders, lang, currentYear],
  );

  const qLow = query.trim().toLowerCase();

  const filteredSections = useMemo(() => {
    if (!qLow) return sections;
    return sections
      .map((sec) => {
        const rows = sec.rows.filter((row) => {
          if (row.folder) return false;
          const hay = `${row.title} ${row.path} ${row.desc} ${row.kindLabel}`.toLowerCase();
          return qLow.split(/\s+/).every((tok) => hay.includes(tok));
        });
        return { ...sec, rows, count: rows.length };
      })
      .filter((sec) => sec.rows.length > 0);
  }, [sections, qLow]);

  const openTabKeys = useMemo(
    () => new Set(sidePanel.tabs.map((tb) => tb.key)),
    [sidePanel.tabs],
  );

  const toggleFolder = useCallback((folderKey: string) => {
    setClosedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderKey)) next.delete(folderKey);
      else next.add(folderKey);
      return next;
    });
  }, []);

  const handleNewDoc = useCallback(() => {
    const stamp = new Date().toISOString().slice(5, 10);
    const defaultPath = `notes-${stamp}.md`;
    openDocInPanel({
      kind: 'doc',
      id: `docs/${defaultPath}`,
      title: defaultPath,
      pinned: true,
      payload: {
        root: 'docs',
        path: defaultPath,
        writable: true,
        isNew: true,
        mode: 'edit',
      },
    });
  }, [openDocInPanel]);

  const handleUploadDoc = useCallback(async () => {
    if (!activePm || !slug || uploading) return;
    setUploading(true);
    setUploadError('');
    try {
      const files = await tauriBridge.pickFiles({ multiple: true });
      for (const filePath of files) {
        const res = await tauriBridge.pmExec(
          ['project', 'add', '--', slug, filePath],
          activePm.machine,
          activePm.repo,
        );
        if (res && typeof res.code === 'number' && res.code !== 0) {
          throw new Error(
            res.stderr?.trim() ||
              res.stdout?.trim() ||
              (lang === 'zh' ? '导入文档失败' : 'Failed to import document'),
          );
        }
      }
      if (files.length > 0) {
        await fetchLibrary();
        await refreshAll();
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }, [activePm, slug, uploading, lang, fetchLibrary, refreshAll]);

  const handleUploadBrowserDocs = useCallback(
    async (files: File[]) => {
      if (!activePm || !slug || uploading || !files.length) return;
      const targetPmKey = activePmKey;
      setUploading(true);
      setUploadError('');
      let addedCount = 0;
      let firstError = '';
      try {
        for (const file of files) {
          if (activePmKeyRef.current !== targetPmKey) return;
          const displayName = file.name || 'document';
          const isImg = /^image\//i.test(file.type || '') || isImagePath(displayName);
          if (!isImg && Number(file.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
            if (!firstError) {
              const maxMb = Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024));
              firstError =
                lang === 'zh'
                  ? `文件「${displayName}」超过 ${maxMb} MiB 限制`
                  : `File "${displayName}" exceeds the ${maxMb} MiB limit`;
            }
            continue;
          }
          try {
            const staged = await tauriBridge.uploadBrowserFile(file, {
              projectSlug: slug,
              machine: activePm.machine || null,
            });
            if (activePmKeyRef.current !== targetPmKey) return;
            if (staged?.bytes && Number(staged.bytes) > MAX_ATTACHMENT_UPLOAD_BYTES) {
              if (!firstError) {
                const maxMb = Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024));
                firstError =
                  lang === 'zh'
                    ? `文件「${staged.name || displayName}」超过 ${maxMb} MiB 限制`
                    : `File "${staged.name || displayName}" exceeds the ${maxMb} MiB limit`;
              }
              continue;
            }
            if (!staged?.path) continue;
            const res = await tauriBridge.pmExec(
              ['project', 'add', '--', slug, staged.path],
              activePm.machine,
              activePm.repo,
            );
            if (activePmKeyRef.current !== targetPmKey) return;
            if (res && typeof res.code === 'number' && res.code !== 0) {
              throw new Error(
                res.stderr?.trim() ||
                  res.stdout?.trim() ||
                  (lang === 'zh' ? '导入文档失败' : 'Failed to import document'),
              );
            }
            addedCount += 1;
          } catch (err) {
            if (!firstError) {
              firstError = err instanceof Error ? err.message : String(err);
            }
          }
        }
        if (activePmKeyRef.current !== targetPmKey) return;
        if (addedCount > 0) {
          await fetchLibrary();
          await refreshAll();
        }
        if (firstError) {
          setUploadError(firstError);
        }
      } finally {
        setUploading(false);
      }
    },
    [activePm, activePmKey, slug, uploading, lang, fetchLibrary, refreshAll],
  );

  const handleRowClick = useCallback(
    (row: LibraryDocRow) => {
      if (row.folder) {
        toggleFolder(row.key);
        return;
      }
      const effectiveRoot = normalizeDocRoot(row.root);
      openDocInPanel({
        kind: effectiveRoot === 'repo' ? 'repo-file' : 'doc',
        id: `${effectiveRoot}/${row.path}`,
        title: row.title || row.name,
        pinned: true,
        payload: {
          root: effectiveRoot,
          path: row.path,
          writable: row.writable,
          kindLabel: row.kindLabel,
          source: row.file.source,
          modified: row.modified,
          size: row.size,
        },
      });
    },
    [openDocInPanel, toggleFolder],
  );

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Search + New Doc Toolbar */}
      <div
        style={{
          padding: '8px 10px 6px',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <div
          style={{
            flex: 1,
            minWidth: 0,
            height: 30,
            padding: '0 8px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Search size={13} style={{ color: 'var(--dim)', flexShrink: 0 }} />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={lang === 'zh' ? '搜索项目与仓库文档…' : 'Search Library & repo docs…'}
            style={{
              flex: 1,
              minWidth: 0,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              fontSize: 12.5,
              color: 'var(--foreground)',
            }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              style={{ color: 'var(--dim)', display: 'inline-flex' }}
            >
              <X size={12} />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={handleNewDoc}
          title={lang === 'zh' ? '新建文档' : 'New Document'}
          style={{
            height: 30,
            padding: '0 9px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border)',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            fontSize: 12,
            fontWeight: 500,
            color: 'var(--foreground)',
            flexShrink: 0,
          }}
        >
          <FilePlus2 size={13} style={{ color: 'var(--accent)' }} />
          <span>{lang === 'zh' ? '新建文档' : 'New Doc'}</span>
        </button>

        {useBrowserFilePicker ? (
          <MobileAttachButton
            onSelectFiles={handleUploadBrowserDocs}
            ariaLabel={lang === 'zh' ? '导入文件到项目文档' : 'Import file into project docs'}
            title={lang === 'zh' ? '导入文件到项目文档' : 'Import file into project docs'}
            disabled={!activePm || !slug}
            busy={uploading}
            size={30}
            buttonTestId="library-upload-btn"
            inputTestId="library-upload-file-input"
            className="transition-craft"
            icon={<Upload size={13} />}
            busyIcon={<Loader2 size={13} className="spinner" />}
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--muted)',
            }}
          />
        ) : (
          <button
            type="button"
            data-testid="library-upload-btn"
            disabled={uploading}
            onClick={() => void handleUploadDoc()}
            title={lang === 'zh' ? '导入文件到项目文档' : 'Import file into project docs'}
            style={{
              width: 30,
              height: 30,
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--muted)',
              flexShrink: 0,
            }}
          >
            {uploading ? <Loader2 size={13} className="spinner" /> : <Upload size={13} />}
          </button>
        )}

        <button
          type="button"
          onClick={() => void fetchLibrary()}
          title={lang === 'zh' ? '刷新文档列表' : 'Refresh Library'}
          style={{
            width: 30,
            height: 30,
            borderRadius: 'var(--radius-md)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--muted)',
            flexShrink: 0,
          }}
        >
          <RefreshCw size={13} className={loading ? 'spinner' : ''} />
        </button>
      </div>

      {/* Sections & File Tree */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '4px 8px 18px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        {(uploadError || error) && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'color-mix(in srgb, var(--ansi1) 12%, transparent)',
              color: 'var(--ansi1)',
              fontSize: 12,
            }}
          >
            {uploadError || error}
          </div>
        )}

        {loading && !rawLibrary ? (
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
            <span>{lang === 'zh' ? '正在加载文档目录…' : 'Loading Library…'}</span>
          </div>
        ) : filteredSections.every((s) => s.rows.length === 0) ? (
          <div
            style={{
              padding: '32px 16px',
              textAlign: 'center',
              color: 'var(--dim)',
              fontSize: 12.5,
            }}
          >
            {qLow
              ? t(lang, 'mentionEmpty')
              : lang === 'zh'
                ? '暂无文档，点击「新建文档」开始记录设计或笔记。'
                : 'No documents yet. Click "New Doc" to create one.'}
          </div>
        ) : (
          filteredSections.map((sec) => (
            <section key={sec.id}>
              <div
                style={{
                  padding: '2px 8px 4px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11.5,
                  fontWeight: 500,
                  color: 'var(--dim)',
                }}
              >
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <span>{sec.title}</span>
                  {sec.readOnly && (
                    <Lock size={10.5} style={{ color: 'var(--dim)' }} />
                  )}
                </div>
                <span className="tabular-nums" style={{ fontWeight: 600, color: 'var(--muted)' }}>
                  {sec.count}
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {sec.rows.map((row) => {
                  const root = normalizeDocRoot(row.root);
                  const tabKey = makeSideTabKey(root === 'repo' ? 'repo-file' : 'doc', `${root}/${row.path}`);
                  const isOpen = openTabKeys.has(tabKey);
                  const indent = qLow ? 0 : row.depth * 14;

                  return (
                    <div
                      key={row.key}
                      onContextMenu={row.folder ? undefined : e => docMenu(e, row, () => handleRowClick(row),
                        row.writable && onRequestDelete && !sidePanel.tabs.some(tab => tab.key === tabKey && tab.dirty)
                          ? () => { onRequestDelete(tabKey); handleRowClick(row); } : undefined, row.file.source)}
                      onClick={() => handleRowClick(row)}
                      className="transition-craft"
                      style={{
                        marginLeft: indent,
                        padding: '6px 8px',
                        borderRadius: 'var(--radius-lg)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 7,
                        cursor: 'pointer',
                        backgroundColor: isOpen ? 'var(--selected)' : 'transparent',
                        opacity: row.supersededBy ? 0.6 : 1,
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.backgroundColor = 'var(--hover)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = isOpen
                          ? 'var(--selected)'
                          : 'transparent';
                      }}
                    >
                      {row.folder ? (
                        <>
                          {row.open ? (
                            <ChevronDown size={12} style={{ color: 'var(--dim)', flexShrink: 0 }} />
                          ) : (
                            <ChevronRight size={12} style={{ color: 'var(--dim)', flexShrink: 0 }} />
                          )}
                          {row.open ? (
                            <FolderOpen size={13.5} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          ) : (
                            <Folder size={13.5} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                          )}
                        </>
                      ) : row.archive ? (
                        <Archive size={13.5} style={{ color: 'var(--dim)', flexShrink: 0 }} />
                      ) : isImagePath(row.path) ? (
                        <ImageIcon size={13.5} style={{ color: 'var(--ansi5)', flexShrink: 0 }} />
                      ) : (
                        <FileText size={13.5} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                      )}

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              fontSize: 12.5,
                              fontWeight: row.folder ? 600 : 500,
                              color: 'var(--foreground)',
                            }}
                          >
                            {row.title}
                          </span>
                          {row.modified && (
                            <span
                              className="tabular-nums"
                              style={{ fontSize: 10.5, color: 'var(--dim)', flexShrink: 0 }}
                            >
                              {row.modified}
                            </span>
                          )}
                        </div>
                        {(row.desc || (qLow && row.path !== row.title)) && (
                          <div
                            style={{
                              fontSize: 11,
                              color: 'var(--dim)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {row.desc || row.path}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
