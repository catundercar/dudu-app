import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookMarked,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import {
  groupMemories,
  makeSideTabKey,
  type MemoryRow,
  t,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { useDocContextMenu, type DocumentIndexProps } from './useDocContextMenu';
import { resolvePmSlug } from './splitUtils';

interface DreamStatusSummary {
  running?: boolean;
  auto?: boolean;
  pending?: number;
  dirty?: number;
  candidates?: number;
  failures?: number;
  label?: string;
}

export function MemoryIndexView({ onRequestDelete }: DocumentIndexProps = {}) {
  const docMenu = useDocContextMenu();
  const { activePm, lang, ledgerTick, remoteTick, sidePanel, openDocInPanel, refreshAll } = useApp();

  const activePmKey = activePm?.name ?? '';
  const activePmKeyRef = useRef(activePmKey);
  activePmKeyRef.current = activePmKey;
  const fetchSeqRef = useRef(0);
  const dreamSeqRef = useRef(0);

  const [memoryState, setMemoryState] = useState<{ projectKey: string; data: unknown }>({
    projectKey: activePmKey,
    data: null,
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  const [foldOverrides, setFoldOverrides] = useState<Record<string, boolean>>({});
  const [projectOpen, setProjectOpen] = useState(true);
  const [personalOpen, setPersonalOpen] = useState(false);
  const [candidatesOpen, setCandidatesOpen] = useState(true);

  const [busyCandidate, setBusyCandidate] = useState<string | null>(null);

  // autoDream consolidation state
  const [dreamStatus, setDreamStatus] = useState<DreamStatusSummary | null>(null);
  const [dreamRunningAction, setDreamRunningAction] = useState(false);
  const [dreamFeedback, setDreamFeedback] = useState('');

  const rawMemory = memoryState.projectKey === activePmKey ? memoryState.data : null;

  const slug = useMemo(() => resolvePmSlug(activePm), [activePm]);
  const hasActivePm = Boolean(activePm);
  const activePmMachine = activePm?.machine ?? null;
  const currentYear = useMemo(() => String(new Date().getFullYear()), []);

  useEffect(() => {
    fetchSeqRef.current += 1;
    dreamSeqRef.current += 1;
    setMemoryState({ projectKey: activePmKey, data: null });
    setDreamStatus(null);
    setError('');
  }, [activePmKey]);

  const fetchMemories = useCallback(async () => {
    if (!hasActivePm || !slug) return;
    const targetPmKey = activePmKey;
    const reqSeq = ++fetchSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const data = await tauriBridge.pmProjectQuery('memory', [slug], activePmMachine);
      if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
      setMemoryState({ projectKey: targetPmKey, data });
    } catch (err) {
      if (reqSeq !== fetchSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqSeq === fetchSeqRef.current && activePmKeyRef.current === targetPmKey) {
        setLoading(false);
      }
    }
  }, [hasActivePm, activePmKey, activePmMachine, slug]);

  const fetchDreamStatus = useCallback(async () => {
    if (!activePm?.repo) return;
    const targetPmKey = activePmKey;
    const reqSeq = ++dreamSeqRef.current;
    try {
      const res = await tauriBridge.pmExec(
        ['dream', 'status', '--repo', activePm.repo, '--json'],
        activePm.machine,
        activePm.repo,
      );
      if (reqSeq !== dreamSeqRef.current || activePmKeyRef.current !== targetPmKey) return;
      if (res.code === 0 && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
          const runObj = parsed.run as { status?: string } | undefined;
          setDreamStatus({
            running: Boolean(parsed.running || runObj?.status === 'running'),
            auto: parsed.auto !== undefined ? Boolean(parsed.auto) : undefined,
            pending: typeof parsed.pending === 'number' ? parsed.pending : undefined,
            dirty: typeof parsed.dirty === 'number' ? parsed.dirty : undefined,
            candidates: typeof parsed.candidates === 'number' ? parsed.candidates : undefined,
            failures: typeof parsed.failures === 'number' ? parsed.failures : undefined,
          });
        } catch {
          setDreamStatus({ label: res.stdout.trim().split('\n')[0] });
        }
      }
    } catch {
      /* dream status optional */
    }
  }, [activePm?.repo, activePm?.machine, activePmKey]);

  const activeRemoteTick = activePmMachine ? remoteTick : 0;

  useEffect(() => {
    void fetchMemories();
    void fetchDreamStatus();
  }, [fetchMemories, fetchDreamStatus, ledgerTick, activeRemoteTick]);

  const grouped = useMemo(
    () =>
      groupMemories(rawMemory, {
        foldOverrides,
        projectOpen,
        personalOpen,
        candidatesOpen,
        lang,
        currentYear,
      }),
    [rawMemory, foldOverrides, projectOpen, personalOpen, candidatesOpen, lang, currentYear],
  );

  const qLow = query.trim().toLowerCase();

  const filterRow = useCallback(
    (row: MemoryRow): boolean => {
      if (!qLow) return true;
      const hay = `${row.title} ${row.desc} ${row.typeLabel} ${row.topicLabel}`.toLowerCase();
      return qLow.split(/\s+/).every((tok) => hay.includes(tok));
    },
    [qLow],
  );

  const openTabKeys = useMemo(
    () => new Set(sidePanel.tabs.map((tb) => tb.key)),
    [sidePanel.tabs],
  );

  const handleNewMemory = useCallback(() => {
    openDocInPanel({
      kind: 'memory',
      id: 'memory/new-memory.md',
      title: lang === 'zh' ? '新建记忆' : 'New memory',
      pinned: true,
      payload: {
        root: 'memory',
        path: 'new-memory.md',
        writable: true,
        isNew: true,
        mode: 'edit',
      },
    });
  }, [lang, openDocInPanel]);

  const handleCandidateAction = useCallback(
    async (cand: Record<string, unknown>, drop: boolean) => {
      if (!activePm?.repo) return;
      const worker = String(cand.worker || '').trim();
      const name = String(cand.name || cand.id || '').trim();
      const ref = worker && !name.includes('/') ? `${worker}/${name}` : name;
      if (!ref) return;

      setBusyCandidate(`${drop ? 'drop' : 'adopt'}:${ref}`);
      try {
        const args = ['adopt', '--repo', activePm.repo];
        if (drop) args.push('--drop');
        args.push('--', ref);
        const res = await tauriBridge.pmExec(args, activePm.machine, activePm.repo);
        if (res.code !== 0) {
          setError((res.stderr || res.stdout || `Candidate action failed`).trim());
        } else {
          await fetchMemories();
          await refreshAll();
        }
      } finally {
        setBusyCandidate(null);
      }
    },
    [activePm, fetchMemories, refreshAll],
  );

  const handleRunDream = useCallback(async () => {
    if (!activePm?.repo || dreamRunningAction) return;
    setDreamRunningAction(true);
    setDreamFeedback('');
    try {
      const res = await tauriBridge.pmExec(
        ['dream', 'run', '--repo', activePm.repo],
        activePm.machine,
        activePm.repo,
      );
      const msg = (res.stdout || res.stderr || '').trim().split('\n')[0];
      setDreamFeedback(msg || (res.code === 0 ? 'autoDream started' : `Exit ${res.code}`));
      await fetchDreamStatus();
      await fetchMemories();
    } catch (err) {
      setDreamFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setDreamRunningAction(false);
    }
  }, [activePm, dreamRunningAction, fetchDreamStatus, fetchMemories]);

  const renderMemoryRow = (row: MemoryRow) => {
    const tabKey = makeSideTabKey('memory', `${row.root}/${row.path}`);
    const isOpen = openTabKeys.has(tabKey);
    const open = () => openDocInPanel({
      kind: 'memory', id: `${row.root}/${row.path}`, title: row.title, pinned: true,
      payload: { root: row.root, path: row.path, writable: row.writable },
    });
    const requestDelete = row.writable && onRequestDelete && !sidePanel.tabs.some(tab => tab.key === tabKey && tab.dirty)
      ? () => { onRequestDelete(tabKey); open(); } : undefined;
    return (
      <div
        key={row.key}
        onClick={open}
        onContextMenu={e => docMenu(e, row, open, requestDelete)}
        className="transition-craft"
        style={{
          padding: '6px 8px',
          borderRadius: 'var(--radius-lg)',
          display: 'flex',
          alignItems: 'flex-start',
          gap: 8,
          cursor: 'pointer',
          opacity: row.dimmed ? 0.78 : 1,
          backgroundColor: isOpen ? 'var(--selected)' : 'transparent',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.backgroundColor = 'var(--hover)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.backgroundColor = isOpen ? 'var(--selected)' : 'transparent';
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                padding: '0.5px 5px',
                borderRadius: 'var(--radius-xs)',
                fontSize: 10.5,
                fontWeight: 600,
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                color: row.type === 'pitfall' ? 'var(--ansi3)' : 'var(--accent)',
                flexShrink: 0,
              }}
            >
              {row.typeLabel}
            </span>
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                fontSize: 12.5,
                fontWeight: 500,
                color: 'var(--foreground)',
              }}
            >
              {row.title}
            </span>
            {row.modified && (
              <span className="tabular-nums" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                {row.modified}
              </span>
            )}
          </div>
          {row.desc && (
            <div
              style={{
                marginTop: 2,
                fontSize: 11.5,
                color: 'var(--muted)',
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              }}
            >
              {row.desc}
            </div>
          )}
        </div>

        {row.writable && (
          <button
            type="button"
            disabled={!requestDelete}
            onClick={e => { e.stopPropagation(); requestDelete?.(); }}
            title={lang === 'zh' ? '删除记忆（可从历史恢复）' : 'Forget memory'}
            style={{
              width: 22,
              height: 22,
              borderRadius: 'var(--radius-sm)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--dim)',
              flexShrink: 0,
            }}
          >
            <Trash2 size={11.5} />
          </button>
        )}
      </div>
    );
  };

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Search + New Memory Toolbar */}
      <div style={{ padding: '8px 10px 6px', display: 'flex', alignItems: 'center', gap: 6 }}>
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
            placeholder={lang === 'zh' ? '搜索项目与个人记忆…' : 'Search project & personal memory…'}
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
          onClick={handleNewMemory}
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
          <span>{lang === 'zh' ? '新建' : 'New'}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            void fetchMemories();
            void fetchDreamStatus();
          }}
          style={{
            width: 30,
            height: 30,
            borderRadius: 'var(--radius-md)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--muted)',
          }}
        >
          <RefreshCw size={13} className={loading ? 'spinner' : ''} />
        </button>
      </div>

      {/* Scrollable Body */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '4px 10px 18px',
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        {/* Quick-Open Cards: MEMORY.md & decisions.md */}
        {!qLow && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <button
              type="button"
              onClick={() =>
                openDocInPanel({
                  kind: 'memory',
                  id: 'memory/MEMORY.md',
                  title: 'MEMORY.md',
                  pinned: true,
                  payload: { root: 'memory', path: 'MEMORY.md', writable: false },
                })
              }
              className="transition-craft"
              style={{
                padding: '8px 10px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                textAlign: 'left',
              }}
            >
              <Brain size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <div className="font-mono" style={{ fontSize: 11.5, fontWeight: 600 }}>
                  MEMORY.md
                </div>
                <div style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                  {t(lang, 'kindMemoryIndex')}
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={() =>
                openDocInPanel({
                  kind: 'doc',
                  id: 'docs/decisions.md',
                  title: 'decisions.md',
                  pinned: true,
                  payload: { root: 'docs', path: 'decisions.md', writable: true },
                })
              }
              className="transition-craft"
              style={{
                padding: '8px 10px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                textAlign: 'left',
              }}
            >
              <BookMarked size={14} style={{ color: 'var(--ansi5)', flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <div className="font-mono" style={{ fontSize: 11.5, fontWeight: 600 }}>
                  decisions.md
                </div>
                <div style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                  {t(lang, 'kindDecisions')}
                </div>
              </div>
            </button>
          </div>
        )}

        {/* autoDream Consolidation Status & Run Button */}
        {!qLow && activePm?.repo && (
          <div
            style={{
              padding: '8px 10px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--surface) 75%, transparent)',
              border: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 5,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <Sparkles
                  size={13}
                  style={{
                    color: dreamStatus?.running ? 'var(--working)' : 'var(--ansi5)',
                    flexShrink: 0,
                  }}
                />
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--foreground)' }}>
                  autoDream
                </span>
                <span style={{ fontSize: 11, color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {dreamStatus?.running
                    ? lang === 'zh'
                      ? '整理运行中…'
                      : 'Consolidating…'
                    : dreamStatus?.pending !== undefined
                      ? lang === 'zh'
                        ? `待整理 ${dreamStatus.pending}`
                        : `${dreamStatus.pending} pending`
                      : dreamStatus?.label || (lang === 'zh' ? '记忆归纳整理' : 'Memory consolidation')}
                </span>
              </div>

              <button
                type="button"
                disabled={dreamRunningAction || dreamStatus?.running}
                onClick={() => void handleRunDream()}
                style={{
                  height: 24,
                  padding: '0 8px',
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--raised)',
                  border: '1px solid var(--border)',
                  fontSize: 11,
                  fontWeight: 500,
                  color: 'var(--foreground)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  flexShrink: 0,
                }}
              >
                {(dreamRunningAction || dreamStatus?.running) && (
                  <Loader2 size={11} className="spinner" />
                )}
                <span>{lang === 'zh' ? '立即整理' : 'Run Dream'}</span>
              </button>
            </div>
            {dreamFeedback && (
              <div style={{ fontSize: 11, color: 'var(--muted)' }}>{dreamFeedback}</div>
            )}
          </div>
        )}

        {error && (
          <div style={{ fontSize: 11.5, color: 'var(--ansi1)', padding: '2px 4px' }}>{error}</div>
        )}

        {/* Candidate Memories (Adopt / Forget) */}
        {grouped.candidates.count > 0 && (
          <section
            style={{
              padding: '8px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--ansi3) 8%, var(--surface))',
              border: '1px solid color-mix(in srgb, var(--ansi3) 26%, transparent)',
            }}
          >
            <button
              type="button"
              onClick={() => setCandidatesOpen((prev) => !prev)}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 11.5,
                fontWeight: 600,
                color: 'var(--ansi3)',
              }}
            >
              {candidatesOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{grouped.candidates.title}</span>
              <span className="tabular-nums" style={{ marginLeft: 'auto' }}>
                {grouped.candidates.count}
              </span>
            </button>

            {candidatesOpen && (
              <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {grouped.candidates.rows.map((cand, idx) => {
                  const name = String(cand.name || cand.id || `candidate-${idx}`);
                  const worker = String(cand.worker || '');
                  const desc = String(cand.description || cand.text || '');
                  const ref = worker && !name.includes('/') ? `${worker}/${name}` : name;
                  return (
                    <div
                      key={`${ref}:${idx}`}
                      style={{
                        padding: '8px 10px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--background)',
                        border: '1px solid var(--border-subtle)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--foreground)', flex: 1 }}>
                          {name}
                        </span>
                        {worker && (
                          <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>
                            {worker}
                          </span>
                        )}
                      </div>
                      {desc && (
                        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{desc}</div>
                      )}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          disabled={busyCandidate !== null}
                          onClick={() => void handleCandidateAction(cand, false)}
                          style={{
                            height: 24,
                            padding: '0 8px',
                            borderRadius: 'var(--radius-sm)',
                            backgroundColor: 'var(--selected)',
                            color: 'var(--accent)',
                            fontSize: 11.5,
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          {busyCandidate === `adopt:${ref}` ? (
                            <Loader2 size={11} className="spinner" />
                          ) : (
                            <Check size={11.5} />
                          )}
                          <span>{lang === 'zh' ? '收编' : 'Adopt'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={busyCandidate !== null}
                          onClick={() => void handleCandidateAction(cand, true)}
                          style={{
                            height: 24,
                            padding: '0 8px',
                            borderRadius: 'var(--radius-sm)',
                            backgroundColor: 'var(--surface)',
                            color: 'var(--muted)',
                            fontSize: 11.5,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          {busyCandidate === `drop:${ref}` ? (
                            <Loader2 size={11} className="spinner" />
                          ) : (
                            <Trash2 size={11.5} />
                          )}
                          <span>{lang === 'zh' ? '删除' : 'Forget'}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Project Memories Grouped by Topic */}
        <section>
          <button
            type="button"
            onClick={() => setProjectOpen((prev) => !prev)}
            style={{
              width: '100%',
              padding: '2px 4px 4px',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 11.5,
              fontWeight: 600,
              color: 'var(--muted)',
            }}
          >
            {projectOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{grouped.project.title}</span>
            <span className="tabular-nums" style={{ marginLeft: 'auto', color: 'var(--dim)' }}>
              {grouped.project.count}
            </span>
          </button>

          {projectOpen && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
              {[...grouped.project.primaryTopics, ...grouped.project.foldedTopics].map((topic) => {
                const rows = topic.rows.filter(filterRow);
                if (!rows.length) return null;
                const isOpen = qLow ? true : topic.open;
                return (
                  <div key={topic.key}>
                    <button
                      type="button"
                      onClick={() =>
                        setFoldOverrides((prev) => ({
                          ...prev,
                          [topic.key]: !topic.open,
                        }))
                      }
                      style={{
                        width: '100%',
                        padding: '3px 8px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        fontSize: 11,
                        fontWeight: 600,
                        color: topic.dimmed ? 'var(--dim)' : 'var(--muted)',
                      }}
                    >
                      {isOpen ? <ChevronDown size={11.5} /> : <ChevronRight size={11.5} />}
                      <span>{topic.title}</span>
                      <span className="tabular-nums" style={{ marginLeft: 'auto', color: 'var(--dim)' }}>
                        {rows.length}
                      </span>
                    </button>
                    {isOpen && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        {rows.map(renderMemoryRow)}
                      </div>
                    )}
                  </div>
                );
              })}

              {grouped.project.count === 0 && !loading && (
                <div style={{ padding: '12px 8px', fontSize: 12, color: 'var(--dim)' }}>
                  {lang === 'zh' ? '暂无项目记忆条目' : 'No project memories saved yet.'}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Personal Memories */}
        <section>
          <button
            type="button"
            onClick={() => setPersonalOpen((prev) => !prev)}
            style={{
              width: '100%',
              padding: '2px 4px 4px',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              fontSize: 11.5,
              fontWeight: 600,
              color: 'var(--muted)',
            }}
          >
            {personalOpen || Boolean(qLow) ? (
              <ChevronDown size={13} />
            ) : (
              <ChevronRight size={13} />
            )}
            <span>{grouped.personal.title}</span>
            <span className="tabular-nums" style={{ marginLeft: 'auto', color: 'var(--dim)' }}>
              {grouped.personal.count}
            </span>
          </button>

          {(personalOpen || Boolean(qLow)) && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
              {grouped.personal.rows.filter(filterRow).map(renderMemoryRow)}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
