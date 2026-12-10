import { type Lang, t } from './i18n';
import {
  normalizeChangeSummary, normalizeChangeFiles, normalizeChangePatch,
} from '../shared/normalize/taskDiff.js';

export const CHANGE_DIFF_LIMIT = 400;
export const CHANGE_COMMITS_LIMIT = 200;

export type DiffLineKind = 'hunk' | 'add' | 'del' | 'ctx' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
  old_line?: number | null;
  new_line?: number | null;
}

export interface DiffHunk {
  id: string;
  index: number;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  insertions: number;
  deletions: number;
  lines: DiffLine[];
}

export interface ChangedFileItem {
  path: string;
  old_path?: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | string;
  insertions: number;
  deletions: number;
  binary?: boolean;
  hunks?: DiffHunk[];
}

export interface ChangeCommitItem {
  hash: string;
  short: string;
  subject: string;
  author?: string;
  date?: string;
  files?: number;
  insertions: number;
  deletions: number;
  merge?: boolean;
  merges_base?: boolean;
}

export interface ChangeSummaryPayload {
  state: string;
  branch: string;
  base: string;
  insertions: number;
  deletions: number;
  uncommitted: number;
  commits: ChangeCommitItem[];
  files: ChangedFileItem[];
  recorded_commit?: ChangeCommitItem | null;
  more_commits?: boolean;
  message?: string;
}

export interface FileDiffPayload {
  file?: ChangedFileItem;
  lines: DiffLine[];
  binary?: boolean;
  offset?: number;
  total_lines?: number;
  has_more?: boolean;
  truncated?: boolean;
  truncated_lines?: boolean;
  base?: string;
  commit?: ChangeCommitItem;
}

export type ChangeViewLevel = 'commits' | 'files' | 'diff';

export interface ChangeViewState {
  open: boolean;
  taskId: string;
  level: ChangeViewLevel;
  summary: ChangeSummaryPayload | null;
  summaryLoading: boolean;
  summaryError: string;
  scope: 'all' | 'commit';
  commitHash: string;
  commitData: { commit?: ChangeCommitItem; files: ChangedFileItem[] | null; insertions?: number; deletions?: number } | null;
  commitLoading: boolean;
  commitError: string;
  commitCache: Record<string, { commit?: ChangeCommitItem; files: ChangedFileItem[] | null; insertions?: number; deletions?: number }>;
  filePath: string;
  fileMeta: ChangedFileItem | null;
  diffData: FileDiffPayload | null;
  diffLoading: boolean;
  diffLoadingMore: boolean;
  diffError: string;
  diffCache: Record<string, FileDiffPayload>;
  foldedHunks: Record<string, boolean>;
  showBaseMerges: boolean;
  reqSeq: number;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

function parseHunkHeaderRange(header: string): {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
} {
  const m = HUNK_HEADER_RE.exec(String(header ?? '').trim());
  if (!m) return { oldStart: 0, oldCount: 0, newStart: 0, newCount: 0 };
  return {
    oldStart: Number(m[1]) || 0,
    oldCount: m[2] !== undefined ? Number(m[2]) : 1,
    newStart: Number(m[3]) || 0,
    newCount: m[4] !== undefined ? Number(m[4]) : 1,
  };
}

function normalizeDiffLine(raw: Partial<DiffLine>): DiffLine {
  const kindRaw = String(raw.kind ?? 'ctx');
  const kind: DiffLineKind =
    kindRaw === 'hunk' || kindRaw === 'add' || kindRaw === 'del' || kindRaw === 'meta' ? kindRaw : 'ctx';
  const oldLine =
    typeof raw.oldLine === 'number'
      ? raw.oldLine
      : typeof raw.old_line === 'number'
        ? raw.old_line
        : null;
  const newLine =
    typeof raw.newLine === 'number'
      ? raw.newLine
      : typeof raw.new_line === 'number'
        ? raw.new_line
        : null;
  return {
    kind,
    text: String(raw.text ?? ''),
    oldLine,
    newLine,
    old_line: oldLine,
    new_line: newLine,
  };
}

/**
 * Parses raw unified diff text (`git diff` output) into structured per-file diffs with
 * line numbers (`oldLine`, `newLine`), insertions/deletions counts, and hunk headers.
 */
export function parseUnifiedDiff(diffText: string): ChangedFileItem[] {
  const raw = String(diffText ?? '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return [];

  const files: ChangedFileItem[] = [];
  let curFile: ChangedFileItem | null = null;
  let curLines: DiffLine[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let inHunk = false;

  const flushFile = () => {
    if (!curFile) return;
    curFile.hunks = groupDiffHunks(curLines).hunks;
    files.push(curFile);
    curFile = null;
    curLines = [];
    inHunk = false;
  };

  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flushFile();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const oldP = m ? m[1] : '';
      const newP = m ? m[2] : line.slice('diff --git '.length).trim();
      curFile = {
        path: newP,
        ...(oldP && oldP !== newP ? { oldPath: oldP, old_path: oldP } : {}),
        status: 'M',
        insertions: 0,
        deletions: 0,
        binary: false,
        hunks: [],
      };
      continue;
    }

    if (!curFile) {
      if (line.startsWith('@@ ')) {
        curFile = { path: '', status: 'M', insertions: 0, deletions: 0, binary: false, hunks: [] };
      } else {
        continue;
      }
    }

    if (!inHunk) {
      if (line.startsWith('new file mode')) {
        curFile.status = 'A';
        continue;
      }
      if (line.startsWith('deleted file mode')) {
        curFile.status = 'D';
        continue;
      }
      if (line.startsWith('rename from ')) {
        const op = line.slice('rename from '.length).trim();
        curFile.oldPath = op;
        curFile.old_path = op;
        curFile.status = 'R';
        continue;
      }
      if (line.startsWith('rename to ')) {
        curFile.path = line.slice('rename to '.length).trim();
        curFile.status = 'R';
        continue;
      }
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        curFile.binary = true;
        continue;
      }
      if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ')) {
        if (line.startsWith('+++ b/') && !curFile.path) {
          curFile.path = line.slice('+++ b/'.length).trim();
        }
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      oldCursor = Number(hunkMatch[1]) || 1;
      newCursor = Number(hunkMatch[3]) || 1;
      curLines.push({
        kind: 'hunk',
        text: line,
        oldLine: null,
        newLine: null,
        old_line: null,
        new_line: null,
      });
      continue;
    }

    if (!inHunk) continue;

    if (line.startsWith('+')) {
      const ln = newCursor++;
      curFile.insertions += 1;
      curLines.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: ln, old_line: null, new_line: ln });
    } else if (line.startsWith('-')) {
      const ln = oldCursor++;
      curFile.deletions += 1;
      curLines.push({ kind: 'del', text: line.slice(1), oldLine: ln, newLine: null, old_line: ln, new_line: null });
    } else if (line.startsWith('\\')) {
      curLines.push({ kind: 'meta', text: line, oldLine: null, newLine: null, old_line: null, new_line: null });
    } else if (line.startsWith(' ') || line === '') {
      if (line === '' && curLines.length > 0 && curLines[curLines.length - 1].kind !== 'ctx') {
        // Ignore trailing newline at EOF of git diff output
        continue;
      }
      const oLn = oldCursor++;
      const nLn = newCursor++;
      curLines.push({
        kind: 'ctx',
        text: line.startsWith(' ') ? line.slice(1) : line,
        oldLine: oLn,
        newLine: nLn,
        old_line: oLn,
        new_line: nLn,
      });
    }
  }

  flushFile();
  return files;
}

export function groupDiffHunks(
  linesOrDiff: Array<Partial<DiffLine>> | string,
): { meta: DiffLine[]; hunks: DiffHunk[] } {
  if (typeof linesOrDiff === 'string') {
    const parsedFiles = parseUnifiedDiff(linesOrDiff);
    const allHunks = parsedFiles.flatMap((f) => f.hunks ?? []).map((h, idx) => ({
      ...h,
      id: `hunk-${idx}`,
      index: idx,
    }));
    return { meta: [], hunks: allHunks };
  }

  const meta: DiffLine[] = [];
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;

  for (const rawLine of Array.isArray(linesOrDiff) ? linesOrDiff : []) {
    if (!rawLine || typeof rawLine !== 'object') continue;
    const line = normalizeDiffLine(rawLine);
    if (line.kind === 'hunk') {
      const range = parseHunkHeaderRange(line.text);
      current = {
        id: `hunk-${hunks.length}`,
        index: hunks.length,
        header: line.text,
        ...range,
        lines: [],
        insertions: 0,
        deletions: 0,
      };
      hunks.push(current);
      continue;
    }
    if (!current && line.kind === 'meta') {
      meta.push(line);
      continue;
    }
    if (!current) {
      current = {
        id: `hunk-${hunks.length}`,
        index: hunks.length,
        header: '',
        oldStart: line.oldLine ?? 1,
        oldCount: 0,
        newStart: line.newLine ?? 1,
        newCount: 0,
        lines: [],
        insertions: 0,
        deletions: 0,
      };
      hunks.push(current);
    }
    if (line.kind === 'add') current.insertions += 1;
    else if (line.kind === 'del') current.deletions += 1;
    current.lines.push(line);
  }

  return { meta, hunks };
}

export const parseDiffLinesToHunks = groupDiffHunks;

/**
 * Parses `pm.py project change <slug> <task>` JSON output (or raw unified diff string)
 * into a normalized `ChangeSummaryPayload`.
 */
export function parseChangeOutput(raw: string | Record<string, unknown> | null | undefined): ChangeSummaryPayload {
  if (!raw) {
    return {
      state: 'empty',
      branch: '',
      base: 'main',
      insertions: 0,
      deletions: 0,
      uncommitted: 0,
      commits: [],
      files: [],
    };
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        return parseChangeOutput(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        throw new Error('invalid_diff_response');
      }
    }
    const files = parseUnifiedDiff(raw);
    const insertions = files.reduce((s, f) => s + f.insertions, 0);
    const deletions = files.reduce((s, f) => s + f.deletions, 0);
    return {
      state: files.length > 0 ? 'ok' : 'empty',
      branch: '',
      base: 'main',
      insertions,
      deletions,
      uncommitted: 0,
      commits: [],
      files,
    };
  }

  const obj = raw;
  const commits: ChangeCommitItem[] = (Array.isArray(obj.commits) ? obj.commits : []).map((c: any) => ({
    hash: String(c?.hash ?? ''),
    short: String(c?.short ?? String(c?.hash ?? '').slice(0, 7)),
    subject: String(c?.subject ?? ''),
    author: c?.author ? String(c.author) : undefined,
    date: c?.date ? String(c.date) : undefined,
    files: Number(c?.files) || 0,
    insertions: Number(c?.insertions) || 0,
    deletions: Number(c?.deletions) || 0,
    merge: Boolean(c?.merge),
    merges_base: Boolean(c?.merges_base),
  }));

  const files: ChangedFileItem[] = (Array.isArray(obj.files) ? obj.files : []).map((f: any) => ({
    path: String(f?.path ?? ''),
    ...(f?.old_path ? { old_path: String(f.old_path), oldPath: String(f.old_path) } : {}),
    status: String(f?.status || 'M'),
    insertions: Number(f?.insertions) || 0,
    deletions: Number(f?.deletions) || 0,
    binary: Boolean(f?.binary),
  }));

  return {
    state: String(obj.state || 'ok'),
    branch: String(obj.branch ?? ''),
    base: String(obj.base || 'main'),
    insertions: Number(obj.insertions) || files.reduce((s, f) => s + f.insertions, 0),
    deletions: Number(obj.deletions) || files.reduce((s, f) => s + f.deletions, 0),
    uncommitted: Number(obj.uncommitted) || 0,
    commits,
    files,
    recorded_commit: obj.recorded_commit ? (obj.recorded_commit as ChangeCommitItem) : null,
    more_commits: Boolean(obj.more_commits),
    message: obj.message ? String(obj.message) : undefined,
  };
}

export function diffLineNumWidth(lines: Array<Partial<DiffLine>>): number {
  let maxLine = 0;
  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line || typeof line !== 'object') continue;
    const oldL = Number(line.oldLine ?? line.old_line ?? 0);
    const newL = Number(line.newLine ?? line.new_line ?? 0);
    if (oldL > maxLine) maxLine = oldL;
    if (newL > maxLine) maxLine = newL;
  }
  const digits = Math.max(3, String(Math.floor(maxLine)).length);
  return Math.ceil(digits * 7.5) + 4;
}

export function toggleDiffHunk(foldedHunks: Record<string, boolean> | null | undefined, hunkId: string): Record<string, boolean> {
  const next = { ...(foldedHunks || {}) };
  if (next[hunkId]) delete next[hunkId];
  else next[hunkId] = true;
  return next;
}

export function toggleAllDiffHunks(
  foldedHunks: Record<string, boolean> | null | undefined,
  hunks: Array<Pick<DiffHunk, 'id'>>,
): Record<string, boolean> {
  const list = Array.isArray(hunks) ? hunks : [];
  if (!list.length) return {};
  const map = foldedHunks || {};
  const anyExpanded = list.some((h) => !map[h.id]);
  if (!anyExpanded) return {};
  const next: Record<string, boolean> = {};
  for (const h of list) next[h.id] = true;
  return next;
}

export function changeDiffKey(scope: 'all' | 'commit', commitHash: string, filePath: string): string {
  return `${scope === 'commit' && commitHash ? commitHash : 'all'}::${filePath || ''}`;
}

export function createChangeState(taskId: string = ''): ChangeViewState {
  return {
    open: false,
    taskId: String(taskId || ''),
    level: 'commits',
    summary: null,
    summaryLoading: false,
    summaryError: '',
    scope: 'all',
    commitHash: '',
    commitData: null,
    commitLoading: false,
    commitError: '',
    commitCache: {},
    filePath: '',
    fileMeta: null,
    diffData: null,
    diffLoading: false,
    diffLoadingMore: false,
    diffError: '',
    diffCache: {},
    foldedHunks: {},
    showBaseMerges: false,
    reqSeq: 0,
  };
}

export function openChangeView(state: ChangeViewState | null | undefined, taskId: string): ChangeViewState {
  const id = String(taskId || '');
  if (state && state.taskId === id && state.summary) {
    return {
      ...state,
      open: true,
      level: 'commits',
      summaryError: '',
      commitError: '',
      diffError: '',
    };
  }
  return {
    ...createChangeState(id),
    open: true,
    level: 'commits',
  };
}

export function closeChangeView(state?: ChangeViewState | null): ChangeViewState {
  return { ...(state || createChangeState()), open: false };
}

export function enterChangeFiles(
  state: ChangeViewState | null | undefined,
  opts: { scope?: 'all' | 'commit'; commitHash?: string; commitMeta?: ChangeCommitItem | null } = {},
): ChangeViewState {
  const base = state || createChangeState();
  const isCommit = opts.scope === 'commit' && Boolean(opts.commitHash);
  const hash = isCommit ? String(opts.commitHash) : '';
  const cached = isCommit ? base.commitCache[hash] || null : null;
  const fallbackCommit =
    isCommit && !cached && opts.commitMeta ? { commit: opts.commitMeta, files: null } : cached;
  return {
    ...base,
    open: true,
    level: 'files',
    scope: isCommit ? 'commit' : 'all',
    commitHash: hash,
    commitData: fallbackCommit,
    commitLoading: false,
    commitError: '',
  };
}

export function enterChangeFileDiff(
  state: ChangeViewState | null | undefined,
  fileMeta: ChangedFileItem,
): ChangeViewState {
  const base = state || createChangeState();
  const path = String(fileMeta?.path ?? '');
  const key = changeDiffKey(base.scope, base.commitHash, path);
  const cached = base.diffCache[key] || null;
  return {
    ...base,
    open: true,
    level: 'diff',
    filePath: path,
    fileMeta: fileMeta || null,
    diffData: cached,
    diffLoading: false,
    diffLoadingMore: false,
    diffError: '',
    foldedHunks: {},
  };
}

export function stepBackChangeView(state?: ChangeViewState | null): {
  state: ChangeViewState;
  handled: boolean;
} {
  if (!state?.open) return { state: state || createChangeState(), handled: false };
  if (state.level === 'diff') {
    return { state: { ...state, level: 'files', diffError: '', diffLoadingMore: false }, handled: true };
  }
  if (state.level === 'files') {
    return { state: { ...state, level: 'commits', commitError: '' }, handled: true };
  }
  return { state: { ...state, open: false }, handled: true };
}

export function appendDiffPage(prev: FileDiffPayload | null | undefined, page: FileDiffPayload): FileDiffPayload {
  const incoming = Array.isArray(page?.lines) ? page.lines.map(normalizeDiffLine) : [];
  if (!prev || !Array.isArray(prev.lines) || (Number(page?.offset) || 0) === 0) {
    return { ...page, lines: incoming };
  }
  const expected = (Number(prev.offset) || 0) + prev.lines.length;
  if (Number(page.offset) !== expected) {
    return { ...page, lines: incoming };
  }
  return {
    ...prev,
    ...page,
    offset: prev.offset,
    lines: [...prev.lines, ...incoming],
    truncated: Boolean(prev.truncated || page.truncated),
    truncated_lines: Boolean(prev.truncated_lines || page.truncated_lines),
  };
}

export function splitFilePath(filePath?: string | null): { dir: string; name: string } {
  const p = String(filePath ?? '');
  const idx = p.lastIndexOf('/');
  if (idx < 0) return { dir: '', name: p };
  return { dir: p.slice(0, idx), name: p.slice(idx + 1) };
}

export function changeStateMessage(lang: Lang | string, data?: Partial<ChangeSummaryPayload> | null): string {
  if (!data || typeof data !== 'object') return '';
  switch (data.state) {
    case 'no_branch':
      return t(lang, 'changeNoBranch');
    case 'branch_deleted':
      return t(lang, 'changeBranchDeleted', data.branch || '');
    case 'empty':
      return t(lang, 'changeEmpty', data.branch || '', data.base || 'main');
    case 'base_missing':
      return t(lang, 'changeBaseMissing', data.branch || '');
    case 'no_repo':
      return t(lang, 'changeNoRepo');
    case 'not_git':
      return t(lang, 'changeNotGit');
    case 'no_git':
      return t(lang, 'changeNoGit');
    default:
      return String(data.message ?? '');
  }
}

export function formatCommitDate(iso?: string | null, today: string = ''): string {
  const s = String(iso ?? '');
  if (!s) return '';
  if (today && s.slice(0, 10) === today && s.length >= 16) return s.slice(11, 16);
  if (s.length >= 16 && s[10] === 'T') return `${s.slice(5, 10)} ${s.slice(11, 16)}`;
  return s.slice(0, 16).replace('T', ' ');
}

export type ChangeScope = 'committed' | 'working' | 'untracked';
export type ChangeStage = 'committed' | 'staged' | 'unstaged' | 'untracked';
export interface TaskRepoCard {
  repo_id: string;
  alias: string;
  branch?: string | null;
  head?: string | null;
  state: string;
  ownership: string;
  files: number | null;
  plus: number | null;
  minus: number | null;
  unconfirmed?: number;
  stats_complete?: boolean;
  counts: Record<ChangeScope, number | null>;
}

export interface TaskFilePart {
  file_id: string;
  stage: ChangeStage;
  preview: string;
  plus?: number | null;
  minus?: number | null;
}
export interface TaskFileRow {
  path_key: string;
  path: string;
  old_path?: string;
  status: string;
  scope: ChangeScope;
  attribution?: string;
  parts: TaskFilePart[];
}
export interface TaskPatchLine {
  text: string;
  kind: string;
  old_line?: number | null;
  new_line?: number | null;
  continued?: boolean;
  part_index?: number;
  eol?: string;
}

interface CursorPage { next_cursor: string | null }
export interface TaskSummaryPage extends CursorPage {
  snapshot: string;
  state: string;
  collected_at?: number;
  repos: TaskRepoCard[];
  touched: { path: string; operation: string; availability: string }[];
  warnings: { code: string; scope?: string; repo_id?: string }[];
}
export interface TaskFilesPage extends CursorPage {
  files?: TaskFileRow[];
  commits?: { oid: string }[];
  truncated?: boolean;
}
export interface TaskPatchPage extends CursorPage {
  lines: TaskPatchLine[];
  truncated?: boolean;
  truncated_lines?: boolean;
  reason?: string;
}
export interface TaskDiffTarget { slug: string; sourceTaskId: string; machine?: string | null }
export interface TaskPageSelector {
  view: 'summary' | 'files' | 'patch';
  snapshot?: string;
  repo_id?: string;
  file_id?: string;
  stage?: ChangeStage;
  attribution?: 'observed';
  list?: 'commits';
  commit?: string;
  cursor?: string;
}

export function taskPageArgs(target: TaskDiffTarget, selector: TaskPageSelector) {
  const args = [target.slug, target.sourceTaskId, '--format', 'task-diff-v1'];
  for (const [key, value] of Object.entries(selector)) {
    if (value) args.push('--' + key.replace('_', '-'), value);
  }
  return args;
}

export function taskPageKey(target: TaskDiffTarget, selector: TaskPageSelector) {
  return JSON.stringify([target.machine ?? null, ...taskPageArgs(target, selector)]);
}

export function normalizeTaskPage(raw: unknown, target: TaskDiffTarget, selector: TaskPageSelector) {
  const localId = (id: string) => target.machine && id.startsWith(target.machine + '/')
    ? id.slice(target.machine.length + 1) : id;
  const expected = { ...selector, project: localId(target.slug), task: localId(target.sourceTaskId) };
  switch (selector.view) {
    case 'summary': return normalizeChangeSummary(raw, expected) as TaskSummaryPage;
    case 'files': return normalizeChangeFiles(raw, expected) as TaskFilesPage;
    case 'patch': return normalizeChangePatch(raw, expected) as TaskPatchPage;
  }
}

export function joinTaskPatchLines(pages: TaskPatchPage[]): TaskPatchLine[] {
  const result: TaskPatchLine[] = [];
  for (const page of pages) {
    for (const line of page.lines) {
      const last = result.at(-1);
      if (last?.continued && line.part_index && last.new_line === line.new_line
          && last.old_line === line.old_line && last.kind === line.kind) {
        last.text += line.text;
        last.continued = line.continued;
        last.eol = line.eol;
      } else {
        result.push({ ...line });
      }
    }
  }
  return result;
}
