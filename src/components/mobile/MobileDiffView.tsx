import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommit,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { TaskDiffBrowser } from '../shared/TaskDiffBrowser';
import tauriBridge from '../../bridge/tauri';
import {
  appendDiffPage,
  CHANGE_DIFF_LIMIT,
  type ChangedFileItem,
  changeStateMessage,
  type ChangeSummaryPayload,
  type DiffHunk,
  type DiffLine,
  type FileDiffPayload,
  fileName,
  formatCommitDate,
  groupDiffHunks,
  parseChangeOutput,
  t,
  todayDateString,
  toggleDiffHunk,
} from '../../domain';
import { useApp } from '../../state/AppContext';

export interface MobileDiffViewProps {
  backRef?: React.RefObject<(() => boolean) | null>;
  slug: string;
  sourceTaskId: string;
  machine?: string | null;
  branchFallback?: string;
  baseFallback?: string;
}

type RenderableHunkSlice =
  | { kind: 'line'; line: DiffLine; index: number }
  | { kind: 'collapsed-ctx'; id: string; lines: DiffLine[]; startIdx: number };

function buildCompactHunkSlices(
  hunkId: string,
  lines: DiffLine[],
  expandedCtxSlices: Record<string, boolean>,
): RenderableHunkSlice[] {
  const out: RenderableHunkSlice[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'ctx') {
      out.push({ kind: 'line', line: lines[i], index: i });
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j].kind === 'ctx') {
      j++;
    }
    const runLen = j - i;
    const sliceId = `${hunkId}::ctx-${i}`;
    if (runLen > 6 && !expandedCtxSlices[sliceId]) {
      out.push({ kind: 'line', line: lines[i], index: i });
      out.push({ kind: 'line', line: lines[i + 1], index: i + 1 });
      out.push({
        kind: 'collapsed-ctx',
        id: sliceId,
        lines: lines.slice(i + 2, j - 2),
        startIdx: i + 2,
      });
      out.push({ kind: 'line', line: lines[j - 2], index: j - 2 });
      out.push({ kind: 'line', line: lines[j - 1], index: j - 1 });
    } else {
      for (let k = i; k < j; k++) {
        out.push({ kind: 'line', line: lines[k], index: k });
      }
    }
    i = j;
  }
  return out;
}

function statusBadgeColor(status: string): string {
  switch (status.toUpperCase()) {
    case 'A':
      return 'var(--m-dot-work)';
    case 'D':
      return 'var(--m-dot-warn)';
    default:
      return 'var(--m-ink-2)';
  }
}

export function MobileDiffView(props: MobileDiffViewProps) {
  return <TaskDiffBrowser {...props} mobile><LegacyMobileDiffView {...props}/></TaskDiffBrowser>;
}

function LegacyMobileDiffView({
  slug,
  sourceTaskId,
  machine,
  branchFallback = '',
  baseFallback = 'main',
}: MobileDiffViewProps) {
  const { lang, ledgerTick } = useApp();
  const zh = lang === 'zh';
  const today = useMemo(() => todayDateString(), []);

  const [summary, setSummary] = useState<ChangeSummaryPayload | null>(null);
  const [summaryLoading, setSummaryLoading] = useState<boolean>(false);
  const [summaryError, setSummaryError] = useState<string>('');

  const [selectedCommitHash, setSelectedCommitHash] = useState<string>('');
  const [commitsExpanded, setCommitsExpanded] = useState<boolean>(false);
  const [commitFiles, setCommitFiles] = useState<ChangedFileItem[] | null>(null);

  const [selectedFilePath, setSelectedFilePath] = useState<string>('');
  const [diffCache, setDiffCache] = useState<Record<string, FileDiffPayload>>({});
  const [wrap, setWrap] = useState(false);
  const [diffLoading, setDiffLoading] = useState<boolean>(false);
  const [diffLoadingMore, setDiffLoadingMore] = useState<boolean>(false);
  const [diffError, setDiffError] = useState<string>('');

  const [foldedHunks, setFoldedHunks] = useState<Record<string, boolean>>({});
  const [expandedCtxSlices, setExpandedCtxSlices] = useState<Record<string, boolean>>({});
  const loadedSummaryKeyRef = useRef<string>('');
  const summaryFetchSeqRef = useRef<number>(0);

  const diffGeneration = useRef(0);
  const summaryKey = slug && sourceTaskId ? `${machine || 'local'}::${slug}::${sourceTaskId}` : '';

  const loadSummary = useCallback(async () => {
    if (!slug || !sourceTaskId || !summaryKey) return;
    const seq = ++summaryFetchSeqRef.current;
    const isInitialForTask = loadedSummaryKeyRef.current !== summaryKey;
    if (isInitialForTask) {
      setSummaryLoading(true);
      setSummaryError('');
    }
    try {
      const raw = await tauriBridge.pmProjectQuery<Record<string, unknown> | string>(
        'change',
        [slug, sourceTaskId],
        machine ?? null,
      );
      if (seq !== summaryFetchSeqRef.current) return;
      const parsed = parseChangeOutput(raw);
      const enriched: ChangeSummaryPayload = {
        ...parsed,
        branch: parsed.branch || branchFallback,
        base: parsed.base || baseFallback || 'main',
      };
      loadedSummaryKeyRef.current = summaryKey;
      setSummary(enriched);
      setSummaryError('');

      const inlineMap: Record<string, FileDiffPayload> = {};
      for (const f of enriched.files) {
        if (Array.isArray(f.hunks) && f.hunks.length > 0) {
          const flatLines = f.hunks.flatMap((hk) => [
            { kind: 'hunk' as const, text: hk.header, oldLine: null, newLine: null },
            ...hk.lines,
          ]);
          inlineMap[`all::${f.path}`] = {
            file: f,
            lines: flatLines,
            binary: Boolean(f.binary),
            offset: 0,
            total_lines: flatLines.length,
            has_more: false,
          };
        }
      }
      diffGeneration.current++;
      setDiffLoadingMore(false);
      setDiffLoading(false);
      setDiffCache(inlineMap);
    } catch (err) {
      if (seq === summaryFetchSeqRef.current) {
        setSummaryError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === summaryFetchSeqRef.current) {
        setSummaryLoading(false);
      }
    }
  }, [slug, sourceTaskId, machine, branchFallback, baseFallback, summaryKey]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary, ledgerTick]);

  useEffect(() => {
    if (!selectedCommitHash || !slug || !sourceTaskId) {
      setCommitFiles(null);
      return;
    }
    let cancelled = false;
    void tauriBridge
      .pmProjectQuery<Record<string, unknown> | string>(
        'change',
        [slug, sourceTaskId, '--commit', selectedCommitHash],
        machine ?? null,
      )
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseChangeOutput(raw);
        setCommitFiles(parsed.files);
      })
      .catch(() => {
        if (!cancelled) setCommitFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedCommitHash, slug, sourceTaskId, machine]);

  const activeFiles = useMemo<ChangedFileItem[]>(
    () => (selectedCommitHash ? commitFiles ?? [] : summary?.files ?? []),
    [selectedCommitHash, commitFiles, summary?.files],
  );

  useEffect(() => {
    if (!activeFiles.length) {
      setSelectedFilePath('');
      return;
    }
    if (!selectedFilePath || !activeFiles.some((f) => f.path === selectedFilePath)) {
      setSelectedFilePath(activeFiles[0].path);
    }
  }, [activeFiles, selectedFilePath]);

  const selectedFile = useMemo(
    () => activeFiles.find((f) => f.path === selectedFilePath) ?? activeFiles[0] ?? null,
    [activeFiles, selectedFilePath],
  );

  const activeCacheKey = useMemo(
    () => `${selectedCommitHash || 'all'}::${selectedFile?.path || ''}`,
    [selectedCommitHash, selectedFile?.path],
  );

  const fetchFileDiff = useCallback(
    async (file: ChangedFileItem, offset: number = 0) => {
      if (!slug || !sourceTaskId || !file.path) return;
      const generation = diffGeneration.current;
      const cacheKey = `${selectedCommitHash || 'all'}::${file.path}`;

      if (offset === 0 && Array.isArray(file.hunks) && file.hunks.length > 0) {
        const flatLines = file.hunks.flatMap((hk) => [
          { kind: 'hunk' as const, text: hk.header, oldLine: null, newLine: null },
          ...hk.lines,
        ]);
        setDiffCache((prev) => ({
          ...prev,
          [cacheKey]: {
            file,
            lines: flatLines,
            binary: Boolean(file.binary),
            offset: 0,
            total_lines: flatLines.length,
            has_more: false,
          },
        }));
        return;
      }

      if (offset === 0) setDiffLoading(true);
      else setDiffLoadingMore(true);
      setDiffError('');

      try {
        const args = [slug, sourceTaskId];
        if (selectedCommitHash) args.push('--commit', selectedCommitHash);
        args.push('--file', file.path);
        if (offset > 0) args.push('--offset', String(offset));
        args.push('--limit', String(CHANGE_DIFF_LIMIT));

        const raw = await tauriBridge.pmProjectQuery<FileDiffPayload | string>(
          'change',
          args,
          machine ?? null,
        );

        if (generation !== diffGeneration.current) return;
        let page: FileDiffPayload;
        if (typeof raw === 'string') {
          const parsedFiles = parseChangeOutput(raw).files;
          const matched = parsedFiles.find((f) => f.path === file.path) ?? parsedFiles[0];
          const lines = (matched?.hunks ?? []).flatMap((hk) => [
            { kind: 'hunk' as const, text: hk.header, oldLine: null, newLine: null },
            ...hk.lines,
          ]);
          page = { file, lines, binary: Boolean(matched?.binary), offset: 0, has_more: false };
        } else {
          page = raw;
        }

        setDiffCache((prev) => ({
          ...prev,
          [cacheKey]: offset > 0 ? appendDiffPage(prev[cacheKey], page) : appendDiffPage(null, page),
        }));
      } catch (err) {
        if (generation !== diffGeneration.current) return;
        setDiffError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generation !== diffGeneration.current) return;
        setDiffLoading(false);
        setDiffLoadingMore(false);
      }
    },
    [slug, sourceTaskId, selectedCommitHash, machine],
  );

  useEffect(() => {
    if (!selectedFile || diffCache[activeCacheKey]) return;
    void fetchFileDiff(selectedFile, 0);
  }, [selectedFile, activeCacheKey, diffCache, fetchFileDiff]);

  const currentDiff = diffCache[activeCacheKey] ?? null;

  const hunks = useMemo<DiffHunk[]>(() => {
    if (!currentDiff?.lines?.length) return [];
    return groupDiffHunks(currentDiff.lines).hunks;
  }, [currentDiff]);

  const visibleCommits = useMemo(
    () => (summary?.commits ?? []).filter((c) => !c.merges_base),
    [summary?.commits],
  );

  const nonOkMessage = useMemo(
    () => (summary && summary.state !== 'ok' ? changeStateMessage(lang, summary) : ''),
    [lang, summary],
  );

  return (
    <div
      data-testid="mobile-diff-view"
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        color: 'var(--m-ink)',
      }}
    >
      {/* Commit & Branch Summary Strip */}
      <div
        style={{
          padding: '6px 18px 10px',
          borderBottom: '1px solid var(--m-line)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flex: 1, minWidth: 0, flexWrap: 'wrap' }}>
            {(summary?.branch || branchFallback) && (
              <span
                className="font-mono"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: '2px 8px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--m-surface-2)',
                  fontSize: 11.5,
                  color: 'var(--m-ink-2)',
                  maxWidth: '100%',
                  minWidth: 0,
                  overflow: 'hidden',
                  whiteSpace: 'nowrap',
                }}
              >
                <GitBranch size={11.5} style={{ flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                  {summary?.base || baseFallback}...{summary?.branch || branchFallback}
                </span>
              </span>
            )}

            {summary && summary.state === 'ok' && (
              <span
                className="font-mono tabular-nums"
                style={{ fontSize: 12, display: 'inline-flex', gap: 6 }}
              >
                <span style={{ color: 'var(--m-diff-add-ink)', fontWeight: 600 }}>
                  +{summary.insertions}
                </span>
                <span style={{ color: 'var(--m-diff-del-ink)', fontWeight: 600 }}>
                  -{summary.deletions}
                </span>
              </span>
            )}
          </div>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {visibleCommits.length > 0 && (
              <button
                type="button"
                onClick={() => setCommitsExpanded((prev) => !prev)}
                style={{
                  height: 26,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: selectedCommitHash ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                  color: selectedCommitHash ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                  fontSize: 11.5,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                <GitCommit size={12} style={{ flexShrink: 0 }} />
                <span>
                  {selectedCommitHash
                    ? selectedCommitHash.slice(0, 7)
                    : t(lang, 'changeCommitsCount', visibleCommits.length)}
                </span>
              </button>
            )}

            {currentDiff && (
              <button
                type="button"
                aria-pressed={wrap}
                onClick={() => setWrap(!wrap)}
                style={{
                  height: 26,
                  padding: '0 9px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: wrap ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                  color: wrap ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                  fontSize: 11.5,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                  touchAction: 'manipulation',
                  transition: 'background-color 140ms ease, color 140ms ease',
                }}
              >
                {zh ? '自动折行' : 'Wrap lines'}
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadSummary()}
              aria-label={t(lang, 'changeRefresh')}
              style={{
                width: 28,
                height: 28,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--m-ink-2)',
              }}
            >
              <RefreshCw size={13} className={summaryLoading || diffLoading ? 'spinner' : ''} />
            </button>
          </div>
        </div>

        {/* Optional Commit Selector Drawer */}
        {commitsExpanded && visibleCommits.length > 0 && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              maxHeight: 140,
              overflowY: 'auto',
              paddingTop: 2,
            }}
          >
            <button
              type="button"
              onClick={() => {
                setSelectedCommitHash('');
                setCommitsExpanded(false);
              }}
              style={{
                padding: '6px 10px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: !selectedCommitHash ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                color: !selectedCommitHash ? 'var(--m-cta-ink)' : 'var(--m-ink)',
                fontSize: 12,
                fontWeight: 600,
                textAlign: 'left',
              }}
            >
              {t(lang, 'changeAllScope')}
            </button>
            {visibleCommits.map((c) => {
              const active = selectedCommitHash === c.hash;
              return (
                <button
                  key={c.hash}
                  type="button"
                  onClick={() => {
                    setSelectedCommitHash(c.hash);
                    setCommitsExpanded(false);
                  }}
                  style={{
                    padding: '6px 10px',
                    borderRadius: 'var(--radius-lg)',
                    backgroundColor: active ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                    color: active ? 'var(--m-cta-ink)' : 'var(--m-ink)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    textAlign: 'left',
                    fontSize: 12,
                  }}
                >
                  <span className="font-mono" style={{ opacity: 0.75, flexShrink: 0 }}>
                    {c.short}
                  </span>
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {c.subject}
                  </span>
                  <span className="tabular-nums" style={{ fontSize: 10.5, opacity: 0.65, flexShrink: 0 }}>
                    {formatCommitDate(c.date, today)}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Horizontal File-Jump Chips (`+12 -4`) */}
        {activeFiles.length > 0 && (
          <div
            data-testid="mobile-diff-file-chips"
            data-horizontal-scroll="true"
            className="scrollbar-hidden"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              overflowX: 'auto',
              overscrollBehaviorX: 'contain',
              WebkitOverflowScrolling: 'touch',
            }}
          >
            {activeFiles.map((f) => {
              const isSelected = f.path === selectedFile?.path;
              return (
                <button
                  key={f.path}
                  type="button"
                  data-testid={`mobile-diff-file-chip-${f.path}`}
                  className="m-press-pill"
                  onClick={() => {
                    setSelectedFilePath(f.path);
                    setFoldedHunks({});
                  }}
                  style={{
                    height: 30,
                    padding: '0 11px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: isSelected ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                    color: isSelected ? 'var(--m-cta-ink)' : 'var(--m-ink)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    flexShrink: 0,
                  }}
                >
                  <span
                    className="font-mono"
                    style={{
                      fontSize: 10.5,
                      fontWeight: 700,
                      color: isSelected ? 'inherit' : statusBadgeColor(f.status),
                    }}
                  >
                    {f.status}
                  </span>
                  <span
                    className="font-mono"
                    style={{
                      fontSize: 12,
                      fontWeight: isSelected ? 600 : 500,
                      maxWidth: 160,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {fileName(f.path)}
                  </span>
                  <span
                    className="font-mono tabular-nums"
                    style={{ fontSize: 11, display: 'inline-flex', gap: 3, opacity: isSelected ? 0.85 : 1 }}
                  >
                    <span style={{ color: isSelected ? 'inherit' : 'var(--m-diff-add-ink)' }}>
                      +{f.insertions}
                    </span>
                    <span style={{ color: isSelected ? 'inherit' : 'var(--m-diff-del-ink)' }}>
                      -{f.deletions}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Scrollable Single-Column Unified Diff Body */}
      <div
        className="scrollbar-hidden"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch',
          padding: '12px 18px 24px',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        {summaryLoading && !summary ? (
          <div
            style={{
              padding: '28px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              color: 'var(--m-ink-2)',
              fontSize: 13,
            }}
          >
            <Loader2 size={16} className="spinner" />
            <span>{t(lang, 'changeLoading')}</span>
          </div>
        ) : summaryError ? (
          <div style={{ color: 'var(--m-dot-warn)', fontSize: 13 }}>
            {t(lang, 'changeError', summaryError)}
          </div>
        ) : summary && summary.state !== 'ok' ? (
          <div
            style={{
              padding: '18px 14px',
              borderRadius: 'var(--radius-modal)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line)',
              color: 'var(--m-ink-2)',
              fontSize: 13,
              textAlign: 'center',
            }}
          >
            {nonOkMessage}
          </div>
        ) : !selectedFile ? (
          <div
            style={{
              padding: '18px',
              textAlign: 'center',
              color: 'var(--m-ink-3)',
              fontSize: 13,
            }}
          >
            {t(lang, 'changeNoFiles')}
          </div>
        ) : (
          <>
            {/* Selected File Path Header */}
            <div
              className="font-mono selectable-text"
              style={{
                fontSize: 11.5,
                color: 'var(--m-ink-2)',
                wordBreak: 'break-all',
              }}
            >
              {selectedFile.oldPath
                ? `${selectedFile.oldPath} → ${selectedFile.path}`
                : selectedFile.path}
            </div>

            {diffLoading && !currentDiff ? (
              <div
                style={{
                  padding: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  color: 'var(--m-ink-2)',
                  fontSize: 13,
                }}
              >
                <Loader2 size={15} className="spinner" />
                <span>{t(lang, 'changeLoadingDiff')}</span>
              </div>
            ) : diffError ? (
              <div style={{ color: 'var(--m-dot-warn)', fontSize: 13 }}>
                {t(lang, 'changeError', diffError)}
              </div>
            ) : currentDiff?.binary || selectedFile.binary ? (
              <div
                style={{
                  padding: '18px',
                  borderRadius: 'var(--radius-modal)',
                  backgroundColor: 'var(--m-surface)',
                  color: 'var(--m-ink-2)',
                  fontSize: 13,
                  textAlign: 'center',
                }}
              >
                {t(lang, 'changeBinaryFile')}
              </div>
            ) : hunks.length === 0 ? (
              <div
                style={{
                  padding: '18px',
                  borderRadius: 'var(--radius-modal)',
                  backgroundColor: 'var(--m-surface)',
                  color: 'var(--m-ink-2)',
                  fontSize: 13,
                  textAlign: 'center',
                }}
              >
                {t(lang, 'changeNoDiffLines')}
              </div>
            ) : (
              hunks.map((hunk) => {
                const isFolded = Boolean(foldedHunks[hunk.id]);
                const slices = isFolded
                  ? []
                  : buildCompactHunkSlices(hunk.id, hunk.lines, expandedCtxSlices);

                return (
                  <div
                    key={hunk.id}
                    data-testid={`mobile-diff-hunk-${hunk.id}`}
                    style={{
                      borderRadius: 'var(--radius-modal)',
                      border: '1px solid var(--m-line)',
                      backgroundColor: 'var(--m-code-bg)',
                      overflow: 'hidden',
                    }}
                  >
                    {/* Hunk Header */}
                    <button
                      type="button"
                      onClick={() => setFoldedHunks((prev) => toggleDiffHunk(prev, hunk.id))}
                      style={{
                        width: '100%',
                        minHeight: 34,
                        padding: '6px 12px',
                        backgroundColor: 'var(--m-surface)',
                        borderBottom: isFolded ? 'none' : '1px solid var(--m-line)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        textAlign: 'left',
                      }}
                    >
                      {isFolded ? (
                        <ChevronRight size={14} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                      ) : (
                        <ChevronDown size={14} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
                      )}
                      <span
                        className="font-mono"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontSize: 11.5,
                          color: 'var(--m-ink-2)',
                        }}
                      >
                        {hunk.header || `@@ -${hunk.oldStart} +${hunk.newStart} @@`}
                      </span>
                      <span className="font-mono tabular-nums" style={{ fontSize: 11, color: 'var(--m-ink-3)' }}>
                        +{hunk.insertions} -{hunk.deletions}
                      </span>
                    </button>

                    {/* Single-Column Compact Mobile Unified Diff Lines */}
                    {!isFolded && (
                      <div
                        className="selectable-text"
                        data-horizontal-scroll="true"
                        style={{
                          width: '100%',
                          overflowX: 'auto',
                          overscrollBehaviorX: 'contain',
                          WebkitOverflowScrolling: 'touch',
                        }}
                      >
                        {slices.map((slice) => {
                          if (slice.kind === 'collapsed-ctx') {
                            return (
                              <button
                                key={slice.id}
                                type="button"
                                data-testid={`expand-ctx-${slice.id}`}
                                onClick={() =>
                                  setExpandedCtxSlices((prev) => ({
                                    ...prev,
                                    [slice.id]: true,
                                  }))
                                }
                                style={{
                                  width: '100%',
                                  padding: '5px 10px',
                                  backgroundColor: 'var(--m-surface)',
                                  borderTop: '1px dashed var(--m-line)',
                                  borderBottom: '1px dashed var(--m-line)',
                                  color: 'var(--m-ink-2)',
                                  fontSize: 11.5,
                                  fontWeight: 500,
                                  textAlign: 'center',
                                }}
                              >
                                {zh
                                  ? `⋯ 展开 ${slice.lines.length} 行未改动上下文`
                                  : `⋯ Expand ${slice.lines.length} unchanged lines`}
                              </button>
                            );
                          }

                          const ln = slice.line;
                          const isAdd = ln.kind === 'add';
                          const isDel = ln.kind === 'del';
                          const singleLineNo = isDel
                            ? ln.oldLine ?? ''
                            : ln.newLine ?? ln.oldLine ?? '';
                          const sign = isAdd ? '+' : isDel ? '-' : ' ';

                          const rowBg = isAdd
                            ? 'var(--m-diff-add-bg)'
                            : isDel
                              ? 'var(--m-diff-del-bg)'
                              : 'transparent';
                          const textColor = isAdd
                            ? 'var(--m-diff-add-ink)'
                            : isDel
                              ? 'var(--m-diff-del-ink)'
                              : 'var(--m-ink-2)';

                          return (
                            <div
                              key={slice.index}
                              className="font-mono"
                              style={{
                                display: 'flex',
                                alignItems: 'stretch',
                                width: wrap ? '100%' : 'max-content',
                                minWidth: '100%',
                                backgroundColor: rowBg,
                                fontSize: 12,
                                lineHeight: 1.55,
                              }}
                            >
                              <span
                                className="tabular-nums"
                                style={{
                                  minWidth: 'calc(5ch + 10px)',
                                  padding: '1px 5px',
                                  textAlign: 'right',
                                  color: isAdd || isDel ? textColor : 'var(--m-ink-3)',
                                  userSelect: 'none',
                                  WebkitUserSelect: 'none',
                                  flexShrink: 0,
                                }}
                              >
                                {singleLineNo}
                              </span>
                              <span
                                style={{
                                  width: 15,
                                  minWidth: 15,
                                  paddingTop: 1,
                                  textAlign: 'center',
                                  color: textColor,
                                  fontWeight: 700,
                                  userSelect: 'none',
                                  WebkitUserSelect: 'none',
                                  flexShrink: 0,
                                }}
                              >
                                {sign}
                              </span>
                              <span
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  padding: '1px 10px 1px 2px',
                                  whiteSpace: wrap ? 'pre-wrap' : 'pre',
                                  overflowWrap: wrap ? 'anywhere' : undefined,
                                  color: textColor,
                                }}
                              >
                                {ln.text || '\u00A0'}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {currentDiff?.has_more && selectedFile && (
              <button
                type="button"
                disabled={diffLoadingMore}
                onClick={() => void fetchFileDiff(selectedFile, currentDiff.lines.length)}
                style={{
                  minHeight: 38,
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink)',
                  fontSize: 12.5,
                  fontWeight: 600,
                }}
              >
                {diffLoadingMore
                  ? t(lang, 'changeLoadingMore')
                  : t(
                      lang,
                      'changeLoadMore',
                      Math.max(1, (currentDiff.total_lines || 0) - currentDiff.lines.length),
                    )}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export default MobileDiffView;
