import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileCode,
  FileMinus,
  FilePlus,
  GitBranch,
  GitCommit,
  GitMerge,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { TaskDiffBrowser } from '../shared/TaskDiffBrowser';
import tauriBridge from '../../bridge/tauri';
import {
  appendDiffPage,
  CHANGE_DIFF_LIMIT,
  type ChangeCommitItem,
  changeDiffKey,
  type ChangedFileItem,
  changeStateMessage,
  type ChangeSummaryPayload,
  type ChangeViewState,
  createChangeState,
  type DiffHunk,
  diffLineNumWidth,
  enterChangeFileDiff,
  enterChangeFiles,
  type FileDiffPayload,
  formatCommitDate,
  groupDiffHunks,
  parseChangeOutput,
  splitFilePath,
  t,
  todayDateString,
  toggleAllDiffHunks,
  toggleDiffHunk,
} from '../../domain';
import { useApp } from '../../state/AppContext';

export interface ChangeDiffViewProps {
  backRef?: React.RefObject<(() => boolean) | null>;
  slug: string;
  sourceTaskId: string;
  machine?: string | null;
  branchFallback?: string;
  baseFallback?: string;
  changeState?: ChangeViewState | null;
  onChangeStateUpdate?: (next: ChangeViewState) => void;
}

const KW_RE =
  /\b(import|export|from|const|let|var|function|return|if|else|for|while|switch|case|break|continue|async|await|try|catch|finally|class|interface|type|enum|pub|fn|struct|impl|use|mod|match|def|None|True|False|null|undefined|true|false)\b/g;

function renderSyntaxColoredCode(lineText: string): React.ReactNode {
  if (!lineText) return '\u00A0';
  const trimmed = lineText.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('# ') || trimmed.startsWith('/*')) {
    return <span style={{ color: 'var(--dim)', fontStyle: 'italic' }}>{lineText}</span>;
  }

  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  KW_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let keySeq = 0;

  while ((m = KW_RE.exec(lineText)) !== null) {
    if (m.index > lastIdx) {
      parts.push(lineText.slice(lastIdx, m.index));
    }
    parts.push(
      <span key={keySeq++} style={{ color: 'var(--ansi5)', fontWeight: 500 }}>
        {m[0]}
      </span>,
    );
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < lineText.length) {
    parts.push(lineText.slice(lastIdx));
  }
  return parts.length ? parts : lineText;
}

function fileStatusColor(status: string): string {
  switch (status.toUpperCase()) {
    case 'A':
      return 'var(--ansi2)';
    case 'D':
      return 'var(--ansi1)';
    case 'R':
    case 'C':
      return 'var(--ansi5)';
    default:
      return 'var(--ansi4)';
  }
}

export function ChangeDiffView(props: ChangeDiffViewProps) {
  return <TaskDiffBrowser {...props}><LegacyChangeDiffView {...props}/></TaskDiffBrowser>;
}

function LegacyChangeDiffView({
  slug,
  sourceTaskId,
  machine,
  branchFallback = '',
  baseFallback = 'main',
  changeState: externalState,
  onChangeStateUpdate,
}: ChangeDiffViewProps) {
  const { lang, ledgerTick, remoteTick } = useApp();

  const [localState, setLocalState] = useState<ChangeViewState>(() =>
    externalState && externalState.taskId === sourceTaskId
      ? externalState
      : { ...createChangeState(sourceTaskId), open: true },
  );

  const state = externalState && externalState.taskId === sourceTaskId ? externalState : localState;

  const stateRef = React.useRef(state);
  stateRef.current = state;
  const onChangeRef = React.useRef(onChangeStateUpdate);
  onChangeRef.current = onChangeStateUpdate;

  const updateState = useCallback(
    (updater: (prev: ChangeViewState) => ChangeViewState) => {
      const next = updater(stateRef.current);
      stateRef.current = next;
      setLocalState(next);
      onChangeRef.current?.(next);
    },
    [],
  );

  const today = useMemo(() => todayDateString(), []);

  const loadSummary = useCallback(async () => {
    if (!slug || !sourceTaskId) return;
    updateState((prev) => ({
      ...prev,
      open: true,
      taskId: sourceTaskId,
      summaryLoading: true,
      summaryError: '',
    }));
    try {
      const raw = await tauriBridge.pmProjectQuery<Record<string, unknown> | string>(
        'change',
        [slug, sourceTaskId],
        machine ?? null,
      );
      const parsed: ChangeSummaryPayload = parseChangeOutput(raw);
      updateState((prev) => ({
        ...prev,
        summary: {
          ...parsed,
          branch: parsed.branch || branchFallback,
          base: parsed.base || baseFallback || 'main',
        },
        summaryLoading: false,
        summaryError: '',
      }));
    } catch (err) {
      updateState((prev) => ({
        ...prev,
        summaryLoading: false,
        summaryError: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [slug, sourceTaskId, machine, branchFallback, baseFallback, updateState]);

  const activeRemoteTick = machine ? remoteTick : 0;

  useEffect(() => {
    void loadSummary();
  }, [loadSummary, ledgerTick, activeRemoteTick]);

  // Fetch commit-scoped file list when user selects a specific commit
  useEffect(() => {
    if (state.scope !== 'commit' || !state.commitHash || !slug || !sourceTaskId) return;
    const cachedCommit = stateRef.current.commitCache[state.commitHash];
    if (cachedCommit) {
      if (stateRef.current.commitData !== cachedCommit) {
        updateState((prev) => ({
          ...prev,
          commitData: prev.commitCache[state.commitHash] || prev.commitData,
        }));
      }
      return;
    }

    let cancelled = false;
    const targetHash = state.commitHash;
    updateState((prev) => ({ ...prev, commitLoading: true, commitError: '' }));
    void tauriBridge
      .pmProjectQuery<Record<string, unknown>>(
        'change',
        [slug, sourceTaskId, '--commit', targetHash],
        machine ?? null,
      )
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseChangeOutput(raw);
        const entry = {
          commit: (raw?.commit as ChangeCommitItem | undefined) ?? stateRef.current.commitData?.commit,
          files: parsed.files,
          insertions: parsed.insertions,
          deletions: parsed.deletions,
        };
        updateState((prev) => ({
          ...prev,
          commitLoading: false,
          commitData: entry,
          commitCache: { ...prev.commitCache, [targetHash]: entry },
        }));
      })
      .catch((err) => {
        if (cancelled) return;
        updateState((prev) => ({
          ...prev,
          commitLoading: false,
          commitError: err instanceof Error ? err.message : String(err),
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [state.scope, state.commitHash, slug, sourceTaskId, machine, updateState]);

  // Fetch single-file diff when `level === 'diff'` and not cached yet
  const loadFileDiff = useCallback(
    async (file: ChangedFileItem, offset: number = 0) => {
      if (!slug || !sourceTaskId || !file.path) return;

      // If `parseUnifiedDiff` already populated inline hunks on `file`, synthesize directly
      if (offset === 0 && Array.isArray(file.hunks) && file.hunks.length > 0) {
        const flatLines = file.hunks.flatMap((hk) => [
          {
            kind: 'hunk' as const,
            text: hk.header,
            oldLine: null,
            newLine: null,
          },
          ...hk.lines,
        ]);
        const inlinePayload: FileDiffPayload = {
          file,
          lines: flatLines,
          binary: Boolean(file.binary),
          offset: 0,
          total_lines: flatLines.length,
          has_more: false,
        };
        const cacheKey = changeDiffKey(state.scope, state.commitHash, file.path);
        updateState((prev) => ({
          ...prev,
          diffData: inlinePayload,
          diffLoading: false,
          diffCache: { ...prev.diffCache, [cacheKey]: inlinePayload },
        }));
        return;
      }

      const cacheKey = changeDiffKey(state.scope, state.commitHash, file.path);
      if (offset === 0 && state.diffCache[cacheKey]) {
        updateState((prev) => ({
          ...prev,
          diffData: prev.diffCache[cacheKey],
          diffLoading: false,
          diffError: '',
        }));
        return;
      }

      updateState((prev) => ({
        ...prev,
        diffLoading: offset === 0,
        diffLoadingMore: offset > 0,
        diffError: '',
      }));

      try {
        const args = [slug, sourceTaskId];
        if (state.scope === 'commit' && state.commitHash) {
          args.push('--commit', state.commitHash);
        }
        args.push('--file', file.path);
        if (offset > 0) args.push('--offset', String(offset));
        args.push('--limit', String(CHANGE_DIFF_LIMIT));

        const raw = await tauriBridge.pmProjectQuery<FileDiffPayload | string>(
          'change',
          args,
          machine ?? null,
        );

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

        updateState((prev) => {
          const merged = offset > 0 ? appendDiffPage(prev.diffData, page) : appendDiffPage(null, page);
          return {
            ...prev,
            diffData: merged,
            diffLoading: false,
            diffLoadingMore: false,
            diffError: '',
            diffCache: { ...prev.diffCache, [cacheKey]: merged },
          };
        });
      } catch (err) {
        updateState((prev) => ({
          ...prev,
          diffLoading: false,
          diffLoadingMore: false,
          diffError: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    [slug, sourceTaskId, state.scope, state.commitHash, state.diffCache, machine, updateState],
  );

  const summary = state.summary;
  const activeFiles: ChangedFileItem[] = useMemo(() => {
    if (state.scope === 'commit') {
      return state.commitData?.files ?? [];
    }
    return summary?.files ?? [];
  }, [state.scope, state.commitData, summary?.files]);

  const parsedHunks = useMemo<{ hunks: DiffHunk[] }>(() => {
    if (!state.diffData?.lines?.length) return { hunks: [] };
    return groupDiffHunks(state.diffData.lines);
  }, [state.diffData]);

  const lineColWidth = useMemo(
    () => (state.diffData?.lines?.length ? diffLineNumWidth(state.diffData.lines) : 32),
    [state.diffData],
  );

  const nonOkMessage = useMemo(
    () => (summary && summary.state !== 'ok' ? changeStateMessage(lang, summary) : ''),
    [lang, summary],
  );

  const visibleCommits = useMemo(() => {
    const all = summary?.commits ?? [];
    if (state.showBaseMerges) return all;
    return all.filter((c) => !c.merges_base);
  }, [summary?.commits, state.showBaseMerges]);

  const hiddenBaseMergeCount = useMemo(
    () => (summary?.commits ?? []).filter((c) => c.merges_base).length,
    [summary?.commits],
  );

  const openFileDiff = useCallback(
    (file: ChangedFileItem) => {
      updateState((prev) => enterChangeFileDiff(prev, file));
      void loadFileDiff(file, 0);
    },
    [updateState, loadFileDiff],
  );

  const anyHunkExpanded = useMemo(
    () => parsedHunks.hunks.some((h) => !state.foldedHunks[h.id]),
    [parsedHunks.hunks, state.foldedHunks],
  );

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Top Branch...Base Summary Bar */}
      <div
        style={{
          padding: '8px 14px',
          borderBottom: '1px solid var(--border-subtle)',
          backgroundColor: 'color-mix(in srgb, var(--surface) 50%, var(--background))',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
          {state.level === 'diff' && (
            <button
              type="button"
              onClick={() => updateState((prev) => ({ ...prev, level: 'files', diffError: '' }))}
              title={t(lang, 'changeBackFiles')}
              style={{
                height: 24,
                padding: '0 6px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11.5,
                color: 'var(--foreground)',
              }}
            >
              <ArrowLeft size={12} />
              <span>{lang === 'zh' ? '文件列表' : 'Files'}</span>
            </button>
          )}

          {(summary?.branch || branchFallback) && (
            <span
              className="font-mono"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 7px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11.5,
                color: 'var(--foreground)',
                maxWidth: 280,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              <GitBranch size={11.5} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              <span>
                {summary?.base || baseFallback}...{summary?.branch || branchFallback}
              </span>
            </span>
          )}

          {summary && summary.state === 'ok' && (
            <span className="font-mono tabular-nums" style={{ fontSize: 11.5, display: 'inline-flex', gap: 6 }}>
              <span style={{ color: 'var(--ansi2)', fontWeight: 600 }}>+{summary.insertions}</span>
              <span style={{ color: 'var(--ansi1)', fontWeight: 600 }}>-{summary.deletions}</span>
            </span>
          )}

          {summary && summary.uncommitted > 0 && (
            <span
              style={{
                fontSize: 11,
                padding: '1px 6px',
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'color-mix(in srgb, var(--ansi3) 15%, transparent)',
                color: 'var(--ansi3)',
              }}
            >
              {t(lang, 'changeUncommitted', summary.uncommitted)}
            </span>
          )}
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {state.level === 'diff' && parsedHunks.hunks.length > 1 && (
            <button
              type="button"
              onClick={() =>
                updateState((prev) => ({
                  ...prev,
                  foldedHunks: toggleAllDiffHunks(prev.foldedHunks, parsedHunks.hunks),
                }))
              }
              title={anyHunkExpanded ? t(lang, 'changeCollapseAll') : t(lang, 'changeExpandAll')}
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
              {anyHunkExpanded ? <ChevronsDownUp size={13.5} /> : <ChevronsUpDown size={13.5} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (state.level === 'diff' && state.fileMeta) {
                const key = changeDiffKey(state.scope, state.commitHash, state.filePath);
                updateState((prev) => {
                  const nextCache = { ...prev.diffCache };
                  delete nextCache[key];
                  return { ...prev, diffCache: nextCache };
                });
                void loadFileDiff(state.fileMeta, 0);
              } else {
                void loadSummary();
              }
            }}
            title={t(lang, 'changeRefresh')}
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
            <RefreshCw size={13} className={state.summaryLoading || state.diffLoading ? 'spinner' : ''} />
          </button>
        </div>
      </div>

      {/* Content Area */}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 14px 20px' }}>
        {state.summaryLoading && !summary ? (
          <div
            style={{
              padding: '28px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              color: 'var(--muted)',
              fontSize: 12.5,
            }}
          >
            <Loader2 size={15} className="spinner" />
            <span>{t(lang, 'changeLoading')}</span>
          </div>
        ) : state.summaryError ? (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--ansi1) 12%, transparent)',
              border: '1px solid color-mix(in srgb, var(--ansi1) 30%, transparent)',
              color: 'var(--ansi1)',
              fontSize: 12.5,
            }}
          >
            {t(lang, 'changeError', state.summaryError)}
          </div>
        ) : summary && summary.state !== 'ok' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              style={{
                padding: '16px 14px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--muted)',
                fontSize: 12.5,
              }}
            >
              {nonOkMessage}
            </div>
            {summary.recorded_commit && (
              <div
                onClick={() =>
                  updateState((prev) =>
                    enterChangeFiles(prev, {
                      scope: 'commit',
                      commitHash: summary.recorded_commit!.hash,
                      commitMeta: summary.recorded_commit,
                    }),
                  )
                }
                style={{
                  padding: '10px 12px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <GitCommit size={14} style={{ color: 'var(--accent)' }} />
                <span className="font-mono" style={{ fontSize: 12, color: 'var(--accent)' }}>
                  {summary.recorded_commit.short}
                </span>
                <span style={{ fontSize: 12.5, color: 'var(--foreground)', flex: 1 }}>
                  {summary.recorded_commit.subject}
                </span>
              </div>
            )}
          </div>
        ) : state.level === 'diff' ? (
          /* ---- Single-File Unified Diff View ---- */
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {state.fileMeta && (
              <div
                style={{
                  padding: '8px 12px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                  <span
                    className="font-mono"
                    style={{
                      fontSize: 11,
                      fontWeight: 700,
                      padding: '1px 5px',
                      borderRadius: 'var(--radius-xs)',
                      color: fileStatusColor(state.fileMeta.status),
                      backgroundColor: 'color-mix(in srgb, currentColor 14%, transparent)',
                    }}
                  >
                    {state.fileMeta.status}
                  </span>
                  <span
                    className="font-mono selectable-text"
                    style={{
                      fontSize: 12,
                      color: 'var(--foreground)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {state.fileMeta.oldPath
                      ? `${state.fileMeta.oldPath} → ${state.fileMeta.path}`
                      : state.fileMeta.path}
                  </span>
                </div>
                <span className="font-mono tabular-nums" style={{ fontSize: 11.5, flexShrink: 0 }}>
                  <span style={{ color: 'var(--ansi2)', marginRight: 6 }}>
                    +{state.fileMeta.insertions}
                  </span>
                  <span style={{ color: 'var(--ansi1)' }}>-{state.fileMeta.deletions}</span>
                </span>
              </div>
            )}

            {state.diffLoading ? (
              <div
                style={{
                  padding: '24px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  color: 'var(--muted)',
                  fontSize: 12.5,
                }}
              >
                <Loader2 size={15} className="spinner" />
                <span>{t(lang, 'changeLoadingDiff')}</span>
              </div>
            ) : state.diffError ? (
              <div style={{ color: 'var(--ansi1)', fontSize: 12.5 }}>
                {t(lang, 'changeError', state.diffError)}
              </div>
            ) : state.diffData?.binary || state.fileMeta?.binary ? (
              <div
                style={{
                  padding: '18px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--surface)',
                  color: 'var(--muted)',
                  fontSize: 12.5,
                  textAlign: 'center',
                }}
              >
                {t(lang, 'changeBinaryFile')}
              </div>
            ) : parsedHunks.hunks.length === 0 ? (
              <div
                style={{
                  padding: '18px',
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--surface)',
                  color: 'var(--muted)',
                  fontSize: 12.5,
                  textAlign: 'center',
                }}
              >
                {t(lang, 'changeNoDiffLines')}
              </div>
            ) : (
              parsedHunks.hunks.map((hunk) => {
                const folded = Boolean(state.foldedHunks[hunk.id]);
                return (
                  <div
                    key={hunk.id}
                    style={{
                      borderRadius: 'var(--radius-lg)',
                      border: '1px solid var(--border)',
                      overflow: 'hidden',
                      backgroundColor: 'var(--background)',
                    }}
                  >
                    {/* Clickable Hunk Header */}
                    <button
                      type="button"
                      onClick={() =>
                        updateState((prev) => ({
                          ...prev,
                          foldedHunks: toggleDiffHunk(prev.foldedHunks, hunk.id),
                        }))
                      }
                      style={{
                        width: '100%',
                        padding: '5px 10px',
                        backgroundColor: 'color-mix(in srgb, var(--ansi4) 10%, var(--surface))',
                        borderBottom: folded ? 'none' : '1px solid var(--border-subtle)',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        textAlign: 'left',
                      }}
                    >
                      {folded ? (
                        <ChevronRight size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                      ) : (
                        <ChevronDown size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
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
                          color: 'var(--ansi4)',
                        }}
                      >
                        {hunk.header || `@@ -${hunk.oldStart} +${hunk.newStart} @@`}
                      </span>
                      <span className="font-mono tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
                        +{hunk.insertions} / -{hunk.deletions}
                      </span>
                    </button>

                    {/* Unified Diff Lines */}
                    {!folded && (
                      <div style={{ overflowX: 'auto' }} className="selectable-text">
                        <table
                          className="font-mono"
                          style={{
                            width: '100%',
                            borderCollapse: 'collapse',
                            fontSize: 11.5,
                            lineHeight: 1.52,
                          }}
                        >
                          <tbody>
                            {hunk.lines.map((ln, idx) => {
                              const isAdd = ln.kind === 'add';
                              const isDel = ln.kind === 'del';
                              const rowBg = isAdd
                                ? 'color-mix(in srgb, var(--ansi2) 13%, transparent)'
                                : isDel
                                  ? 'color-mix(in srgb, var(--ansi1) 13%, transparent)'
                                  : 'transparent';
                              const gutterBg = isAdd
                                ? 'color-mix(in srgb, var(--ansi2) 20%, transparent)'
                                : isDel
                                  ? 'color-mix(in srgb, var(--ansi1) 20%, transparent)'
                                  : 'color-mix(in srgb, var(--surface) 45%, transparent)';
                              const sign = isAdd ? '+' : isDel ? '-' : ' ';
                              return (
                                <tr key={idx} style={{ backgroundColor: rowBg }}>
                                  <td
                                    className="tabular-nums"
                                    style={{
                                      width: lineColWidth,
                                      minWidth: lineColWidth,
                                      padding: '0 6px',
                                      textAlign: 'right',
                                      color: 'var(--dim)',
                                      backgroundColor: gutterBg,
                                      userSelect: 'none',
                                      WebkitUserSelect: 'none',
                                    }}
                                  >
                                    {ln.oldLine ?? ''}
                                  </td>
                                  <td
                                    className="tabular-nums"
                                    style={{
                                      width: lineColWidth,
                                      minWidth: lineColWidth,
                                      padding: '0 6px',
                                      textAlign: 'right',
                                      color: 'var(--dim)',
                                      backgroundColor: gutterBg,
                                      borderRight: '1px solid var(--border-subtle)',
                                      userSelect: 'none',
                                      WebkitUserSelect: 'none',
                                    }}
                                  >
                                    {ln.newLine ?? ''}
                                  </td>
                                  <td
                                    style={{
                                      width: 18,
                                      padding: '0 4px',
                                      textAlign: 'center',
                                      color: isAdd
                                        ? 'var(--ansi2)'
                                        : isDel
                                          ? 'var(--ansi1)'
                                          : 'var(--dim)',
                                      userSelect: 'none',
                                      WebkitUserSelect: 'none',
                                    }}
                                  >
                                    {sign}
                                  </td>
                                  <td
                                    style={{
                                      padding: '0 10px 0 2px',
                                      whiteSpace: 'pre',
                                      color:
                                        ln.kind === 'meta' ? 'var(--dim)' : 'var(--foreground)',
                                    }}
                                  >
                                    {renderSyntaxColoredCode(ln.text)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })
            )}

            {/* Load More Diff Lines */}
            {state.diffData?.has_more && state.fileMeta && (
              <button
                type="button"
                disabled={state.diffLoadingMore}
                onClick={() =>
                  void loadFileDiff(
                    state.fileMeta!,
                    (state.diffData?.offset || 0) + (state.diffData?.lines?.length || 0),
                  )
                }
                style={{
                  padding: '7px 12px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border)',
                  fontSize: 12,
                  color: 'var(--accent)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                {state.diffLoadingMore && <Loader2 size={13} className="spinner" />}
                <span>
                  {state.diffLoadingMore
                    ? t(lang, 'changeLoadingMore')
                    : t(
                        lang,
                        'changeLoadMore',
                        Math.max(
                          1,
                          (state.diffData.total_lines || 0) - (state.diffData.lines?.length || 0),
                        ),
                      )}
                </span>
              </button>
            )}
          </div>
        ) : (
          /* ---- Commits + Changed Files Overview ---- */
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* Commits Section */}
            {summary && summary.commits.length > 0 && (
              <section>
                <div
                  style={{
                    marginBottom: 6,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
                    {t(lang, 'changeCommitsCount', summary.commits.length)}
                  </span>
                  {state.scope === 'commit' && (
                    <button
                      type="button"
                      onClick={() => updateState((prev) => enterChangeFiles(prev, { scope: 'all' }))}
                      style={{
                        fontSize: 11.5,
                        color: 'var(--accent)',
                        fontWeight: 500,
                      }}
                    >
                      {t(lang, 'changeAllScope')}
                    </button>
                  )}
                </div>

                <div
                  style={{
                    borderRadius: 'var(--radius-lg)',
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--surface)',
                    overflow: 'hidden',
                  }}
                >
                  {visibleCommits.map((c, idx) => {
                    const selected = state.scope === 'commit' && state.commitHash === c.hash;
                    return (
                      <div
                        key={c.hash || idx}
                        onClick={() =>
                          updateState((prev) =>
                            selected
                              ? enterChangeFiles(prev, { scope: 'all' })
                              : enterChangeFiles(prev, {
                                  scope: 'commit',
                                  commitHash: c.hash,
                                  commitMeta: c,
                                }),
                          )
                        }
                        style={{
                          padding: '7px 10px',
                          borderBottom:
                            idx < visibleCommits.length - 1
                              ? '1px solid var(--border-subtle)'
                              : 'none',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          cursor: 'pointer',
                          backgroundColor: selected ? 'var(--selected)' : 'transparent',
                        }}
                      >
                        {c.merge ? (
                          <GitMerge size={13} style={{ color: 'var(--ansi5)', flexShrink: 0 }} />
                        ) : (
                          <GitCommit size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                        )}
                        <span
                          className="font-mono"
                          style={{ fontSize: 11.5, color: 'var(--accent)', flexShrink: 0 }}
                        >
                          {c.short}
                        </span>
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontSize: 12.5,
                            color: 'var(--foreground)',
                          }}
                        >
                          {c.subject}
                        </span>
                        {(c.insertions > 0 || c.deletions > 0) && (
                          <span
                            className="font-mono tabular-nums"
                            style={{ fontSize: 11, flexShrink: 0 }}
                          >
                            <span style={{ color: 'var(--ansi2)', marginRight: 4 }}>
                              +{c.insertions}
                            </span>
                            <span style={{ color: 'var(--ansi1)' }}>-{c.deletions}</span>
                          </span>
                        )}
                        {c.date && (
                          <span
                            className="tabular-nums"
                            style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}
                          >
                            {formatCommitDate(c.date, today)}
                          </span>
                        )}
                      </div>
                    );
                  })}

                  {hiddenBaseMergeCount > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        updateState((prev) => ({
                          ...prev,
                          showBaseMerges: !prev.showBaseMerges,
                        }))
                      }
                      style={{
                        width: '100%',
                        padding: '5px 10px',
                        borderTop: '1px solid var(--border-subtle)',
                        fontSize: 11.5,
                        color: 'var(--dim)',
                        textAlign: 'left',
                      }}
                    >
                      {t(lang, 'changeBaseMergesFold', hiddenBaseMergeCount, summary.base || 'main')}
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* Changed Files List */}
            <section>
              <div
                style={{
                  marginBottom: 6,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                }}
              >
                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
                  {state.scope === 'commit'
                    ? `${state.commitHash.slice(0, 7)} · ${t(lang, 'changeFilesCount', activeFiles.length)}`
                    : `${t(lang, 'changeAllTitle')} · ${t(lang, 'changeFilesCount', activeFiles.length)}`}
                </span>
              </div>

              {state.commitLoading ? (
                <div style={{ padding: '16px', color: 'var(--muted)', fontSize: 12 }}>
                  <Loader2 size={14} className="spinner" style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  {t(lang, 'changeLoadingFiles')}
                </div>
              ) : activeFiles.length === 0 ? (
                <div
                  style={{
                    padding: '16px',
                    borderRadius: 'var(--radius-lg)',
                    backgroundColor: 'var(--surface)',
                    color: 'var(--muted)',
                    fontSize: 12.5,
                  }}
                >
                  {t(lang, 'changeNoFiles')}
                </div>
              ) : (
                <div
                  style={{
                    borderRadius: 'var(--radius-lg)',
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--surface)',
                    overflow: 'hidden',
                  }}
                >
                  {activeFiles.map((file, idx) => {
                    const { dir, name } = splitFilePath(file.path);
                    const statusCol = fileStatusColor(file.status);
                    return (
                      <div
                        key={`${file.path}:${idx}`}
                        onClick={() => openFileDiff(file)}
                        className="transition-craft"
                        style={{
                          padding: '7px 10px',
                          borderBottom:
                            idx < activeFiles.length - 1
                              ? '1px solid var(--border-subtle)'
                              : 'none',
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          cursor: 'pointer',
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = 'var(--hover)';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = 'transparent';
                        }}
                      >
                        {file.status === 'A' ? (
                          <FilePlus size={13.5} style={{ color: statusCol, flexShrink: 0 }} />
                        ) : file.status === 'D' ? (
                          <FileMinus size={13.5} style={{ color: statusCol, flexShrink: 0 }} />
                        ) : (
                          <FileCode size={13.5} style={{ color: statusCol, flexShrink: 0 }} />
                        )}

                        <div
                          className="font-mono"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontSize: 12,
                          }}
                        >
                          {dir && <span style={{ color: 'var(--muted)' }}>{dir}/</span>}
                          <span style={{ color: 'var(--foreground)', fontWeight: 500 }}>{name}</span>
                        </div>

                        {file.binary ? (
                          <span
                            className="font-mono"
                            style={{ fontSize: 10.5, color: 'var(--dim)', flexShrink: 0 }}
                          >
                            {t(lang, 'changeBinaryBadge')}
                          </span>
                        ) : (
                          <span
                            className="font-mono tabular-nums"
                            style={{ fontSize: 11.5, flexShrink: 0 }}
                          >
                            <span style={{ color: 'var(--ansi2)', marginRight: 5 }}>
                              +{file.insertions}
                            </span>
                            <span style={{ color: 'var(--ansi1)' }}>-{file.deletions}</span>
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
