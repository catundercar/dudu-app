import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeDiffView } from '../../split/ChangeDiffView';
import { MobileDiffView } from '../../mobile/MobileDiffView';
import tauriBridge from '../../../bridge/tauri';

vi.mock('../../../state/AppContext', () => ({
  useApp: () => ({ lang: 'zh', ledgerTick: 0, remoteTick: 0 }),
}));

const props = { slug: 'project-a', sourceTaskId: 'task-a', machine: 'remote-a' };
const env = { schema: 'task-diff/v1', project: props.slug, task: props.sourceTaskId,
  snapshot: 'snapshot-a', state: 'ok', next_cursor: null };
const card = (id: string, shared = false) => ({
  repo_id: id, alias: id, branch: 'branch-a', files: shared ? 0 : 2,
  plus: shared ? 0 : 2, minus: shared ? 0 : 1, unconfirmed: 0,
  counts: { committed: shared ? 0 : 1, working: shared ? 0 : 1, untracked: shared ? 0 : 1 }, stats_complete: shared,
  ownership: shared ? 'shared' : 'exclusive', state: shared ? 'detected_only' : 'ok',
});
const summary = { ...env, view: 'summary', repos: [card('repo-a'), card('repo-b', true)], touched: [], warnings: [] };
function flag(args: string[], name: string) {
  return args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
}
function answer(args: string[]) {
  const view = flag(args, '--view');
  const scope = flag(args, '--commit') ? 'committed' : flag(args, '--cursor') ? 'untracked' : 'working';
  const repo_id = flag(args, '--repo-id');
  const stage = flag(args, '--stage');
  const file_id = flag(args, '--file-id');
  const envelope = { ...env, view, repo_id };
  if (view === 'summary') return summary;
  if (repo_id === 'repo-b' && flag(args, '--attribution') !== 'observed') {
    if (view === 'files') return { ...envelope, files: [] };
    throw new Error('not_found');
  }
  if (view === 'files') {
    if (flag(args, '--list')) return { ...envelope, commits: [{ oid: 'commit-a' }] };
    const scopes = scope === 'working' ? ['committed', 'working'] : [scope];
    return { ...envelope, next_cursor: scope === 'working' ? 'cursor-files' : null,
      files: scopes.map(scope => ({
        path_key: scope === 'untracked' ? 'path-new' : 'path-a',
        path: scope === 'untracked' ? 'new.txt' : 'a.txt',
        scope, status: scope === 'untracked' ? '??' : scope === 'working' ? 'MM' : 'M',
        attribution: repo_id === 'repo-b' ? 'observed' : 'task',
        parts: (scope === 'working' ? ['staged', 'unstaged'] : [scope]).map(stage =>
          ({ file_id: 'file-' + stage, stage, preview: 'text' })),
      })) };
  }
  if (view !== 'patch') throw new Error('unexpected query');
  const continued = stage === 'untracked' && !flag(args, '--cursor');
  return { ...envelope, file_id, stage, next_cursor: continued ? 'cursor-patch' : null,
    lines: [{ kind: 'add', new_line: 1, text: flag(args, '--cursor') ? '-end' : repo_id + '/' + stage,
      part_index: flag(args, '--cursor') ? 1 : 0, continued, eol: continued ? undefined : 'none' }] };
}

describe.each([['desktop', ChangeDiffView], ['mobile', MobileDiffView]] as const)('%s task diff', (platform, Viewer) => {
  let container: HTMLDivElement;
  let root: Root;
  const spyQuery = () => vi.spyOn(tauriBridge, 'pmProjectQuery');
  let query: ReturnType<typeof spyQuery>;
  async function render() {
    await act(async () => root.render(<Viewer {...props}/>));
  }
  const output = () => container.textContent ?? '';
  const button = (text: string) => [...container.querySelectorAll('button')]
    .find(b => b.textContent?.includes(text) || b.getAttribute('aria-label') === text)!;
  async function click(text: string) {
    const el = button(text);
    expect(el, text).toBeTruthy();
    await act(async () => { el.focus(); el.click(); });
  }
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    query = spyQuery().mockImplementation(async (_sub, args = [], machine) => {
      expect(machine).toBe(props.machine);
      return answer(args);
    });
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('isolates repository, stage and cursor pages and previews untracked text', async () => {
    await render();
    expect(query).toHaveBeenCalledTimes(1);
    expect(output()).toContain('共享仓库');
    expect(output()).toContain('仅探测到');
    await click('repo-a');
    await click('已暂存');
    expect(output()).toContain('repo-a/staged');
    await click('返回上一级');
    await click('未暂存');
    expect(output()).toContain('repo-a/unstaged');
    expect(output()).not.toContain('repo-a/staged');
    await click('返回上一级');
    await click('加载更多');
    await click('new.txt??');
    expect(output()).toContain('repo-a/untracked');
    expect(output()).toContain('长行尚未完整显示');
    await click('加载更多');
    expect(output()).toContain('repo-a/untracked-end');
    expect(output()).not.toContain('长行尚未完整显示');
    expect(output()).toContain('末行无换行符');
    const before = query.mock.calls.length;
    await click('repo-b');
    expect(query.mock.calls.length).toBe(before);
    await click('查看共享现状');
    expect(output()).toContain('行归属未确认');
    await click('已暂存');
    expect(output()).toContain('repo-b/staged');
    expect(container.querySelector('.td-patch')?.textContent).toContain('行归属未确认');
    expect(query.mock.lastCall?.[1]).toEqual(expect.arrayContaining(['--attribution', 'observed', '--repo-id', 'repo-b']));
    await click('repo-a');
    await click('已暂存');
    expect(query.mock.calls.length).toBe(before + 2);
    expect(output()).toContain('repo-a/staged');
  });

  it.each(['summary', 'continuation'])('clears the entire snapshot on a forbidden %s', async source => {
    await render();
    await click('repo-a');
    await click('加载更多');
    await click('new.txt??');
    expect(output()).toContain('repo-a/untracked');
    if (source === 'summary') query.mockRejectedValueOnce(new Error('forbidden'));
    else query.mockResolvedValueOnce({ schema: env.schema, error: { code: 'forbidden' } });
    await click(source === 'summary' ? '刷新' : '加载更多');
    expect(output()).toContain('forbidden');
    expect(output()).not.toContain('repo-a');
    expect(output()).not.toContain('new.txt');
    const afterDenial = query.mock.calls.length;
    await click('刷新');
    await click('repo-a');
    await click('加载更多');
    await click('new.txt??');
    expect(query.mock.calls.slice(afterDenial).map(([, a]) => flag(a!, '--view')))
      .toEqual(['summary', 'files', 'files', 'patch']);
  });

  it('discards an in-flight summary after a page is denied', async () => {
    await render();
    await click('repo-a');
    await click('加载更多');
    await click('new.txt??');
    let finish!: (v: unknown) => void;
    query.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click('刷新');
    query.mockRejectedValueOnce(Object.assign(new Error('Access denied'), { status: 403 }));
    await click('加载更多');
    expect(button('刷新').disabled).toBe(false);
    await act(async () => { finish(summary); });
    expect(output()).toContain('forbidden');
    expect(output()).not.toContain('repo-a');
  });

  it('prevents unavailable repositories from being opened or retained on refresh', async () => {
    await render();
    await click('repo-a');
    const unavailable = { ...card('repo-a'), state: 'unavailable', files: null, plus: null, minus: null,
      counts: { committed: null, working: null, untracked: null } };
    query.mockResolvedValueOnce({ ...summary, snapshot: 'snapshot-b', repos: [unavailable, card('repo-b', true)] });
    const before = query.mock.calls.length;
    await click('刷新');
    const switches = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .filter(b => b.textContent?.includes('repo-a'));
    expect(switches).toHaveLength(2);
    for (const control of switches) {
      expect(control.disabled).toBe(true);
      await act(async () => control.click());
    }
    expect(query.mock.calls.length).toBe(before + 1);
  });

  if (platform === 'desktop') it('keeps keyboard focus through patch navigation and lets Escape return one level', async () => {
    await render();
    await click('repo-a');
    await click('已暂存');
    expect(container.querySelector('.td-content')?.contains(document.activeElement)).toBe(true);
    const escape = () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    }));
    await act(async () => { escape(); });
    expect(container.querySelector('.td-patch')).toBeNull();
    expect(document.activeElement).toBe(button('已暂存'));
    await act(async () => { escape(); });
    expect(container.querySelector('.td-files')).toBeNull();
  });

  it('keeps a late patch out of the newly selected repository', async () => {
    await render();
    await click('repo-a');
    let resolve!: (v: unknown) => void;
    query.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    await click('已暂存');
    await click('repo-b');
    await click('查看共享现状');
    await click('已暂存');
    const args = query.mock.calls.find(([, a]) => a?.includes('--file-id') && a.includes('repo-a'))![1]!;
    await act(async () => { resolve(answer(args)); });
    expect(output()).toContain('repo-b/staged');
    expect(output()).not.toContain('repo-a/staged');
  });

  it('shows stale snapshot recovery and loads new selectors after refresh', async () => {
    await render();
    await click('repo-a');
    query.mockResolvedValueOnce({ schema: env.schema, error: { code: 'stale_snapshot' } });
    await click('已暂存');
    expect(output()).toContain('快照已失效');
    query.mockImplementation(async (_sub, args = []) => ({ ...answer(args), snapshot: 'snapshot-b' }));
    await click('刷新快照');
    await click('未暂存');
    expect(query.mock.lastCall?.[1]).toContain('snapshot-b');
    expect(output()).toContain('repo-a/unstaged');
  });

  it('shows paginated touched paths without issuing any repository or patch queries', async () => {
    query.mockImplementation(async (_sub, args = []) => {
      expect(flag(args, '--view')).toBe('summary');
      const next = Boolean(flag(args, '--cursor'));
      return { ...summary, state: 'touched_only', repos: [], next_cursor: next ? null : 'cursor-a',
        touched: [{ path: next ? 'work/b.txt' : 'work/a.txt', operation: 'write', availability: 'metadata_only' }] };
    });
    await render();
    expect(output()).toContain('普通目录触达文件清单');
    await click('加载更多');
    expect(output()).toContain('work/a.txt');
    expect(output()).toContain('work/b.txt');
    expect(output()).toContain('写入');
  });

  it('keeps commit history scoped to the selected repository and commit', async () => {
    await render();
    await click('repo-a');
    await click('提交记录');
    await click('commit-a');
    await click('a.txtM');
    expect(query.mock.lastCall?.[1]).toEqual(expect.arrayContaining(['--commit', 'commit-a', '--repo-id', 'repo-a']));
  });

  it('labels unavailable previews and a final incomplete line', async () => {
    await render();
    query.mockImplementationOnce(async () => ({ ...env, view: 'files', repo_id: 'repo-a', files: [
      { path_key: 'path-a', path: 'a.bin', status: '??', scope: 'untracked',
        parts: [{ file_id: 'file-a', stage: 'untracked', preview: 'binary' }] },
      { path_key: 'path-b', path: 'b.txt', status: '??', scope: 'untracked',
        parts: [{ file_id: 'file-b', stage: 'untracked', preview: 'text' }] },
    ] }));
    await click('repo-a');
    expect(button('a.bin').disabled).toBe(true);
    expect(output()).toContain('二进制文件');
    query.mockResolvedValueOnce({ ...env, view: 'patch', repo_id: 'repo-a', file_id: 'file-b', stage: 'untracked',
      lines: [{ kind: 'add', new_line: 1, text: 'fragment-a', continued: true }], truncated: true });
    await click('b.txt');
    expect(output()).toContain('长行尚未完整显示');
    expect(output()).toContain('补丁达到大小上限');
    expect(button('加载更多')).toBeUndefined();
  });

  it.each(['unsupported_diff_format', 'pm.py: error: unrecognized arguments: --format task-diff-v1 --view summary'])(
    'opens the legacy viewer for %s', async diagnostic => {
      query.mockRejectedValueOnce(new Error(diagnostic)).mockResolvedValue({
        state: 'ok', branch: 'branch-a', base: 'base-a', files: [], commits: [],
      });
      await render();
      expect(query).toHaveBeenCalledTimes(2);
      expect(query.mock.lastCall?.[1]).toEqual([props.slug, props.sourceTaskId]);
      expect(output()).toContain('branch-a');
    });

  it('rejects incomplete or misdirected pages without a legacy retry', async () => {
    query.mockResolvedValueOnce({ ...summary, task: 'task-b' });
    await render();
    expect(query).toHaveBeenCalledTimes(1);
    expect(output()).toContain('invalid_diff_response');
  });
});
