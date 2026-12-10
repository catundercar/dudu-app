import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowLeft, ChevronDown, ChevronRight, GitBranch, RefreshCw } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import {
  joinTaskPatchLines, normalizeTaskPage, taskPageArgs, taskPageKey, type ChangeScope,
  type TaskDiffTarget, type TaskFilePart, type TaskFileRow, type TaskFilesPage,
  type TaskPageSelector, type TaskPatchPage, type TaskRepoCard, type TaskSummaryPage,
} from '../../domain/changeDiff';
import { useApp } from '../../state/AppContext';
import './taskDiff.css';

type Page = TaskSummaryPage | TaskFilesPage | TaskPatchPage;
type ReadPage = (selector: TaskPageSelector) => Promise<Page>;
type BrowserProps = TaskDiffTarget & {
  mobile?: boolean;
  backRef?: RefObject<(() => boolean) | null>;
  children: ReactNode;
};
type PatchSelection = { file: TaskFileRow; part: TaskFilePart };
const labels: Record<string, [string, string]> = {
  committed: ['已提交', 'Committed'], working: ['工作区', 'Working tree'],
  untracked: ['未跟踪新文件', 'Untracked files'], staged: ['已暂存', 'Staged'],
  unstaged: ['未暂存', 'Unstaged'], empty: ['空文件', 'Empty file'],
  binary: ['二进制文件', 'Binary file'], too_large: ['文件过大', 'File too large'],
  special_file: ['特殊文件', 'Special file'], unmerged: ['存在合并冲突', 'Unmerged file'],
  no_evidence: ['缺少任务触达记录', 'No recorded file activity'],
  unavailable: ['仓库不可用', 'Repository unavailable'],
  write: ['写入', 'Write'], edit: ['编辑', 'Edit'], read: ['仅读取', 'Read only'],
  observed: ['行归属未确认', 'Line ownership unconfirmed'],
  metadata_only: ['仅元数据', 'Metadata only'], partial: ['部分可用', 'Partial results'],
  discovery_limit: ['已达到仓库探测上限', 'Repository discovery limit reached'],
  index_limit: ['已达到文件索引上限', 'File index limit reached'],
  worktree_missing: ['工作树已不存在', 'Worktree missing'],
  worktree_replaced: ['工作树已替换', 'Worktree replaced'],
  worktree_unverified: ['工作树身份未经验证', 'Unverified worktree'],
  invalid_base: ['无效的对比基线', 'Invalid base revision'],
  missing_base: ['缺少对比基线', 'Missing base revision'],
  branch_changed: ['分支已变更', 'Branch changed'],
  git_unavailable: ['无法读取 Git 仓库', 'Git repository unavailable'],
  evidence_partial: ['触达记录不完整', 'File activity partially available'],
  earlier_epoch: ['来自较早的任务记录', 'From an earlier task run'],
  node_collection_unsupported: ['此节点暂不支持采集', 'Collection unavailable on this node'],
};
const label = (zh: boolean, code: string) => labels[code]?.[zh ? 0 : 1] ?? code;
const scopes: ChangeScope[] = ['committed', 'working', 'untracked'];

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function readPage(target: TaskDiffTarget, selector: TaskPageSelector) {
  const raw = await tauriBridge.pmProjectQuery('change', taskPageArgs(target, selector), target.machine ?? null);
  return normalizeTaskPage(raw, target, selector);
}

interface Pages { pages: Page[]; loading: boolean; error: string; listeners: Set<() => void> }
type PageCache = Map<string, Pages>;

// The cache lives for one snapshot. A late response only updates its original selection.
function usePages<T extends Page>(target: TaskDiffTarget, cache: PageCache, read: ReadPage, selector: TaskPageSelector, first?: T) {
  const key = taskPageKey(target, selector);
  const [, redraw] = useReducer(n => n + 1, 0);
  if (!cache.has(key)) cache.set(key, { pages: first ? [first] : [], loading: false, error: '', listeners: new Set() });
  const entry = cache.get(key)!;
  useEffect(() => {
    entry.listeners.add(redraw);
    return () => { entry.listeners.delete(redraw); };
  }, [entry]);
  const cursor = entry.pages.at(-1)?.next_cursor;
  async function load() {
    const next = entry.pages.at(-1)?.next_cursor;
    if (entry.loading || next === null) return;
    entry.loading = true;
    entry.error = '';
    redraw();
    try {
      const page = await read({ ...selector, cursor: next ?? undefined });
      if (page.next_cursor && entry.pages.some(p => p.next_cursor === page.next_cursor)) {
        throw new Error('invalid_diff_response');
      }
      entry.pages = [...entry.pages, page];
    } catch (err) {
      entry.error = errorText(err);
    } finally {
      entry.loading = false;
      entry.listeners.forEach(notify => notify());
    }
  }
  useEffect(() => {
    if (!entry.pages.length && !entry.error) void load();
  }, [entry]);
  return { pages: entry.pages as T[], loading: entry.loading, error: entry.error, more: Boolean(cursor), load };
}

function PageControls({ page, zh, refresh }: {
  page: ReturnType<typeof usePages>; zh: boolean; refresh: () => void;
}) {
  const stale = ['stale_snapshot', 'expired'].includes(page.error);
  if (stale) return <div className="td-notice" role="status">
    {zh ? '快照已失效，请刷新后继续查看。' : 'This snapshot has changed. Refresh to continue.'}
    <button onClick={refresh}>{zh ? '刷新快照' : 'Refresh snapshot'}</button>
  </div>;
  return <>
    {page.error && <span role="alert">{page.error}</span>}
    {(page.more || page.loading || page.error) && <button className="td-more" disabled={page.loading} onClick={page.load}>
      {page.loading ? (zh ? '加载中…' : 'Loading…') : page.error ? (zh ? '重试' : 'Retry') : (zh ? '加载更多' : 'Load more')}
    </button>}
  </>;
}

interface ContentProps {
  target: TaskDiffTarget; cache: PageCache; read: ReadPage; selector: TaskPageSelector; zh: boolean; refresh: () => void;
}
function Patch({ target, cache, read, selector, zh, refresh, selection, mobile }: ContentProps & { mobile?: boolean; selection: PatchSelection }) {
  const [wrap, setWrap] = useState(false);
  const page = usePages<TaskPatchPage>(target, cache, read, selector);
  const lines = useMemo(() => joinTaskPatchLines(page.pages), [page.pages]);
  const last = page.pages.at(-1);
  return <section className="td-patch" aria-label={selection.file.path}>
    <h3>{selection.file.path}</h3>
    <div className="td-patch-meta">
      <span>{label(zh, selection.part.stage)}</span>
      {mobile && lines.length > 0 && (
        <button
          type="button"
          className="td-wrap-btn"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
        >
          {zh ? '自动折行' : 'Wrap lines'}
        </button>
      )}
    </div>
    {selection.file.attribution === 'observed' && <p className="td-notice">{label(zh, 'observed')}</p>}
    {lines.length > 0 && <div data-wrap={wrap || undefined} className="td-code" data-horizontal-scroll="true">
      {lines.map((line, i) => <div className="td-line" data-kind={line.kind} key={i}>
        <span>{line.old_line}</span><span>{line.new_line}</span>
        <code>{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}{line.text}</code>
      </div>)}
    </div>}
    {last?.reason && last.reason !== 'patch_budget' && <p>{label(zh, last.reason)}</p>}
    {last && !last.reason && !lines.length && <p>{label(zh, 'empty')}</p>}
    {last?.truncated && <p>{zh ? '补丁达到大小上限，仅显示部分内容。' : 'Patch size limit reached. Showing partial content.'}</p>}
    {(last?.truncated_lines || lines.at(-1)?.continued) && <p>{zh ? '长行尚未完整显示。' : 'Long line shown in part.'}</p>}
    {lines.at(-1)?.eol === 'none' && <small>{zh ? '末行无换行符' : 'No newline at end of file'}</small>}
    <PageControls page={page} zh={zh} refresh={refresh} />
  </section>;
}

function RepoFiles({ target, cache, read, selector, zh, refresh, selectPart, selectCommit }: ContentProps & {
  selectPart: (selection: PatchSelection) => void; selectCommit: (oid: string) => void;
}) {
  const page = usePages<TaskFilesPage>(target, cache, read, selector);
  const files = page.pages.flatMap(p => p.files ?? []);
  const commits = page.pages.flatMap(p => p.commits ?? []);
  return <div className="td-files">
    {selector.list ? commits.map(c => <button key={c.oid} onClick={() => selectCommit(c.oid)}>{c.oid}</button>)
      : scopes.map(scope => {
        const rows = files.filter(f => f.scope === scope);
        return rows.length > 0 && <section key={scope}>
          <h3>{label(zh, scope)}</h3>
          {rows.map(row => <div className="td-file" key={row.path_key}>
            {row.parts.map(part => {
              const available = part.preview === 'text';
              return <button key={part.file_id} data-file-id={part.file_id} disabled={!available} onClick={() => selectPart({ file: row, part })}>
                <span className="td-path">{row.old_path && row.old_path + ' → '}{row.path}</span>
                <small>{scope === 'working' ? label(zh, part.stage) : row.status}</small>
                {row.attribution === 'observed' && <small>{label(zh, 'observed')}</small>}
                {!available && <small>{label(zh, part.preview)}</small>}
              </button>;
            })}
          </div>)}
        </section>;
      })}
    {page.pages.length > 0 && !files.length && !commits.length && <p>{selector.list
      ? (zh ? '没有已验证的提交' : 'No verified commits') : (zh ? '没有文件改动' : 'No changed files')}</p>}
    {page.pages.some(p => p.truncated) && <p>{zh ? '文件索引达到上限，当前清单不完整。' : 'File index limit reached. Showing partial results.'}</p>}
    <PageControls page={page} zh={zh} refresh={refresh} />
  </div>;
}

function Touched({ target, cache, read, selector, zh, refresh, summary }: ContentProps & { summary: TaskSummaryPage }) {
  const page = usePages(target, cache, read, selector, summary);
  return <section><h3>{zh ? '普通目录触达文件清单' : 'Files touched outside Git'}</h3>
    {page.pages.flatMap(p => p.touched).map((f, i) => <div className="td-touched" key={i}>
      <span>{f.path}</span><small>{label(zh, f.operation)} · {label(zh, f.availability)}</small>
    </div>)}
    <PageControls page={page} zh={zh} refresh={refresh} />
  </section>;
}

function RepoHeading({ card, zh }: { card: TaskRepoCard; zh: boolean }) {
  return <span className="td-card-title">
    <strong>{card.alias}</strong>
    <span><GitBranch size={13} /> {card.branch || card.head?.slice(0, 8) || (card.state === 'unavailable' ? '—' : zh ? '尚无提交' : 'No commits')}</span>
    <span>{card.files ?? '—'} {zh ? '个文件' : 'files'} · <b>+{card.plus ?? '—'}</b> / −{card.minus ?? '—'}
      {card.stats_complete === false && (zh ? '（统计不完整）' : ' (partial stats)')}</span>
    <span>{card.unconfirmed ?? (card.state === 'unavailable' ? '—' : 0)} {zh ? '项未确认' : 'unconfirmed'}</span>
    {card.ownership === 'shared' && <span>{zh ? '共享仓库' : 'Shared repository'}</span>}
    {card.state === 'detected_only' && <span>{zh ? '仅探测到' : 'Detected only'}</span>}
    {['partial', 'unavailable'].includes(card.state) && <span>{label(zh, card.state)}</span>}
  </span>;
}

function Snapshot({ target, summary, read, refresh, zh, backRef, mobile, activeRepo, setRepo }: {
  target: TaskDiffTarget; summary: TaskSummaryPage; read: ReadPage; mobile?: boolean; refresh: () => void; zh: boolean;
  backRef?: BrowserProps['backRef']; activeRepo: string; setRepo: (id: string) => void;
}) {
  const cache = useMemo<PageCache>(() => new Map(), [summary.snapshot]);
  const [selection, setSelection] = useState<PatchSelection | null>(null);
  const [list, setList] = useState(false);
  const [commit, setCommit] = useState('');
  const [observed, setObserved] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const restoreFile = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (selection || !restoreFile.current) return;
    const file = Array.from(content.current?.querySelectorAll<HTMLButtonElement>('[data-file-id]') ?? [])
      .find(button => button.dataset.fileId === restoreFile.current);
    restoreFile.current = null;
    file?.focus();
  }, [selection]);
  function openRepo(id: string) {
    setSelection(null); setCommit(''); setList(false); setObserved(false); setRepo(id);
  }
  const back = () => {
    if (selection) {
      if (!mobile) restoreFile.current = selection.part.file_id;
      setSelection(null);
    } else if (commit) setCommit('');
    else if (list) setList(false);
    else if (activeRepo) openRepo('');
    else return false;
    return true;
  };
  useLayoutEffect(() => {
    if (!backRef) return;
    backRef.current = activeRepo ? back : null;
    return () => { backRef.current = null; };
  });
  const common = { target, cache, read, zh, refresh };
  const card = summary.repos.find(r => r.repo_id === activeRepo);
  const selector: TaskPageSelector = { view: 'files', snapshot: summary.snapshot, repo_id: activeRepo,
    attribution: observed ? 'observed' : undefined, commit: commit || undefined };
  return <div ref={content} className="td-content" onKeyDown={e => {
    if (e.key === 'Escape' && back()) { e.preventDefault(); e.stopPropagation(); }
  }}>
    {summary.repos.length > 1 && <nav className="td-switch" data-horizontal-scroll="true" aria-label={zh ? '仓库' : 'Repositories'}>
      <button aria-pressed={!activeRepo} onClick={() => openRepo('')}>{zh ? '全部仓库' : 'All repositories'}</button>
      {summary.repos.map(r => <button key={r.repo_id} aria-pressed={r.repo_id === activeRepo} disabled={r.state === 'unavailable'}
        onClick={() => openRepo(r.repo_id)}>{r.alias}</button>)}
    </nav>}
    {summary.repos.filter(r => !card || r === card).map(r => <section className="td-card" key={r.repo_id}>
      <button className="td-card-button" aria-expanded={r === card} disabled={r.state === 'unavailable'}
        onClick={() => openRepo(r === card ? '' : r.repo_id)}>
        {r === card ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
        <RepoHeading card={r} zh={zh}/>
      </button>
      {r === card && <>
        <div className="td-tools">
          <button ref={backButton} onClick={back} aria-label={zh ? '返回上一级' : 'Go back'}><ArrowLeft size={16}/></button>
          {!selection && <>
            {scopes.map(s => <small key={s}>{label(zh, s)} {r.counts[s] ?? '—'}</small>)}
            <button aria-pressed={list} onClick={() => { setList(!list); setCommit(''); }}>{zh ? '提交记录' : 'Commit history'}</button>
          </>}
        </div>
        {r.ownership === 'shared' && !selection && <div className="td-notice">
          {zh ? '共享工作区中的改动可能来自其他任务。' : 'Changes in this shared worktree may belong to other tasks.'}
          <button aria-pressed={observed} onClick={() => setObserved(!observed)}>
            {observed ? (zh ? '仅看任务改动' : 'Show task changes') : (zh ? '查看共享现状' : 'Inspect shared changes')}
          </button>
        </div>}
        {commit && <small>{commit}</small>}
        {selection ? <Patch {...common} mobile={mobile} selection={selection}
          selector={{ ...selector, view: 'patch', file_id: selection.part.file_id, stage: selection.part.stage }}/>
          : (r.state !== 'detected_only' || observed) && <RepoFiles {...common}
            selector={{ ...selector, list: list && !commit ? 'commits' : undefined }}
            selectCommit={setCommit} selectPart={part => {
              if (!mobile) backButton.current?.focus();
              setSelection(part);
            }}/>}
      </>}
    </section>)}
    {summary.warnings.filter(w => !card || !w.repo_id || w.repo_id === activeRepo).map((w, i) =>
      <p className="td-notice" key={i}>{summary.repos.find(r => r.repo_id === w.repo_id)?.alias} {label(zh, w.code)}</p>)}
    {!card && (summary.touched.length > 0 || summary.next_cursor) && <Touched {...common} summary={summary}
      selector={{ view: 'summary', snapshot: summary.snapshot }}/>}
    {!summary.repos.length && !summary.touched.length && <p>{zh ? '未找到已绑定的仓库或文件记录' : 'No recorded repositories or files'}</p>}
  </div>;
}

export function TaskDiffBrowser(props: BrowserProps) {
  return <TaskDiffSession key={JSON.stringify([props.machine, props.slug, props.sourceTaskId])} {...props}/>;
}

function TaskDiffSession({ slug, sourceTaskId, machine, children, mobile, backRef }: BrowserProps) {
  const { lang, ledgerTick, remoteTick } = useApp();
  const zh = lang === 'zh';
  const target = useMemo(() => ({ slug, sourceTaskId, machine }), [slug, sourceTaskId, machine]);
  const [summary, setSummary] = useState<TaskSummaryPage | null>(null);
  const [legacy, setLegacy] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [activeRepo, setRepo] = useState('');
  const [reload, refresh] = useReducer(n => n + 1, 0);
  const tick = JSON.stringify([ledgerTick, machine ? remoteTick : null]);
  const [readTick, setReadTick] = useState(tick);
  const latestTick = useRef(tick);
  latestTick.current = tick;
  // Revocation invalidates reads already in flight, including a concurrent summary refresh.
  const accessVersion = useRef(0);
  const read = useCallback<ReadPage>(async selector => {
    const version = accessVersion.current;
    try {
      const page = await readPage(target, selector);
      if (version !== accessVersion.current) throw new Error('forbidden');
      return page;
    } catch (err) {
      if (version !== accessVersion.current) throw new Error('forbidden');
      if (errorText(err) === 'forbidden' || (err instanceof Error && 'status' in err && err.status === 403)) {
        accessVersion.current++;
        setSummary(null);
        setRepo('');
        setLoading(false);
        setError('forbidden');
        throw new Error('forbidden');
      }
      throw err;
    }
  }, [target]);
  useEffect(() => {
    if (!sourceTaskId || !slug) return;
    let cancelled = false;
    setLoading(true);
    const started = latestTick.current;
    void read({ view: 'summary' }).then(raw => {
      if (cancelled) return;
      const next = raw as TaskSummaryPage;
      setSummary(next);
      setRepo(old => next.repos.some(r => r.repo_id === old && r.state !== 'unavailable') ? old : '');
      setReadTick(started);
      setError('');
    }).catch(err => {
      if (cancelled) return;
      const message = errorText(err);
      if (message === 'unsupported_diff_format' || /(?:^|\n)[^\n]*unrecognized arguments: --format task-diff-v1(?: |$)/.test(message)
          || message.includes("argument --format: invalid choice: 'task-diff-v1'")) setLegacy(true);
      else setError(message);
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [read, reload]);
  useEffect(() => {
    if (!summary || activeRepo || legacy || loading || error || readTick === tick) return;
    const timer = window.setTimeout(refresh, 400);
    return () => window.clearTimeout(timer);
  }, [summary, activeRepo, legacy, loading, error, readTick, tick]);
  if (legacy) return children;
  return <div className={'task-diff' + (mobile ? ' td-mobile' : '')}>
    <header><strong>{zh ? '任务改动' : 'Task changes'}</strong>
      {summary?.collected_at && <time>{new Date(summary.collected_at * 1000).toLocaleTimeString()}</time>}
      {activeRepo && tick !== readTick && <small>{zh ? '有更新' : 'Updates available'}</small>}
      <button disabled={loading} onClick={refresh} aria-label={zh ? '刷新' : 'Refresh'}><RefreshCw size={15}/></button>
    </header>
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">{zh ? '正在读取改动…' : 'Loading changes…'}</p>}
    {summary && <Snapshot key={summary.snapshot} target={target} summary={summary} read={read} mobile={mobile} refresh={refresh}
      zh={zh} backRef={backRef} activeRepo={activeRepo} setRepo={setRepo}/>}
  </div>;
}
