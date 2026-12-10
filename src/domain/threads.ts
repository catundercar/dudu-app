import { taskBucket, projectArchiveIndex } from '../shared/domain/taskBuckets.js';
import type { ArchivedTaskPreview, HcTerminal, HelperEntry, LedgerEvent, PmRecord, TaskRecord } from '../bridge/types';
import {
  inferStepAnchor,
  isPostGateTask as sharedIsPostGateTask,
  parsePlanItems,
  planWord,
  STEP_LABEL_UNITS,
  taskSteps as sharedTaskSteps,
} from '../shared/domain/steps.js';
import {
  cleanTaskLog,
  CLOSED_STATUSES as SHARED_CLOSED_STATUSES,
  disconnected as sharedDisconnected,
  foldReviews as sharedFoldReviews,
  isClosedTask as sharedIsClosedTask,
  lostSummary as sharedLostSummary,
  taskDependencies as sharedTaskDependencies,
} from '../shared/domain/threads.js';
import { parsePaneAddress, splitMachineAddress, termStatusWord } from '../shared/normalize/hc.js';
import { clock, eventTimeUtcMs, formatLocalTimestamp, type Lang, normalizeLang, t } from './i18n';
import {
  contextShort,
  contextTokens,
  engineChip,
  engineLabel,
  formatAgentModelEffort,
  formatTaskNumber,
  normalizeSessionKind,
  taskEngine,
  taskNumber,
  terminalFor,
  terminalLiveStatus,
  type LiveStatus,
} from './terminals';

export const CLOSED_STATUSES = SHARED_CLOSED_STATUSES as readonly ['merged', 'released', 'done', 'abandoned'];
export const ENDED_STATUSES = ['merged', 'released', 'done'] as const;
export { cleanTaskLog, inferStepAnchor, parsePlanItems, planWord, STEP_LABEL_UNITS };

export type ThreadTone = 'blocked' | 'review' | 'running' | 'quiet';

export interface FoldedTaskRecord extends TaskRecord {
  review?: TaskRecord;
}

/**
 * Folds review child tasks (`review_of`) onto the parent task they review so one piece of work
 * is rendered and counted as one row, matching Layer 0 `readmodel.py` precedence rules.
 */
export function foldReviews(tasks: TaskRecord[] = []): FoldedTaskRecord[] {
  return sharedFoldReviews(tasks) as FoldedTaskRecord[];
}

export function threadFor(tasks: FoldedTaskRecord[], id: string): string {
  const hit = (Array.isArray(tasks) ? tasks : []).find((tk) => tk?.review?.id === id);
  return hit?.id || id;
}

export function parentThread(
  tasks: TaskRecord[],
  task?: TaskRecord | null,
): { task: string; number?: number; title: string } | null {
  const parentId = task?.parent;
  if (!parentId || parentId === task?.id) return null;
  const found = (Array.isArray(tasks) ? tasks : []).find((tk) => tk?.id === parentId);
  if (!found) return null;
  const num = taskNumber(found);
  return {
    task: found.id,
    ...(num ? { number: num } : {}),
    title: found.title || found.id,
  };
}

export function disconnected(task?: Partial<TaskRecord> | null): boolean {
  return sharedDisconnected(task);
}

export function isClosedTask(task?: Partial<TaskRecord> | null): boolean {
  return sharedIsClosedTask(task);
}

export function lostSummary(
  lang: Lang | string,
  lost: { pm?: unknown; threads?: unknown[]; restart?: boolean } | null | undefined,
  options?: { compact?: boolean },
): string {
  return sharedLostSummary(normalizeLang(lang), lost, options);
}

export function tone(
  status?: string | null,
  cleanup: boolean = false,
  offline: boolean = false,
  answered: boolean = false,
): ThreadTone {
  if (cleanup || (offline && status === 'in_progress') || (answered && status === 'blocked')) {
    return 'quiet';
  }
  if (status === 'blocked') return 'blocked';
  if (status === 'review') return 'review';
  return status === 'in_progress' ? 'running' : 'quiet';
}

export function statusLabel(
  lang: Lang | string,
  status?: string | null,
  cleanup: boolean = false,
  offline: boolean = false,
  answered: boolean = false,
  closed: boolean = false,
): string {
  if (cleanup) return t(lang, 'cleanup');
  if (answered && status === 'blocked') return t(lang, 'answered');
  if (disconnected({ status: status || 'in_progress', offline })) {
    return t(lang, closed ? 'closedReattach' : 'disconnected');
  }
  return t(lang, status || 'in_progress');
}

// ---- Task Log Cleaning & Bilingual Translation ------------------------------

const LOG_FIELDS = 'title|status|owner|workspace|pane|agent|branch|worktree|base|brief|commit|release|parent';
const LOG_FIELD_RE = new RegExp(`^(${LOG_FIELDS})\\s*=\\s*`);
const LOG_FIELD_END_RE = new RegExp(`[,，]\\s*(?=(?:${LOG_FIELDS})\\s*=)|[;；]\\s*|$`);

const FIELD_ZH: Record<string, string> = {
  title: '标题',
  status: '状态改为',
  owner: '负责',
  workspace: '工作区',
  pane: '终端',
  agent: 'agent',
  branch: '分支',
  worktree: '工作树',
  base: '基线',
  brief: '任务书',
  commit: '提交',
  release: '发布',
  parent: '属于',
};

const RETIRED_ZH: Record<string, string> = {
  terminal: '终端',
  worktree: '工作树',
  branch: '分支',
};

export function logText(lang: Lang | string, text?: string | null, whole: boolean = false): string {
  const zh = normalizeLang(lang) === 'zh';
  let rest = typeof text === 'string' ? text.trim() : '';
  const fields: Array<[string, string]> = [];

  for (let found = LOG_FIELD_RE.exec(rest); found; found = LOG_FIELD_RE.exec(rest)) {
    const after = rest.slice(found[0].length);
    const end = LOG_FIELD_END_RE.exec(after);
    if (!end) break;
    fields.push([found[1], after.slice(0, end.index).trim()]);
    rest = after.slice(end.index + end[0].length);
    if (/^[;；]/.test(end[0])) break;
  }

  if (fields.length > 0) {
    if (rest.trim() || !whole) return rest.trim();
    return zh
      ? fields
          .map(([key, val]) => (key === 'status' ? `${FIELD_ZH.status}${t('zh', val)}` : `${FIELD_ZH[key]} ${val}`))
          .join('，')
      : fields.map(([key, val]) => `${key}=${val}`).join(', ');
  }

  if (!zh) return rest;
  let m = /^registered \((\w+)\)$/.exec(rest);
  if (m) return `登记（${t('zh', m[1])}）`;
  m = /^dispatched to (\S+) \(([^()]*)\)$/.exec(rest);
  if (m) return `派给 ${m[1]}（${m[2]}）`;
  m = /^retired: worktree and branch (\S+)$/.exec(rest);
  if (m) return `已回收：工作树和分支 ${m[1]}`;
  m = /^retired: removed (.+?)(?:; branch (\S+) is kept: (.+))?$/.exec(rest);
  if (!m) return rest;
  const removed =
    m[1] === 'nothing'
      ? '没有要清理的'
      : m[1]
          .split(', ')
          .map((item) => item.replace(/^(terminal|worktree|branch) /, (_all, k) => `${RETIRED_ZH[k]} `))
          .join('、');
  const why = (m[3] || '')
    .replace(/^checked out in (.+)$/, '在 $1 检出着')
    .replace(/^git refused to delete it$/, 'git 拒绝删除');
  return `已回收：${removed}${m[2] ? `；分支 ${m[2]} 保留：${why}` : ''}`;
}

export interface FormattedTaskLogEntry {
  at: string;
  atMs?: number;
  timeLabel: string;
  by: string;
  rawText: string;
  text: string;
  summaryText: string;
  commit: string;
}

export function formatTaskLogEntry(
  entry:
    | {
        at?: string;
        time?: string;
        at_ms?: unknown;
        ts_ms?: unknown;
        tz?: unknown;
        by?: string;
        text?: string;
        note?: string;
        [key: string]: unknown;
      }
    | string
    | null
    | undefined,
  lang: Lang | string = 'en',
  opts: { whole?: boolean; today?: string; clockOffsetMs?: number } = {},
): FormattedTaskLogEntry {
  if (!entry) {
    return { at: '', timeLabel: '', by: '', rawText: '', text: '', summaryText: '', commit: '' };
  }
  const isStr = typeof entry === 'string';
  const rawText = isStr ? entry : String(entry.text ?? entry.note ?? '');
  const at = isStr ? '' : String(entry.at ?? entry.time ?? '');
  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  const atMs = isStr ? 0 : eventTimeUtcMs(entry, clockOffsetMs);
  const by = isStr ? '' : String(entry.by ?? '');
  const cleaned = cleanTaskLog(rawText);
  const fullText = logText(lang, rawText, opts.whole !== false);
  const summaryText = logText(lang, rawText, false);
  return {
    at,
    ...(atMs > 0 ? { atMs } : {}),
    timeLabel: atMs > 0 ? clock(atMs, opts.today) : at ? clock(at, opts.today, clockOffsetMs) : '',
    by,
    rawText,
    text: fullText,
    summaryText,
    commit: cleaned.commit,
  };
}

// ---- Two-Layer Task Plan & Steps Parsing ------------------------------------

export type StepAnchor = 'work' | 'review' | 'merge' | 'custom';
export type StepState = 'todo' | 'doing' | 'done';

export interface ParsedSubstep {
  index: number;
  text: string;
  shortText: string;
  note: string;
  tip: string;
  state: StepState;
}

export interface ParsedStepItem {
  index: number;
  text: string;
  shortText: string;
  note: string;
  tip: string;
  state: StepState;
  anchor: StepAnchor;
  right: string;
  at: string;
  commit: string;
  round: number;
  substeps: ParsedSubstep[] | null;
  subProgress: { done: number; total: number } | null;
}

export interface ParsedTaskSteps {
  hasPlan: boolean;
  hasSubplan: boolean;
  done: number;
  total: number;
  progress: string;
  pill: string;
  postGate: boolean;
  activeIndex: number;
  activeStep: ParsedStepItem | null;
  activeSubstep: ParsedSubstep | null;
  round: number;
  foldedRounds: number;
  foldedLabel: string;
  noReview: boolean;
  autoReview: boolean;
  paused: boolean;
  steps: ParsedStepItem[];
}

function withPlanFallback(task?: TaskRecord | FoldedTaskRecord | null): Record<string, unknown> | null | undefined {
  if (!task || typeof task !== 'object') return task;
  if (!task.plan && Array.isArray(task.steps) && task.steps.length) {
    return { ...task, plan: task.steps };
  }
  return task;
}

export function parseTaskSteps(
  task?: TaskRecord | FoldedTaskRecord | null,
  lang: Lang | string = 'en',
): ParsedTaskSteps {
  const resolvedLang = normalizeLang(lang);
  return sharedTaskSteps(withPlanFallback(task), { lang: resolvedLang }) as unknown as ParsedTaskSteps;
}

export const taskSteps = parseTaskSteps;

export function isPostGateTask(task?: TaskRecord | null): boolean {
  const normalized = withPlanFallback(task);
  if (!normalized?.plan) return false;
  return sharedIsPostGateTask(normalized);
}

// ---- Task Dependencies & Topological Sorting --------------------------------

export interface TaskDepItem {
  id: string;
  number?: number;
  targetId: string;
  title: string;
  state: 'met' | 'waiting' | 'abandoned' | 'missing';
  status: string;
  isMet: boolean;
  isBroken: boolean;
  isReview: boolean;
  isReviewWorking: boolean;
  isBlocked: boolean;
  isWorking: boolean;
  clickable: boolean;
}

export interface ParsedTaskDeps {
  hasDeps: boolean;
  showAsWaiting: boolean;
  items: TaskDepItem[];
  metCount: number;
  total: number;
  progress: string;
  allMet: boolean;
  ready: boolean;
  broken: boolean;
}

function rawDepIds(task?: TaskRecord | null): string[] {
  if (!task) return [];
  const rawDeps = (task as Record<string, unknown>).deps;
  if (Array.isArray(rawDeps) && rawDeps.length > 0) {
    return rawDeps
      .map((d) => (typeof d === 'string' ? d.trim() : String((d as { id?: string })?.id ?? '').trim()))
      .filter(Boolean);
  }
  if (Array.isArray(task.depends_on)) {
    return task.depends_on.map((id) => String(id ?? '').trim()).filter(Boolean);
  }
  return [];
}

function reviewerActivity(
  task: FoldedTaskRecord,
  review: TaskRecord,
  terminals: HcTerminal[],
  live: Array<Record<string, unknown>> = [],
) {
  const term = terminalFor({ ...review, type: 'task' }, terminals, review.machine ?? task.machine);
  const closed = (CLOSED_STATUSES as readonly string[]).includes(review.status);
  const active = Boolean(term) && !closed && review.status !== 'paused' &&
    !(CLOSED_STATUSES as readonly string[]).includes(task.status) && task.status !== 'paused';
  const update = term && live.find(entry => entry.address === term.address);
  const latest = term && termStatusWord(update?.status)
    ? { ...term, status: update?.status } as HcTerminal
    : term;
  const status: ThreadAgentEntry['status'] = active ? terminalLiveStatus(latest) : closed ? 'done' : 'ended';
  return { term, active, status };
}

export function reviewWorking(
  task?: FoldedTaskRecord | null,
  terminals: HcTerminal[] = [],
  live: Array<Record<string, unknown>> = [],
): boolean {
  if (task?.status !== 'review' || task.cleanup || !task.review?.id) return false;
  return reviewerActivity(task, task.review, terminals, live).status === 'working';
}

export function parseTaskDeps(
  task: TaskRecord | null | undefined,
  allTasks: TaskRecord[] = [],
  terminals: HcTerminal[] = [],
  live: Array<Record<string, unknown>> = [],
): ParsedTaskDeps | null {
  return sharedTaskDependencies(task, allTasks, {
    terms: terminals as unknown as Array<Record<string, unknown>>,
    live,
  }) as ParsedTaskDeps | null;
}

export const taskDependencies = parseTaskDeps;

/**
 * Short dependency reference (`#338` whenever numbered; otherwise concise title/id, never a sprawling slug).
 */
export function formatDepRef(
  item: Partial<TaskDepItem> & { sourceId?: string } | null | undefined,
  resolveNumber?: ((id: string) => number | null | undefined) | null,
): string {
  if (!item || typeof item !== 'object') return '';
  const direct = formatTaskNumber(taskNumber(item));
  if (direct) return direct;
  if (typeof resolveNumber === 'function') {
    const resolved = formatTaskNumber(
      (item.targetId ? resolveNumber(item.targetId) : null) ||
        (item.id ? resolveNumber(item.id) : null) ||
        (item.sourceId ? resolveNumber(item.sourceId) : null),
    );
    if (resolved) return resolved;
  }
  const title = String(item.title ?? '').trim();
  if (title && title !== item.id && title !== item.sourceId) {
    return title.length > 14 ? `${title.slice(0, 13)}…` : title;
  }
  const id = String(item.id ?? '').trim();
  return id.length > 14 ? `${id.slice(0, 13)}…` : id;
}

// ---- Thread Sub-Agents (aligned with Herdr `mods/pm-project/model.js`) ------

export const AGENT_NAMES = [
  'Milo', 'Nora', 'Kira', 'Leo', 'Maya', 'Owen', 'Iris', 'Rex',
  'Ada', 'Toby', 'Zoe', 'Finn', 'Sage', 'Nova', 'Ezra', 'Luna',
  'Jude', 'Cleo', 'Otto', 'Vera', 'Theo', 'Nyx', 'Gale', 'Wren',
] as const;

function hashAgentSeed(seed: string): number {
  const s = String(seed || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * Deterministic short nickname per agent instance; linearly probes the pool
 * when `usedNames` is supplied so agents under the same task never share a name.
 */
export function agentDisplayName(seed: string, usedNames?: Set<string> | null): string {
  const baseIdx = hashAgentSeed(seed) % AGENT_NAMES.length;
  const used = usedNames instanceof Set ? usedNames : null;
  if (!used) return AGENT_NAMES[baseIdx];
  for (let step = 0; step < AGENT_NAMES.length; step += 1) {
    const cand = AGENT_NAMES[(baseIdx + step) % AGENT_NAMES.length];
    if (!used.has(cand)) {
      used.add(cand);
      return cand;
    }
  }
  let suffix = 2;
  while (used.has(`${AGENT_NAMES[baseIdx]} ${suffix}`)) suffix += 1;
  const fallback = `${AGENT_NAMES[baseIdx]} ${suffix}`;
  used.add(fallback);
  return fallback;
}

export type AgentActionKey =
  | 'code'
  | 'review'
  | 'merge'
  | 'triage'
  | 'probe'
  | 'design'
  | 'install'
  | 'cleanup'
  | 'test'
  | 'fix'
  | 'docs';

export const AGENT_ACTIONS: Readonly<
  Record<AgentActionKey, { zh: string; en: { doing: string; done: string; base: string } }>
> = {
  code: { zh: '编码', en: { doing: 'Coding', done: 'Coded', base: 'Code' } },
  review: { zh: '审查', en: { doing: 'Reviewing', done: 'Reviewed', base: 'Review' } },
  merge: { zh: '合入', en: { doing: 'Merging', done: 'Merged', base: 'Merge' } },
  triage: { zh: '排查', en: { doing: 'Triaging', done: 'Triaged', base: 'Triage' } },
  probe: { zh: '调研', en: { doing: 'Probing', done: 'Probed', base: 'Probe' } },
  design: { zh: '设计', en: { doing: 'Designing', done: 'Designed', base: 'Design' } },
  install: { zh: '安装', en: { doing: 'Installing', done: 'Installed', base: 'Install' } },
  cleanup: { zh: '清理', en: { doing: 'Cleaning', done: 'Cleaned', base: 'Cleanup' } },
  test: { zh: '测试', en: { doing: 'Testing', done: 'Tested', base: 'Test' } },
  fix: { zh: '修复', en: { doing: 'Fixing', done: 'Fixed', base: 'Fix' } },
  docs: { zh: '文档', en: { doing: 'Documenting', done: 'Documented', base: 'Docs' } },
};

const ACTION_RULES: Array<[AgentActionKey, RegExp]> = [
  ['review', /(?:^|[\s/:_-])(?:review|reviewer|audit|code[\s-]*review)(?:$|[\s/:_-])|审查|评审|复审/i],
  ['merge', /(?:^|[\s/:_-])(?:merge|merging|land|landing|cherry-pick)(?:$|[\s/:_-])|合入|合并|并入/i],
  ['triage', /(?:^|[\s/:_-])(?:triage|diagnos\w*|debug\w*|troubleshoot\w*)(?:$|[\s/:_-])|排查|诊断|定位根因|根因/i],
  ['install', /(?:^|[\s/:_-])(?:install\w*|deploy\w*|release\w*|publish\w*|upgrade\w*)(?:$|[\s/:_-])|安装|部署|发版|升级/i],
  ['cleanup', /(?:^|[\s/:_-])(?:cleanup|clean[\s-]*up|clean|prune|retire|gc|remove[\s-]*old)(?:$|[\s/:_-])|清理|回收|删旧/i],
  ['probe', /(?:^|[\s/:_-])(?:probe|research\w*|survey|investigat\w*|explor\w*|inspect\w*|scan\w*)(?:$|[\s/:_-])|调研|探查|查\s*mod|摸底|考察/i],
  ['design', /(?:^|[\s/:_-])(?:design\w*|mock\w*|mockup|wireframe|spec|architect\w*|prototype|comparison)(?:$|[\s/:_-])|设计|对比图|原型|草图|方案对比/i],
  ['test', /(?:^|[\s/:_-])(?:smoke|e2e|benchmark|verify|verif\w*|unittest|test(?:s|ing)?)(?:$|[\s/:_-])|冒烟|验证|单测|测试/i],
  ['docs', /(?:^|[\s/:_-])(?:docs?|readme|changelog|guide|manual)(?:$|[\s/:_-])|文档|手册|说明文档/i],
  ['fix', /(?:^|[\s/:_-])(?:fix|bugfix|hotfix|patch|repair)(?:$|[\s/:_-])|修复|修正|解决.*bug/i],
  ['code', /(?:^|[\s/:_-])(?:code|coding|impl\w*|build\w*|scaffold\w*|refactor\w*|feat)(?:$|[\s/:_-])|编码|实现|开发|重构/i],
];

function classifyActionText(
  text: string | null | undefined,
  opts: { preferCodeOverTest?: boolean; skipReview?: boolean } = {},
): AgentActionKey | '' {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  const hasCode =
    Boolean(opts.preferCodeOverTest) &&
    /(?:实现|开发|重构|新增|支持|内联|\bfeat\b|\bimpl\w*|\bbuild\w*)/i.test(raw);
  for (const [key, re] of ACTION_RULES) {
    if (opts.skipReview && key === 'review') continue;
    if (key === 'test' && hasCode) continue;
    if (re.test(raw)) return key;
  }
  return '';
}

export function inferAgentAction(opts: {
  role?: 'worker' | 'review' | 'helper';
  purpose?: string;
  helperName?: string;
  helperPrompt?: string;
  task?: FoldedTaskRecord | TaskRecord | null;
} = {}): AgentActionKey {
  const role = opts.role || 'worker';
  if (role === 'review') return 'review';
  if (role === 'helper') {
    if (opts.purpose === 'land') return 'merge';
    if (opts.purpose === 'triage') return 'triage';
    return classifyActionText(opts.helperName) || classifyActionText(opts.helperPrompt) || 'probe';
  }
  const subplan = (opts.task as Record<string, unknown> | null | undefined)?.subplan;
  const activeSub = (parsePlanItems(subplan) as Array<{ state?: string; text?: string }>).find(
    (item) => item.state === 'doing',
  );
  const fromStep = classifyActionText(activeSub?.text);
  if (fromStep) return fromStep;
  const titleText = [opts.task?.title, opts.task?.branch, opts.task?.id].filter(Boolean).join(' ');
  return classifyActionText(titleText, { preferCodeOverTest: true, skipReview: true }) || 'code';
}

export function agentActionTense(
  status?: string | null,
  opts: { ended?: boolean; taskStatus?: string } = {},
): 'doing' | 'done' | 'base' {
  const s = String(status ?? '').trim().toLowerCase();
  const ts = String(opts.taskStatus ?? '').trim().toLowerCase();
  if (!opts.ended && (s === 'working' || s === 'running')) return 'doing';
  if (s === 'done' || s === 'merged') return 'done';
  if (opts.ended && (ts === 'done' || ts === 'merged')) return 'done';
  return 'base';
}

export function agentActionLabel(
  lang: Lang | string,
  action: AgentActionKey,
  status: string = '',
  opts: { ended?: boolean; taskStatus?: string } = {},
): string {
  const entry = AGENT_ACTIONS[action] || AGENT_ACTIONS.code;
  if (normalizeLang(lang) === 'zh') return entry.zh;
  const tense = agentActionTense(status, opts);
  return entry.en[tense] || entry.en.base;
}

export interface ThreadAgentEntry {
  key: string;
  role: 'worker' | 'review' | 'helper';
  roleLabel: string;
  displayName: string;
  action: AgentActionKey;
  actionLabel: string;
  taskId: string;
  threadNumber?: number;
  targetId: string;
  name: string;
  nameSuffix: string;
  purpose?: 'land' | 'triage' | '';
  threadTitle: string;
  address: string;
  cwd: string;
  status: LiveStatus | 'merged' | 'ended';
  ended: boolean;
  kind: string;
  programKey: string;
  model: string;
  modelShort: string;
  effort: string;
  modelBadge: string;
  contextTokens: number;
  contextLabel: string;
}

export function threadAgentStateLabel(agent: ThreadAgentEntry, lang: Lang) {
  if (agent.status === 'offline' || agent.status === 'unknown') return t(lang, agent.status);
  return t(lang, `agentState_${agent.status === 'merged' ? 'done' : agent.status}`);
}

export interface ThreadAgentsGroup {
  active: ThreadAgentEntry[];
  ended: ThreadAgentEntry[];
  all: ThreadAgentEntry[];
  endedCount: number;
}

function helperTaskOf(term: HcTerminal | null | undefined): string {
  const lb = term?.labels;
  return String(lb?.['helper.task'] || lb?.['helper.of'] || '');
}

function helperPurpose(h: { name?: string } | null | undefined): 'land' | 'triage' | '' {
  const name = String(h?.name ?? '');
  if (name.startsWith('land-')) return 'land';
  if (name.startsWith('triage-')) return 'triage';
  return '';
}

function helperAddress(raw: unknown, machine?: string): string {
  const address = parsePaneAddress(String(raw || ''));
  if (!address) return '';
  if (!address.includes('/')) return machine ? `${machine}/${address}` : address;
  return splitMachineAddress(address).machine === (machine || '') ? address : '';
}

function resolveHelperTerminal(
  helper: HelperEntry,
  terms: HcTerminal[],
  machine: string | undefined,
  owner: string,
  taskIds?: string[],
) {
  const address = helperAddress(helper.terminal || helper.pane, machine);
  const compatible = ({ labels }: HcTerminal) => {
    if (labels?.pm || labels?.task) return false;
    if (labels?.helper && labels.helper !== helper.name) return false;
    if (labels?.['helper.of'] && labels['helper.of'] !== owner) return false;
    return !taskIds || !labels?.['helper.task'] || taskIds.includes(labels['helper.task']);
  };
  const labelled = helper.status === 'running' && helper.name && terms.find(term =>
    term.state === 'live' && term.labels?.helper === helper.name &&
    (taskIds ? helperTaskOf(term) : term.labels['helper.of'] === owner) && compatible(term));
  if (labelled) return { term: labelled, address: labelled.address };

  const recorded = terms.find(term => term.address === address);
  // A conflicting occupant invalidates the stored address, including for navigation.
  if (recorded && !compatible(recorded)) return { term: undefined, address: '' };
  return { term: recorded, address };
}

function pmHelperTask(
  h: HelperEntry,
  terms: HcTerminal[],
  machine: string | undefined,
  pmOwner: string,
): string {
  if (!h || typeof h !== 'object') return '';
  if (typeof h.for_task === 'string' && h.for_task) return h.for_task;
  const { term } = resolveHelperTerminal(h, terms, machine, pmOwner);
  const labelled = String(term?.labels?.['helper.task'] || '');
  if (labelled) return labelled;
  if (term?.labels?.helper) return '';
  if (!helperPurpose(h)) return '';
  const prompt = String(h.prompt ?? '');
  const m =
    /^PM approved merging task (\S+) \(/.exec(prompt) ||
    /\bfor task (\S+) \(/.exec(prompt) ||
    /（任务 (\S+?)：/.exec(prompt);
  return m ? m[1] : '';
}

function capWord(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
}

export function threadAgents(
  task: FoldedTaskRecord | null | undefined,
  opts: {
    terminals?: HcTerminal[];
    pmPane?: string;
    lang?: Lang | string;
    container?: boolean;
    pmHelpers?: HelperEntry[];
  } = {},
): ThreadAgentsGroup {
  const empty: ThreadAgentsGroup = { active: [], ended: [], all: [], endedCount: 0 };
  if (!task?.id) return empty;
  const lang = normalizeLang(opts.lang);
  const terms = Array.isArray(opts.terminals) ? opts.terminals : [];
  const pmPane = String(opts.pmPane ?? '');
  const container = Boolean(opts.container);
  const pmHelpers = Array.isArray(opts.pmHelpers) ? opts.pmHelpers : [];

  const shortModel = (engineObj: ReturnType<typeof taskEngine>, fallbackKind: string): string => {
    const chip = engineObj ? engineChip({ engine: engineObj } as unknown as TaskRecord, lang) : null;
    if (chip?.name) return chip.name;
    const lbl = engineObj ? engineLabel({ engine: engineObj }) : '';
    if (lbl) return lbl;
    return fallbackKind ? capWord(fallbackKind) : '';
  };

  const active: ThreadAgentEntry[] = [];
  const ended: ThreadAgentEntry[] = [];
  const usedNames = new Set<string>();
  const pushAgent = (entry: ThreadAgentEntry, isActive: boolean) => {
    if (isActive) active.push(entry);
    else ended.push(entry);
  };

  const taskOver = CLOSED_STATUSES.includes(task.status as (typeof CLOSED_STATUSES)[number]);
  const taskPaused = task.status === 'paused';
  const tNum = taskNumber(task) ?? undefined;
  const sourceId = task.sourceId || task.id;

  // 1. Primary worker
  if (!container) {
    const wTerm = terminalFor({ ...task, type: 'task' }, terms, task.machine);
    const wEngine = taskEngine(task);
    const wPane = String(task.pane ?? '');
    const ownPane = Boolean(wPane && (!pmPane || wPane !== pmPane));
    const hasWorker =
      Boolean(wTerm) ||
      Boolean(wEngine) ||
      Boolean(task.closed) ||
      Boolean((task as Record<string, unknown>).session) ||
      ownPane ||
      contextTokens(task.context_tokens) > 0;
    const skipUnstarted = task.status === 'proposed' && !wTerm && !wEngine && !ownPane;
    if (hasWorker && !skipUnstarted) {
      const isActive = Boolean(wTerm) && !taskOver && !taskPaused;
      const kind = normalizeSessionKind(
        String(wEngine?.kind || wTerm?.status?.app || (task as Record<string, unknown>).agent || ''),
      );
      const ctx = contextTokens(task.context_tokens);
      const badge = formatAgentModelEffort(wEngine, kind);
      const key = `worker:${task.id}`;
      const status: ThreadAgentEntry['status'] = isActive
        ? terminalLiveStatus(wTerm)
        : taskOver
          ? task.status === 'merged'
            ? 'merged'
            : task.status === 'done'
              ? 'done'
              : 'ended'
          : 'ended';
      const action = inferAgentAction({ role: 'worker', task });
      // For `review` tasks where the worker terminal already finished coding (or idle awaiting review),
      // align tense with Herdr (`Coded` when task is in review and worker is idle/done).
      const actionStatus =
        task.status === 'review' && (status === 'idle' || status === 'done') ? 'done' : status;
      pushAgent(
        {
          key,
          role: 'worker',
          roleLabel: t(lang, 'agentRole_worker'),
          displayName: agentDisplayName(key, usedNames),
          action,
          actionLabel: agentActionLabel(lang, action, actionStatus, {
            ended: !isActive,
            taskStatus: task.status,
          }),
          taskId: task.id,
          threadNumber: tNum,
          targetId: task.id,
          name: task.id,
          nameSuffix: '',
          threadTitle: task.title || task.id,
          address: isActive && wTerm ? wTerm.address : '',
          cwd: String(wTerm?.cwd || task.worktree || ''),
          status: isActive ? status : 'ended',
          ended: !isActive,
          kind,
          programKey: kind.toLowerCase(),
          model: shortModel(wEngine, kind),
          modelShort: badge.model,
          effort: badge.effort,
          modelBadge: badge.label,
          contextTokens: ctx,
          contextLabel: contextShort(ctx),
        },
        isActive,
      );
    }
  }

  // 2. Folded review agent
  if (task.review?.id) {
    const r = task.review;
    const { term: rTerm, active: isActive, status } = reviewerActivity(task, r, terms);
    const rEngine = taskEngine(r);
    const kind = normalizeSessionKind(
      String(rEngine?.kind || rTerm?.status?.app || (r as Record<string, unknown>).agent || ''),
    );
    const ctx = contextTokens(r.context_tokens);
    const badge = formatAgentModelEffort(rEngine, kind);
    const key = `review:${r.id}`;
    const action = inferAgentAction({ role: 'review', task: r });
    pushAgent(
      {
        key,
        role: 'review',
        roleLabel: t(lang, 'agentRole_review'),
        displayName: agentDisplayName(key, usedNames),
        action,
        actionLabel: agentActionLabel(lang, action, status, {
          ended: !isActive,
          taskStatus: r.status,
        }),
        taskId: task.id,
        threadNumber: tNum,
        targetId: r.id,
        name: r.id,
        nameSuffix: '',
        threadTitle: task.title || task.id,
        address: isActive && rTerm ? rTerm.address : '',
        cwd: String(rTerm?.cwd || r.worktree || task.worktree || ''),
        status,
        ended: !isActive,
        kind,
        programKey: kind.toLowerCase(),
        model: shortModel(rEngine, kind),
        modelShort: badge.model,
        effort: badge.effort,
        modelBadge: badge.label,
        contextTokens: ctx,
        contextLabel: contextShort(ctx),
      },
      isActive,
    );
  }

  // 3. Task helpers & PM helpers serving this task
  const seenHelperAddrs = new Set<string>();
  const seenHelperNames = new Set<string>();
  const ownHelpers = Array.isArray(task.helpers) ? task.helpers : [];
  const helperTerms = terms.filter(tm => splitMachineAddress(tm.address).machine === (task.machine || ''));
  const pmOwner = task.sourcePm || task.pm;
  const servingHelpers = pmHelpers.filter(h => {
    const owner = pmHelperTask(h, helperTerms, task.machine, h?.owner || pmOwner);
    return owner === task.id || owner === sourceId;
  });
  [...ownHelpers, ...servingHelpers].forEach((h, idx) => {
    if (!h || typeof h !== 'object') return;
    const hName = String(h.name ?? '');
    const expectedOwner = h.owner || (servingHelpers.includes(h) ? pmOwner : sourceId);
    const { term, address: addr } = resolveHelperTerminal(h, helperTerms, task.machine, expectedOwner, [task.id, sourceId]);
    const isActive = h.status === 'running' && !taskOver && !taskPaused &&
      (term ? term.state === 'live' : Boolean(addr) && !h.offline && h.live_state !== 'offline');
    if (isActive && addr && seenHelperAddrs.has(addr)) return;
    if (isActive && addr) seenHelperAddrs.add(addr);
    if (isActive && hName) seenHelperNames.add(hName);
    const hEngine =
      h.profile || h.kind || h.model || h.effort
        ? {
            profile: String(h.profile ?? ''),
            kind: String(h.kind ?? ''),
            model: String(h.model ?? ''),
            effort: String(h.effort ?? ''),
          }
        : null;
    const kind = normalizeSessionKind(String(h.kind || term?.status?.app || ''));
    const ctx = contextTokens(h.context_tokens);
    const purpose = helperPurpose({ name: hName });
    const badge = formatAgentModelEffort(hEngine, kind);
    const key = addr && isActive ? `helper:${task.id}:${addr}` : `helper:${task.id}:${hName || 'helper'}#${idx}`;
    const rawLive: ThreadAgentEntry['status'] = term
      ? terminalLiveStatus(term)
      : h.live_state === 'working' || h.live_state === 'blocked' || h.live_state === 'done' || h.live_state === 'idle'
        ? h.live_state
        : 'unknown';
    const status: ThreadAgentEntry['status'] = isActive ? rawLive : h.status === 'done' ? 'done' : 'ended';
    const action = inferAgentAction({
      role: 'helper',
      purpose,
      helperName: hName,
      helperPrompt: String(h.prompt ?? ''),
      task,
    });
    pushAgent(
      {
        key,
        role: 'helper',
        roleLabel: t(lang, 'agentRole_helper'),
        displayName: agentDisplayName(key, usedNames),
        action,
        actionLabel: agentActionLabel(lang, action, status, {
          ended: !isActive,
          taskStatus: String(h.status ?? ''),
        }),
        taskId: task.id,
        threadNumber: tNum,
        targetId: hName || addr || task.id,
        name: hName || addr || 'helper',
        nameSuffix: purpose ? t(lang, `${isActive ? 'helperDoing' : 'helperDid'}_${purpose}`) : hName,
        purpose,
        threadTitle: task.title || task.id,
        address: isActive ? addr : '',
        cwd: String(term?.cwd || task.worktree || ''),
        status,
        ended: !isActive,
        kind,
        programKey: kind.toLowerCase(),
        model: shortModel(hEngine, kind),
        modelShort: badge.model,
        effort: badge.effort,
        modelBadge: badge.label,
        contextTokens: ctx,
        contextLabel: contextShort(ctx),
      },
      isActive,
    );
  });

  // Live helper terminals not listed in ledger `task.helpers`
  for (const term of helperTerms) {
    const hTask = helperTaskOf(term);
    if (term.state !== 'live' || term.labels?.pm || term.labels?.task) continue;
    if (hTask !== task.id && hTask !== sourceId) continue;
    if (seenHelperAddrs.has(term.address)) continue;
    const hName = String(term.labels?.helper || term.address || '');
    if (hName && seenHelperNames.has(hName)) continue;
    seenHelperAddrs.add(term.address);
    const kind = normalizeSessionKind(String(term.status?.app || term.foreground?.name || ''));
    const purpose = helperPurpose({ name: term.labels?.helper });
    const badge = formatAgentModelEffort(null, kind);
    const key = `helper:${task.id}:${term.address}`;
    const status = toHelperLiveStatus(terminalLiveStatus(term));
    const action = inferAgentAction({
      role: 'helper',
      purpose,
      helperName: String(term.labels?.helper || ''),
      task,
    });
    pushAgent(
      {
        key,
        role: 'helper',
        roleLabel: t(lang, 'agentRole_helper'),
        displayName: agentDisplayName(key, usedNames),
        action,
        actionLabel: agentActionLabel(lang, action, status, { ended: false }),
        taskId: task.id,
        threadNumber: tNum,
        targetId: hName,
        name: hName,
        nameSuffix: purpose ? t(lang, `helperDoing_${purpose}`) : String(term.labels?.helper || ''),
        purpose,
        threadTitle: task.title || task.id,
        address: term.address,
        cwd: String(term.cwd || task.worktree || ''),
        status,
        ended: false,
        kind,
        programKey: kind.toLowerCase(),
        model: kind ? capWord(kind) : '',
        modelShort: badge.model,
        effort: badge.effort,
        modelBadge: badge.label,
        contextTokens: 0,
        contextLabel: '',
      },
      true,
    );
  }

  return {
    active,
    ended,
    all: [...active, ...ended],
    endedCount: ended.length,
  };
}

/**
 * Single-worker inline vs multi-agent compact sub-rows (aligned with Herdr `threadAgentLayout`):
 * - Exactly 1 active agent and it is the primary worker -> inline clickable chip on the task row.
 * - >= 2 active agents (e.g. worker + reviewer/helper) or a single active non-worker -> compact sub-rows.
 */
export function threadAgentLayout(agents?: ThreadAgentsGroup | null): {
  inlineWorker: ThreadAgentEntry | null;
  subAgents: ThreadAgentEntry[];
  ended: ThreadAgentEntry[];
} {
  const active = Array.isArray(agents?.active) ? agents.active : [];
  const ended = Array.isArray(agents?.ended) ? agents.ended : [];
  const inlineWorker = active.length === 1 && active[0]?.role === 'worker' ? active[0] : null;
  const subAgents = inlineWorker ? [] : active;
  return { inlineWorker, subAgents, ended };
}

export const RECENT_HELPER_WINDOW_MS = 24 * 60 * 60 * 1000;
const ENDED_HELPER_STATUSES_SET = new Set([
  'done',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'timed_out',
  'timeout',
  'stopped',
  'ended',
  'abandoned',
  'closed',
]);

export interface ProjectHelperItem {
  key: string;
  name: string;
  displayName: string;
  roleLabel: string;
  actionLabel: string;
  status: 'working' | 'blocked' | 'idle' | 'done' | 'ended' | 'unknown';
  active: boolean;
  terminalAddress: string;
  shortAddress: string;
  taskId: string;
  taskTitle: string;
  taskNumTag: string;
  threadAgentKey: string;
  kind: string;
  modelBadge: string;
  started: string;
  ended: string;
  sortMs: number;
  record: HelperEntry | null;
}

export interface ProjectHelpersSummary {
  active: ProjectHelperItem[];
  recentEnded: ProjectHelperItem[];
  all: ProjectHelperItem[];
  activeCount: number;
  blockedCount: number;
  workingCount: number;
  pillStatus: 'blocked' | 'working' | 'idle' | 'done' | null;
}

function isHelperEntryEnded(h: HelperEntry | null | undefined): boolean {
  if (!h) return true;
  if (h.ended) return true;
  return ENDED_HELPER_STATUSES_SET.has(String(h.status ?? '').trim().toLowerCase());
}

function shortHcDisplay(addr: string): string {
  if (!addr) return '';
  const tail = splitMachineAddress(addr).pane || addr;
  return tail ? `hc:${tail}` : '';
}

function toHelperLiveStatus(st: LiveStatus): ProjectHelperItem['status'] {
  return st === 'offline' ? 'ended' : st;
}

function helperStatusPriority(status: ProjectHelperItem['status']): number {
  if (status === 'blocked') return 0;
  if (status === 'working') return 1;
  if (status === 'idle') return 2;
  if (status === 'unknown') return 3;
  return 4;
}

/**
 * Collects active and recently ended Helpers for a project (standalone PM helpers,
 * open-task helpers, and live unrecorded helper terminals) for mobile/workbench display.
 */
export function collectProjectHelpers(
  activePm: PmRecord | null | undefined,
  tasks: TaskRecord[] = [],
  terminals: HcTerminal[] = [],
  opts: {
    lang?: Lang | string;
    nowMs?: number;
    clockOffsetMs?: number;
    recentWindowMs?: number;
    maxRecentEnded?: number;
  } = {},
): ProjectHelpersSummary {
  const empty: ProjectHelpersSummary = {
    active: [],
    recentEnded: [],
    all: [],
    activeCount: 0,
    blockedCount: 0,
    workingCount: 0,
    pillStatus: null,
  };
  if (!activePm) return empty;

  const lang = normalizeLang(opts.lang);
  const nowMs = opts.nowMs ?? Date.now();
  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  const recentWindowMs = opts.recentWindowMs ?? RECENT_HELPER_WINDOW_MS;
  const maxRecentEnded = opts.maxRecentEnded ?? 10;

  const machine = activePm.machine || '';
  const allTerms = Array.isArray(terminals) ? terminals : [];
  const machineTerms = allTerms.filter(
    (tm) => tm && splitMachineAddress(tm.address).machine === machine,
  );

  const pmSlugClean = String(activePm.slug || activePm.project || '')
    .replace(/^pm-/, '')
    .trim();
  const unprefixedPmName =
    machine && activePm.name.startsWith(`${machine}/`)
      ? activePm.name.slice(machine.length + 1)
      : activePm.name;
  const pmOwner =
    activePm.sourceName || unprefixedPmName || (pmSlugClean ? `pm-${pmSlugClean}` : '');
  const pmOwners = new Set(
    [
      activePm.name,
      unprefixedPmName,
      activePm.sourceName,
      activePm.slug,
      activePm.project,
      pmSlugClean ? `pm-${pmSlugClean}` : '',
    ]
      .map((s) => String(s ?? '').trim())
      .filter(Boolean),
  );
  const pmPaneAddr = helperAddress(activePm.terminal || activePm.pane, machine);
  const pmLiveTerm = terminalFor({ ...activePm, type: 'pm' }, machineTerms, machine);
  const pmParentIds = new Set<string>(
    [pmPaneAddr, pmLiveTerm?.address, splitMachineAddress(pmPaneAddr).pane, splitMachineAddress(pmLiveTerm?.address || '').pane]
      .map((s) => String(s ?? '').trim())
      .filter(Boolean),
  );

  const projectTasks = (Array.isArray(tasks) ? tasks : []).filter((tk) => {
    if (!tk?.id) return false;
    if (tk.pm && tk.pm === activePm.name) return true;
    if (activePm.sourceName && tk.sourcePm === activePm.sourceName) return true;
    return !tk.pm;
  });

  const isTaskOver = (tk: TaskRecord | null | undefined): boolean =>
    Boolean(tk && CLOSED_STATUSES.includes(tk.status as (typeof CLOSED_STATUSES)[number]));

  const taskByKey = new Map<string, TaskRecord>();
  const openTasks: TaskRecord[] = [];
  for (const tk of projectTasks) {
    taskByKey.set(tk.id, tk);
    if (tk.sourceId) taskByKey.set(tk.sourceId, tk);
    if (!isTaskOver(tk)) openTasks.push(tk);
  }

  const activeItems: ProjectHelperItem[] = [];
  const endedItems: ProjectHelperItem[] = [];
  const seenActiveAddrs = new Set<string>();
  const seenActiveOwnerNames = new Set<string>();
  const seenEndedSigs = new Set<string>();
  const usedDisplayNames = new Set<string>();

  const toTimestampMs = (raw?: string): number => {
    const s = String(raw ?? '').trim();
    if (!s) return 0;
    return eventTimeUtcMs({ at: s }, clockOffsetMs);
  };

  const pushHelperRecord = (
    h: HelperEntry,
    idx: number,
    ownerTask: TaskRecord | null,
    expectedOwner: string,
  ) => {
    if (!h || typeof h !== 'object') return;
    const hName = String(h.name ?? '').trim();
    const taskIds = ownerTask
      ? [ownerTask.id, ...(ownerTask.sourceId ? [ownerTask.sourceId] : [])]
      : undefined;
    const { term, address: addr } = resolveHelperTerminal(
      h,
      machineTerms,
      machine,
      h.owner || expectedOwner,
      taskIds,
    );
    const taskClosedOrPaused = ownerTask
      ? isTaskOver(ownerTask) || ownerTask.status === 'paused'
      : false;
    const endedByRecord = isHelperEntryEnded(h);
    const runningStatus = String(h.status ?? '').trim().toLowerCase() === 'running';
    const liveTerm = term && term.state === 'live' ? term : undefined;
    const isActive =
      !endedByRecord &&
      runningStatus &&
      (!taskClosedOrPaused || Boolean(liveTerm)) &&
      (liveTerm ? true : Boolean(addr) && !h.offline && h.live_state !== 'offline');

    const ownerScope = ownerTask?.id || 'pm';
    if (isActive) {
      if (addr && seenActiveAddrs.has(addr)) return;
      if (hName && seenActiveOwnerNames.has(`${ownerScope}::${hName}`)) return;
      if (addr) seenActiveAddrs.add(addr);
      if (hName) seenActiveOwnerNames.add(`${ownerScope}::${hName}`);
    } else {
      const endedMs = toTimestampMs(h.ended || h.started);
      if (endedMs > 0 && nowMs - endedMs > recentWindowMs) return;
      const sig = `${ownerScope}::${hName}::${addr}::${h.started || ''}::${h.ended || ''}`;
      if (seenEndedSigs.has(sig)) return;
      seenEndedSigs.add(sig);
    }

    const hEngine =
      h.profile || h.kind || h.model || h.effort
        ? {
            profile: String(h.profile ?? ''),
            kind: String(h.kind ?? ''),
            model: String(h.model ?? ''),
            effort: String(h.effort ?? ''),
          }
        : null;
    const kind = normalizeSessionKind(String(h.kind || liveTerm?.status?.app || ''));
    const purpose = helperPurpose({ name: hName });
    const badge = formatAgentModelEffort(hEngine, kind);
    const rawLive: ProjectHelperItem['status'] = liveTerm
      ? toHelperLiveStatus(terminalLiveStatus(liveTerm))
      : h.live_state === 'working' ||
          h.live_state === 'blocked' ||
          h.live_state === 'done' ||
          h.live_state === 'idle'
        ? h.live_state
        : 'unknown';
    const status: ProjectHelperItem['status'] = isActive
      ? rawLive
      : String(h.status ?? '').trim().toLowerCase() === 'done'
        ? 'done'
        : 'ended';
    const key =
      addr && isActive
        ? `helper:${ownerScope}:${addr}`
        : `helper:${ownerScope}:${hName || 'helper'}#${idx}`;
    const action = inferAgentAction({
      role: 'helper',
      purpose,
      helperName: hName,
      helperPrompt: String(h.prompt ?? ''),
      task: ownerTask,
    });
    const sortMs = toTimestampMs(isActive ? h.started : h.ended || h.started);
    const item: ProjectHelperItem = {
      key,
      name: hName || shortHcDisplay(addr) || 'helper',
      displayName: hName || agentDisplayName(key, usedDisplayNames),
      roleLabel: t(lang, 'agentRole_helper'),
      actionLabel: agentActionLabel(lang, action, status, {
        ended: !isActive,
        taskStatus: String(h.status ?? ''),
      }),
      status,
      active: isActive,
      terminalAddress: addr || '',
      shortAddress: shortHcDisplay(addr),
      taskId: ownerTask?.id || '',
      taskTitle: ownerTask?.title || '',
      taskNumTag: ownerTask ? formatTaskNumber(ownerTask) : '',
      threadAgentKey: ownerTask ? key : '',
      kind,
      modelBadge: badge.label || (kind ? capWord(kind) : ''),
      started: String(h.started ?? ''),
      ended: String(h.ended ?? ''),
      sortMs,
      record: h,
    };
    if (isActive) activeItems.push(item);
    else endedItems.push(item);
  };

  // 1. PM helpers (standalone + task-serving helpers recorded on PM)
  const pmHelpers = Array.isArray(activePm.helpers) ? activePm.helpers : [];
  pmHelpers.forEach((h, idx) => {
    if (!h || typeof h !== 'object') return;
    const forTaskId = pmHelperTask(h, machineTerms, machine, h.owner || pmOwner);
    const ownerTask = forTaskId ? taskByKey.get(forTaskId) ?? null : null;
    // Skip ended helpers attached to already-closed tasks to avoid stale clutter
    if (ownerTask && isTaskOver(ownerTask) && isHelperEntryEnded(h)) return;
    pushHelperRecord(h, idx, ownerTask, pmOwner);
  });

  // 2. Open tasks' own helpers
  for (const tk of openTasks) {
    const tkHelpers = Array.isArray(tk.helpers) ? tk.helpers : [];
    const sourceId = tk.sourceId || tk.id;
    tkHelpers.forEach((h, idx) => {
      pushHelperRecord(h, idx, tk, sourceId);
    });
  }

  // 3. Live helper terminals not yet listed in ledger `pm.helpers` / `task.helpers`
  for (const term of machineTerms) {
    if (!term || term.state !== 'live' || !term.address) continue;
    if (term.labels?.pm || term.labels?.task) continue;
    const lb = term.labels;
    const hasHelperLabel = Boolean(lb?.helper || lb?.['helper.of'] || lb?.['helper.task']);
    if (!hasHelperLabel) continue;
    if (seenActiveAddrs.has(term.address)) continue;

    const hTaskLabel = String(lb?.['helper.task'] || '').trim();
    const hOfLabel = String(lb?.['helper.of'] || '').trim();
    const matchedTask =
      (hTaskLabel ? taskByKey.get(hTaskLabel) : undefined) ??
      (hOfLabel ? taskByKey.get(hOfLabel) : undefined) ??
      null;
    if (matchedTask && isTaskOver(matchedTask)) continue;

    const belongsToPm =
      Boolean(hOfLabel && pmOwners.has(hOfLabel)) ||
      Boolean(term.parent && pmParentIds.has(String(term.parent).trim()));
    if (!matchedTask && !belongsToPm) continue;

    const ownerScope = matchedTask?.id || 'pm';
    const hName = String(lb?.helper || '').trim();
    if (hName && seenActiveOwnerNames.has(`${ownerScope}::${hName}`)) continue;
    seenActiveAddrs.add(term.address);
    if (hName) seenActiveOwnerNames.add(`${ownerScope}::${hName}`);

    const kind = normalizeSessionKind(String(term.status?.app || term.foreground?.name || ''));
    const purpose = helperPurpose({ name: hName });
    const badge = formatAgentModelEffort(null, kind);
    const status = toHelperLiveStatus(terminalLiveStatus(term));
    const key = `helper:${ownerScope}:${term.address}`;
    const action = inferAgentAction({
      role: 'helper',
      purpose,
      helperName: hName,
      task: matchedTask,
    });
    activeItems.push({
      key,
      name: hName || shortHcDisplay(term.address) || 'helper',
      displayName: hName || agentDisplayName(key, usedDisplayNames),
      roleLabel: t(lang, 'agentRole_helper'),
      actionLabel: agentActionLabel(lang, action, status, { ended: false }),
      status,
      active: true,
      terminalAddress: term.address,
      shortAddress: shortHcDisplay(term.address),
      taskId: matchedTask?.id || '',
      taskTitle: matchedTask?.title || '',
      taskNumTag: matchedTask ? formatTaskNumber(matchedTask) : '',
      threadAgentKey: matchedTask ? key : '',
      kind,
      modelBadge: badge.label || (kind ? capWord(kind) : ''),
      started: '',
      ended: '',
      sortMs: nowMs,
      record: null,
    });
  }

  activeItems.sort(
    (a, b) =>
      helperStatusPriority(a.status) - helperStatusPriority(b.status) ||
      b.sortMs - a.sortMs ||
      a.name.localeCompare(b.name),
  );
  endedItems.sort((a, b) => b.sortMs - a.sortMs || a.name.localeCompare(b.name));
  const recentEnded = endedItems.slice(0, maxRecentEnded);

  const blockedCount = activeItems.filter((h) => h.status === 'blocked').length;
  const workingCount = activeItems.filter((h) => h.status === 'working').length;
  const pillStatus: ProjectHelpersSummary['pillStatus'] =
    blockedCount > 0
      ? 'blocked'
      : workingCount > 0
        ? 'working'
        : activeItems.length > 0
          ? 'idle'
          : recentEnded.length > 0
            ? 'done'
            : null;

  return {
    active: activeItems,
    recentEnded,
    all: [...activeItems, ...recentEnded],
    activeCount: activeItems.length,
    blockedCount,
    workingCount,
    pillStatus,
  };
}

/**
 * Responsive parts inside the inline single-worker chip (aligned with Herdr `inlineAgentBadgeParts`):
 * - >= 340px effective width: name · action · model·effort
 * - 300..339px: name · modelShort
 * - 270..299px: name only
 * - < 270px: icon-only
 */
export function inlineAgentBadgeParts(
  agent: Pick<ThreadAgentEntry, 'displayName' | 'actionLabel' | 'modelBadge' | 'modelShort' | 'model'> | null | undefined,
  width: number = 0,
  opts: { inEpic?: boolean } = {},
): { name: string; action: string; model: string } {
  const name = String(agent?.displayName ?? '').trim();
  const action = String(agent?.actionLabel ?? '').trim();
  const fullModel = String(agent?.modelBadge || agent?.model || '').trim();
  const shortModel = String(agent?.modelShort || agent?.model || '').trim();
  const w = Number(width) || 0;
  const eff = w > 0 ? w - (opts.inEpic ? 28 : 0) : 999;
  if (eff < 270) return { name: '', action: '', model: '' };
  if (eff < 300) {
    if (name) return { name, action: '', model: '' };
    return { name: '', action: '', model: shortModel || fullModel };
  }
  if (eff < 340) return { name, action: '', model: shortModel || fullModel };
  return { name, action, model: fullModel || shortModel };
}

export function inlineAgentBadgeText(
  agent: Pick<ThreadAgentEntry, 'displayName' | 'actionLabel' | 'modelBadge' | 'modelShort' | 'model'> | null | undefined,
  width: number = 0,
  opts: { inEpic?: boolean } = {},
): string {
  const p = inlineAgentBadgeParts(agent, width, opts);
  return [p.name, p.action, p.model].filter(Boolean).join(' · ');
}

function openRank(task: Partial<TaskRecord>): number {
  const answered = task.status === 'blocked' && Boolean(task.answered);
  if (task.status === 'blocked' && !answered) return 0;
  if (isPostGateTask(task as TaskRecord)) return 1;
  if (task.status === 'review') return 2;
  if (answered) return 3;
  if (task.status === 'in_progress' && !disconnected(task)) return 4;
  if (disconnected(task)) return 5;
  if (task.status === 'paused') return 6;
  return 7;
}

/**
 * Wave-based topological sort for sibling tasks:
 * - Preserves status urgency rank buckets.
 * - Orders `depends_on` prerequisites ahead of dependents within each bucket.
 * - Orders ready `proposed` tasks ahead of waiting ones.
 * - Safely breaks dependency cycles without infinite loops.
 */
export function sortChildTasks<T>(
  items: T[],
  allTasks: TaskRecord[] = [],
  metaOf: (item: T) => { task: TaskRecord; rank?: number; updated?: string } = (item) => {
    const tk = item as unknown as TaskRecord;
    return { task: tk, rank: openRank(tk), updated: String(tk?.updated ?? '') };
  },
): T[] {
  const list = Array.isArray(items) ? items : [];
  if (list.length <= 1) return [...list];

  interface BucketEntry {
    item: T;
    task: TaskRecord;
    rank: number;
    updated: string;
    index: number;
    ready?: boolean;
  }

  const byRank = new Map<number, BucketEntry[]>();
  list.forEach((item, index) => {
    const meta = metaOf(item);
    const task = meta.task;
    const rank = Number.isFinite(meta.rank) ? (meta.rank as number) : openRank(task || {});
    const updated = String(meta.updated ?? task?.updated ?? '');
    const bucket = byRank.get(rank) || [];
    bucket.push({ item, task, rank, updated, index });
    byRank.set(rank, bucket);
  });

  const sortedRanks = [...byRank.keys()].sort((a, b) => a - b);
  const result: T[] = [];

  for (const rank of sortedRanks) {
    const entries = byRank.get(rank) || [];
    if (entries.length <= 1) {
      if (entries.length === 1) result.push(entries[0].item);
      continue;
    }

    const isProposed = rank === 7;
    if (isProposed) {
      for (const e of entries) {
        const deps = parseTaskDeps(e.task, allTasks);
        e.ready = !deps || deps.allMet;
      }
    }

    const n = entries.length;
    const findSiblingIndex = (depId: string, taskMachine: string): number => {
      const namespaced = taskMachine ? `${taskMachine}/${depId}` : depId;
      for (let i = 0; i < n; i++) {
        const tk = entries[i].task;
        if (!tk) continue;
        if (tk.id === depId || tk.id === namespaced || ((tk.machine || '') === taskMachine && tk.sourceId === depId)) {
          return i;
        }
      }
      return -1;
    };

    const adj: number[][] = Array.from({ length: n }, () => []);
    const inDegree = new Int32Array(n);

    for (let v = 0; v < n; v++) {
      const task = entries[v].task;
      const taskMachine = task?.machine || '';
      const seenEdges = new Set<number>();
      for (const depId of rawDepIds(task)) {
        const u = findSiblingIndex(depId, taskMachine);
        if (u < 0 || u === v || seenEdges.has(u)) continue;
        seenEdges.add(u);
        adj[u].push(v);
        inDegree[v]++;
      }
    }

    const compare = isProposed
      ? (a: BucketEntry, b: BucketEntry): number => {
          if (a.ready !== b.ready) return a.ready ? -1 : 1;
          const aNum = taskNumber(a.task);
          const bNum = taskNumber(b.task);
          if (aNum !== null && bNum !== null && aNum !== bNum) return aNum - bNum;
          const aCreated = String(a.task?.created ?? '');
          const bCreated = String(b.task?.created ?? '');
          if (aCreated && bCreated && aCreated !== bCreated) return aCreated.localeCompare(bCreated);
          if (a.updated !== b.updated) return a.updated.localeCompare(b.updated);
          return a.index - b.index;
        }
      : (a: BucketEntry, b: BucketEntry): number =>
          b.updated.localeCompare(a.updated) || a.index - b.index;

    const placed = new Uint8Array(n);
    let placedCount = 0;

    const drainWaves = (initialWave: number[]) => {
      let wave = initialWave;
      while (wave.length > 0) {
        wave.sort((i, j) => compare(entries[i], entries[j]));
        const nextWave: number[] = [];
        for (const u of wave) {
          if (placed[u]) continue;
          placed[u] = 1;
          placedCount++;
          result.push(entries[u].item);
          for (const v of adj[u]) {
            if (placed[v]) continue;
            inDegree[v]--;
            if (inDegree[v] === 0) nextWave.push(v);
          }
        }
        wave = nextWave;
      }
    };

    const startWave: number[] = [];
    for (let i = 0; i < n; i++) {
      if (inDegree[i] === 0) startWave.push(i);
    }
    drainWaves(startWave);

    while (placedCount < n) {
      let best = -1;
      for (let i = 0; i < n; i++) {
        if (placed[i]) continue;
        if (
          best < 0 ||
          inDegree[i] < inDegree[best] ||
          (inDegree[i] === inDegree[best] && compare(entries[i], entries[best]) < 0)
        ) {
          best = i;
        }
      }
      if (best < 0) break;
      placed[best] = 1;
      placedCount++;
      result.push(entries[best].item);
      const unlocked: number[] = [];
      for (const v of adj[best]) {
        if (placed[v]) continue;
        inDegree[v]--;
        if (inDegree[v] <= 0) unlocked.push(v);
      }
      if (unlocked.length > 0) drainWaves(unlocked);
    }
  }

  return result;
}

// ---- Grouped Project Threads & Parent/Sub-Task Tree -------------------------

export type ThreadBucketName = 'waiting' | 'review' | 'working' | 'paused' | 'proposed' | 'finished' | 'archived';

export interface ProjectThreadRow {
  id: string;
  task: string;
  number: number | null;
  numTag: string;
  title: string;
  status: string;
  statusText: string;
  group: ThreadBucketName;
  tone: ThreadTone;
  waiting: boolean;
  answered: boolean;
  working: boolean;
  liveStatus: LiveStatus;
  reviewWorking: boolean;
  offline: boolean;
  closed: boolean;
  branch: string;
  commit: string;
  folderAlias: string;
  reviewModel: string;
  latest: string;
  updated: string;
  modelBadge: string;
  contextTokens: number;
  steps: ParsedTaskSteps | null;
  deps: ParsedTaskDeps | null;
  raw: FoldedTaskRecord;
}

export function threadListDeps(row: ProjectThreadRow): ParsedTaskDeps | null {
  return (row.group === 'proposed' || row.group === 'waiting') && !row.deps?.allMet
    ? row.deps
    : null;
}

export function threadDotStatus(row: ProjectThreadRow): LiveStatus | 'review' | 'finished' | 'paused' | 'proposed' {
  if (row.group === 'finished' || row.group === 'archived') return 'finished';
  if (row.group === 'waiting') return 'blocked';
  if (row.group === 'paused' || row.group === 'proposed') return row.group;
  if (row.group === 'review' || row.status === 'review') return 'review';
  return row.liveStatus;
}

export interface GroupedProjectThreads {
  waiting: ProjectThreadRow[];
  review: ProjectThreadRow[];
  working: ProjectThreadRow[];
  paused: ProjectThreadRow[];
  proposed: ProjectThreadRow[];
  finished: ProjectThreadRow[];
  archived: ProjectThreadRow[];
}

function taskLiveStatus(task: FoldedTaskRecord, agents: ThreadAgentsGroup): LiveStatus {
  const members = agents.active.filter(a => a.role !== 'review');
  if (members.some(a => a.status === 'blocked')) return 'blocked';
  if (members.some(a => a.status === 'working')) return 'working';
  const worker = members.find(a => a.role === 'worker');
  if (worker && worker.status !== 'ended' && worker.status !== 'merged') return worker.status;
  return disconnected(task) ? 'offline' : 'unknown';
}

function latestTaskNote(task: FoldedTaskRecord, lang: Lang): string {
  const direct = typeof task.latest === 'string' ? task.latest : '';
  if (direct) return logText(lang, direct, task.status === 'blocked');
  if (Array.isArray(task.log) && task.log.length > 0) {
    const last = task.log[task.log.length - 1];
    const raw = typeof last === 'string' ? last : String(last?.text ?? last?.note ?? '');
    return logText(lang, raw, task.status === 'blocked');
  }
  return '';
}

function buildThreadRow(
  task: FoldedTaskRecord,
  allTasks: FoldedTaskRecord[],
  terminals: HcTerminal[],
  lang: Lang,
  agents?: ThreadAgentsGroup,
  pmHelpers?: HelperEntry[],
): ProjectThreadRow {
  const num = taskNumber(task);
  const numTag = formatTaskNumber(num);
  const answered = task.status === 'blocked' && Boolean(task.answered);
  const cleanup = Boolean(task.cleanup);
  const steps = task.plan || (Array.isArray(task.steps) && task.steps.length) ? parseTaskSteps(task, lang) : null;
  const deps = parseTaskDeps(task, allTasks, terminals);
  const postGate = Boolean(steps?.postGate);

  let group: ThreadBucketName;
  if (taskBucket(task) !== 'open') {
    group = 'finished';
  } else if (task.status === 'blocked' && !answered) {
    group = 'waiting';
  } else if (task.status === 'review' && !postGate) {
    group = 'review';
  } else if (task.status === 'paused') {
    group = 'paused';
  } else if (task.status === 'proposed') {
    group = 'proposed';
  } else {
    group = 'working';
  }

  const liveStatus = group === 'working'
    ? taskLiveStatus(task, agents ?? threadAgents(task, { terminals, pmHelpers, lang }))
    : 'unknown';
  const offline = group === 'working' ? liveStatus === 'offline' : disconnected(task);
  const closed = isClosedTask(task) && (group !== 'working' || offline);
  const rowTone: ThreadTone = postGate ? 'running' : tone(task.status, cleanup, offline, answered);
  const revWork = agents
    ? task.status === 'review' && !task.cleanup && agents.active.some(a => a.role === 'review' && a.status === 'working')
    : reviewWorking(task, terminals);
  const liveWork = group === 'working' && liveStatus === 'working';
  const modelInfo = formatAgentModelEffort(task.status === 'review' && task.review ? task.review : task);
  const reviewModelInfo = task.review ? formatAgentModelEffort(task.review) : null;
  const folderAlias = String(
    (task as Record<string, unknown>).folder_alias ??
      (task as Record<string, unknown>).folderAlias ??
      '',
  ).trim();
  const rawCommit = String(
    (task.landed as { commit?: string } | undefined)?.commit ?? task.commit ?? '',
  ).trim();
  const commit = /^[0-9a-f]{7,40}$/i.test(rawCommit) ? rawCommit.slice(0, 7) : '';

  return {
    id: task.id,
    task: task.id,
    number: num,
    numTag,
    title: task.title || task.id,
    status: task.status || 'in_progress',
    statusText: statusLabel(lang, task.status, cleanup, offline, answered, closed),
    group,
    tone: rowTone,
    waiting: group === 'waiting',
    answered,
    working: liveWork,
    liveStatus,
    reviewWorking: revWork,
    offline,
    closed,
    branch: String(task.branch ?? ''),
    commit,
    folderAlias,
    reviewModel: reviewModelInfo?.model || '',
    latest: latestTaskNote(task, lang),
    updated: String(task.updated ?? ''),
    modelBadge: modelInfo.label,
    contextTokens: contextTokens(task.context_tokens),
    steps,
    deps,
    raw: task,
  };
}

function archiveIndex(pm: PmRecord | string | null | undefined, tasks: TaskRecord[]): Map<string, ArchivedTaskPreview> {
  if (!pm) return new Map(tasks.filter(t => taskBucket(t) === 'archived').map(t => [t.id, t]));
  const project = typeof pm === 'string' ? { name: pm } : pm;
  return projectArchiveIndex(project, tasks);
}

function archiveRows(
  archive: Map<string, ArchivedTaskPreview>,
  pm: PmRecord | string | null | undefined,
  folded: FoldedTaskRecord[],
  terminals: HcTerminal[],
  lang: Lang,
): ProjectThreadRow[] {
  const pmRecord = typeof pm === 'object' ? pm : null;
  const liveById = new Map(folded.map(task => [task.id, task]));
  return Array.from(archive.values()).slice(0, 50).map(preview => {
    const task = {
      machine: pmRecord?.machine,
      sourceId: pmRecord?.machine ? preview.id.slice(pmRecord.machine.length + 1) : preview.id,
      ...liveById.get(preview.id),
      ...preview,
      pm: (typeof pm === 'string' ? pm : pm?.name) || liveById.get(preview.id)?.pm || '',
    };
    return { ...buildThreadRow(task, folded, terminals, lang), group: 'archived' };
  });
}

export function groupProjectThreads(
  tasks: TaskRecord[] = [],
  terminals: HcTerminal[] = [],
  pm?: PmRecord | string | null,
  opts: { lang?: Lang | string; events?: LedgerEvent[] } = {},
): GroupedProjectThreads {
  const lang = normalizeLang(opts.lang);
  const pmName = typeof pm === 'string' ? pm : String(pm?.name ?? '');
  const folded = foldReviews(tasks);
  const mine = folded.filter(tk => tk && (!pmName || tk.pm === pmName));
  const archive = archiveIndex(pm, tasks);

  const openTasks = sortChildTasks(
    mine.filter(tk => taskBucket(tk, archive) === 'open'),
    folded,
  );
  const finishedTasks = mine
    .filter(tk => taskBucket(tk, archive) === 'finished')
    .sort((a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? '')));

  const out: GroupedProjectThreads = {
    waiting: [],
    review: [],
    working: [],
    paused: [],
    proposed: [],
    archived: archiveRows(archive, pm, folded, terminals, lang),
    finished: finishedTasks.map((tk) => buildThreadRow(tk, folded, terminals, lang)),
  };

  for (const tk of openTasks) {
    const row = buildThreadRow(tk, folded, terminals, lang, undefined, typeof pm === 'object' ? pm?.helpers : undefined);
    out[row.group].push(row);
  }

  return out;
}

export interface TaskTreeNode extends ProjectThreadRow {
  parent: string;
  container: boolean;
  children: TaskTreeNode[];
  finishedChildren: ProjectThreadRow[];
  agents: ThreadAgentsGroup;
  summary: {
    waiting: number;
    review: number;
    working: number;
    offline: number;
    paused: number;
    proposed: number;
    done: number;
  } | null;
}

export function buildTaskTree(
  tasks: TaskRecord[] = [],
  terminals: HcTerminal[] = [],
  pm?: PmRecord | string | null,
  opts: { lang?: Lang | string; retiredParts?: TaskRecord[] } = {},
): { roots: TaskTreeNode[]; finished: ProjectThreadRow[]; archived: ProjectThreadRow[]; archivedCount: number } {
  const lang = normalizeLang(opts.lang);
  const pmName = typeof pm === 'string' ? pm : String(pm?.name ?? '');
  const pmPane = typeof pm === 'object' && pm ? String(pm.pane ?? '') : '';
  const pmHelpers = typeof pm === 'object' ? pm?.helpers : undefined;
  const folded = foldReviews(tasks);
  const mine = folded.filter(tk => tk && (!pmName || tk.pm === pmName));
  const archive = archiveIndex(pm, tasks);
  const openTasks = mine.filter(tk => taskBucket(tk, archive) === 'open');
  const openById = new Map(openTasks.map((tk) => [tk.id, tk]));

  // Break parent cycles safely
  const parentOf = new Map<string, string>();
  for (const tk of openTasks) {
    let p = tk.parent && tk.parent !== tk.id && openById.has(tk.parent) ? tk.parent : '';
    if (p) {
      const seen = new Set<string>([tk.id]);
      let cur = p;
      while (cur) {
        if (seen.has(cur)) {
          p = '';
          break;
        }
        seen.add(cur);
        if (parentOf.has(cur)) cur = parentOf.get(cur) || '';
        else {
          const next = openById.get(cur)?.parent;
          cur = next && next !== cur && openById.has(next) ? next : '';
        }
      }
    }
    parentOf.set(tk.id, p);
  }

  const childrenById = new Map<string, FoldedTaskRecord[]>(openTasks.map((tk) => [tk.id, []]));
  const rootTasks: FoldedTaskRecord[] = [];
  for (const tk of openTasks) {
    const p = parentOf.get(tk.id);
    if (p && childrenById.has(p)) {
      childrenById.get(p)!.push(tk);
    } else {
      rootTasks.push(tk);
    }
  }

  const retiredList = (opts.retiredParts ?? []).filter(
    (tk) => tk && tk.status !== 'abandoned' && (!pmName || !tk.pm || tk.pm === pmName),
  );
  const finishedByParent = new Map<string, ProjectThreadRow[]>();
  const seenChildFinished = new Set<string>();

  for (const tk of [...mine, ...retiredList]) {
    if (!tk.id || !tk.parent || tk.parent === tk.id || tk.review_of) continue;
    if (taskBucket(tk, archive) !== 'finished') continue;
    if (!openById.has(tk.parent) || seenChildFinished.has(tk.id)) continue;
    seenChildFinished.add(tk.id);
    const list = finishedByParent.get(tk.parent) || [];
    list.push(buildThreadRow(tk, folded, terminals, lang));
    finishedByParent.set(tk.parent, list);
  }
  for (const list of finishedByParent.values()) {
    list.sort((a, b) => b.updated.localeCompare(a.updated));
  }

  const allForDeps = retiredList.length ? [...folded, ...retiredList] : folded;

  const buildNode = (tk: FoldedTaskRecord): TaskTreeNode & { _rank: number } => {
    const rawKids = childrenById.get(tk.id) || [];
    const builtKids = sortChildTasks(
      rawKids.map(buildNode),
      allForDeps,
      (node) => ({ task: node.raw, rank: node._rank, updated: node.updated }),
    );
    const finKids = finishedByParent.get(tk.id) || [];
    const hasChildren = builtKids.length > 0 || finKids.length > 0;
    const ownTerm = terminalFor({ ...tk, type: 'task' }, terminals, tk.machine);
    const hasOwnWorker =
      Boolean(ownTerm) ||
      Boolean(tk.branch) ||
      Boolean(taskEngine(tk)) ||
      (Boolean(tk.pane) && (!pmPane || tk.pane !== pmPane) && !hasChildren);
    const container = hasChildren && !hasOwnWorker;

    const agents = threadAgents(tk, {
      terminals,
      pmPane,
      lang,
      container,
      pmHelpers,
    });

    const baseRow = buildThreadRow(tk, folded, terminals, lang, agents);
    let effectiveRank = openRank(tk);
    let effectiveGroup = baseRow.group;
    let effectiveUpdated = baseRow.updated;

    if (container && !(tk.status === 'blocked' && !tk.answered)) {
      if (builtKids.length > 0) {
        effectiveRank = Math.min(...builtKids.map((c) => c._rank));
        const best = builtKids.find((c) => c._rank === effectiveRank) || builtKids[0];
        effectiveGroup = best.group;
        for (const c of builtKids) {
          if (c.updated > effectiveUpdated) effectiveUpdated = c.updated;
        }
      }
    }

    const summary = hasChildren
      ? {
          waiting: builtKids.filter((c) => c.group === 'waiting').length,
          review: builtKids.filter((c) => c.group === 'review').length,
          working: builtKids.filter((c) => c.group === 'working' && !c.offline).length,
          offline: builtKids.filter((c) => c.offline).length,
          paused: builtKids.filter((c) => c.group === 'paused').length,
          proposed: builtKids.filter((c) => c.group === 'proposed').length,
          done: finKids.length,
        }
      : null;

    let liveStatus = baseRow.liveStatus;
    if (container) {
      const childStates = builtKids.map(c => c.group === 'waiting' ? 'blocked' : c.liveStatus);
      const states = [liveStatus, ...childStates];
      liveStatus = (['blocked', 'working', 'idle', 'done', 'offline'] as const)
        .find(status => states.includes(status)) ?? 'unknown';
    }
    return {
      ...baseRow,
      group: effectiveGroup,
      updated: effectiveUpdated,
      working: effectiveGroup === 'working' && liveStatus === 'working',
      liveStatus,
      parent: String(tk.parent ?? ''),
      container,
      children: builtKids,
      finishedChildren: finKids,
      agents,
      summary,
      _rank: effectiveRank,
    };
  };

  const stripRank = (node: TaskTreeNode & { _rank?: number }): TaskTreeNode => {
    const { _rank: _, children, ...rest } = node;
    return { ...rest, children: children.map((c) => stripRank(c as TaskTreeNode & { _rank?: number })) };
  };

  const builtRoots = sortChildTasks(
    rootTasks.map(buildNode),
    allForDeps,
    (node) => ({ task: node.raw, rank: node._rank, updated: node.updated }),
  ).map(stripRank);

  const finished = mine
    .filter(
      (tk) =>
        taskBucket(tk, archive) === 'finished' &&
        !seenChildFinished.has(tk.id),
    )
    .sort((a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? '')))
    .map((tk) => buildThreadRow(tk, folded, terminals, lang));

  const archived = archiveRows(archive, pm, folded, terminals, lang);
  const count = typeof pm === 'object' && pm ? pm.archived_count : undefined;
  const archivedCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    ? count : archive.size;
  return { roots: builtRoots, finished, archived, archivedCount };
}

function findThreadRow(rows: TaskTreeNode[], id: string): ProjectThreadRow | undefined {
  for (const row of rows) {
    if (row.id === id) return row;
    const child = row.finishedChildren.find(t => t.id === id) || findThreadRow(row.children, id);
    if (child) return child;
  }
}

export function threadDetailBadge(
  task: FoldedTaskRecord | null,
  tasks: FoldedTaskRecord[],
  terminals: HcTerminal[],
  pm: PmRecord | null,
  lang: Lang,
  tree?: ReturnType<typeof buildTaskTree>,
): { status?: string; statusLabel?: string; disconnectedNote?: string } {
  if (!task) return {};
  // Containers can inherit a child's group. Ordinary details only need their own row.
  const model = tree ?? (tasks.some(t => t.parent === task.id) ? buildTaskTree(tasks, terminals, pm, { lang }) : null);
  const row = (model && (findThreadRow(model.roots, task.id) ||
    model.archived.find(t => t.id === task.id) || model.finished.find(t => t.id === task.id))) ||
    buildThreadRow(task, tasks, terminals, lang, undefined, pm?.helpers);
  const status = threadDotStatus(row);
  if (row.raw.cleanup || row.answered || (row.offline && row.closed)) {
    return { status: status === 'finished' ? task.status : status, statusLabel: row.statusText,
      disconnectedNote: row.offline && row.closed ? t(lang, 'disconnected') : undefined };
  }
  if (status === 'finished') return { status: row.group === 'archived' ? 'archived' : task.status };
  if (status === 'done') return { status, statusLabel: t(lang, 'threadTurnDone') };
  if (status === 'idle' || status === 'unknown') return { status, statusLabel: t(lang, status) };
  return { status };
}

export const taskTree = buildTaskTree;

// ---- Worker Session Transcript Turns ----------------------------------------

export interface SessionToolCall {
  id: string;
  name: string;
  input: string;
  output: string;
  error: boolean;
}

export type SessionAssistantPart =
  | { kind: 'thinking'; key: string; text: string }
  | { kind: 'text'; key: string; text: string }
  | { kind: 'tools'; key: string; calls: SessionToolCall[]; errors: number; label: string }
  | {
      kind: 'question';
      key: string;
      id: string;
      name: string;
      questions: Array<{
        header: string;
        question: string;
        multiSelect?: boolean;
        options: Array<{ label: string; description: string }>;
      }>;
      output: string;
      error: boolean;
    };

export type SessionTurn =
  | {
      key: string;
      role: 'user';
      at: string;
      atMs?: number;
      msgId?: string;
      from: string;
      text: string;
      files?: string[];
      preview: string;
      long: boolean;
    }
  | {
      key: string;
      role: 'assistant';
      at: string;
      atMs?: number;
      parts: SessionAssistantPart[];
    };

function toolsSummary(lang: Lang, calls: SessionToolCall[]): string {
  if (!calls.length) return '';
  const names = calls.map((c) => String(c.name || ''));
  const groups: Array<[RegExp, string]> = [
    [/^(?:Bash|run_command|shell|exec_command|terminal)$/i, 'toolRunBash'],
    [/^(?:Read|read_file|view_file|read_resource)$/i, 'toolRunRead'],
    [/^(?:Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|replace_file_content)$/i, 'toolRunEdit'],
    [/^(?:Grep|Glob|grep_search|find_by_name|list_dir)$/i, 'toolRunSearch'],
    [/^(?:Agent|Task|invoke_subagent)$/i, 'toolRunAgent'],
    [/^(?:Web|search_web|web_search|fetch_url|read_url)/i, 'toolRunWeb'],
  ];
  const parts: string[] = [];
  let rest = names.length;
  for (const [pattern, key] of groups) {
    const n = names.filter((nm) => pattern.test(nm)).length;
    if (n > 0) {
      parts.push(t(lang, key, n));
      rest -= n;
    }
  }
  if (rest > 0) {
    parts.push(t(lang, parts.length ? 'toolRunOther' : 'toolRunTools', rest));
  }
  return parts.join(lang === 'zh' ? '，' : ', ');
}

function unwrapSessionText(raw: string): { text: string; fromAgent: boolean } {
  const fromAgent = /<hc\b[^>]*>/i.test(raw);
  const text = raw
    .replace(/<\/?pasted_content[^>]*>/gi, '')
    .replace(/<\/?hc[^>]*>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
  return { text, fromAgent };
}

function normalizeLocalSessionTime(
  item: Record<string, unknown>,
  clockOffsetMs: number = 0,
): { at: string; atMs?: number } {
  const utcMs = eventTimeUtcMs(
    {
      at: typeof item.at === 'string' || typeof item.at === 'number' ? item.at : undefined,
      ts: typeof item.ts === 'string' || typeof item.ts === 'number' ? item.ts : undefined,
      time: typeof item.time === 'string' || typeof item.time === 'number' ? item.time : undefined,
      at_ms: item.at_ms,
      ts_ms: item.ts_ms,
      tz: item.tz,
    },
    clockOffsetMs,
  );
  if (utcMs > 0) {
    return { at: formatLocalTimestamp(utcMs), atMs: utcMs };
  }
  const raw = String(item.at ?? item.ts ?? item.time ?? '').trim();
  return { at: raw };
}

const API_ERROR_MESSAGE_PREFIX_RE = /^(?:::\s*)?API\s+Error(?:\s*\([^)\n]{1,64}\))?\s*:\s*\S/i;
const API_ERROR_DISALLOWED_MD_RE =
  /(?:^|\n)[ \t]*(?:```|~~~|#{1,6}\s+|(?:[-*+]|\d{1,3}[.)])\s+|>\s+)/;
const API_ERROR_MAX_LENGTH = 600;
const API_ERROR_MAX_LINES = 6;

/**
 * Returns true when an entire standalone assistant message represents an upstream
 * API Error notice (e.g. `API Error: Connection lost mid-response...`,
 * `API Error: The response stopped arriving...`, `API Error: 529 ...`,
 * `:: API Error: ...`).
 *
 * Strictly bounded by prefix, line count, character length, single-block structure,
 * and absence of Markdown prose structures so normal replies discussing or quoting
 * an API Error are never misclassified.
 */
export function isApiErrorMessageText(text?: string | null): boolean {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return false;
  if (normalized.length > API_ERROR_MAX_LENGTH) return false;
  if (!API_ERROR_MESSAGE_PREFIX_RE.test(normalized)) return false;
  if (/\n[ \t]*\n/.test(normalized)) return false;
  if (API_ERROR_DISALLOWED_MD_RE.test(normalized)) return false;
  return normalized.split('\n').length <= API_ERROR_MAX_LINES;
}

export function parseSessionTurns(
  payload: unknown,
  opts: { lang?: Lang | string; clockOffsetMs?: number } = {},
): SessionTurn[] {
  const lang = normalizeLang(opts.lang);
  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  let rawItems: unknown[] = [];
  if (typeof payload === 'string') {
    try {
      const parsed: unknown = JSON.parse(payload);
      rawItems = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { items?: unknown[] })?.items)
          ? (parsed as { items: unknown[] }).items
          : [];
    } catch {
      rawItems = [];
    }
  } else if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === 'object' && Array.isArray((payload as { items?: unknown[] }).items)) {
    rawItems = (payload as { items: unknown[] }).items;
  }

  const out: SessionTurn[] = [];
  // Track per-offset occurrence counters so sliding-window shifts (e.g. 120+ items)
  // never cause React keys to drift across polls.
  const offsetCounts = new Map<string, number>();
  rawItems.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return;
    const item = raw as Record<string, unknown>;
    const type = String(
      item.type ?? (item.role === 'user' ? 'user' : item.role === 'assistant' ? 'text' : ''),
    );
    if (type === 'result') return;

    const explicitSeq = item.seq ?? item.item_seq;
    let itemId: string;
    if (item.offset !== undefined && item.offset !== null) {
      const offKey = String(item.offset);
      if (explicitSeq !== undefined && explicitSeq !== null) {
        itemId = `${offKey}.${String(explicitSeq)}`;
      } else {
        const sub = offsetCounts.get(offKey) ?? 0;
        offsetCounts.set(offKey, sub + 1);
        itemId = `${offKey}.${sub}`;
      }
    } else if (explicitSeq !== undefined && explicitSeq !== null) {
      itemId = `seq:${String(explicitSeq)}`;
    } else {
      const stableRef = String(item.id ?? item.call_id ?? item.msg_id ?? item.msgId ?? '').trim();
      if (stableRef) {
        const refKey = `ref:${stableRef}`;
        const sub = offsetCounts.get(refKey) ?? 0;
        offsetCounts.set(refKey, sub + 1);
        itemId = sub > 0 ? `${refKey}.${sub}` : refKey;
      } else {
        itemId = String(idx);
      }
    }
    const { at, atMs } = normalizeLocalSessionTime(item, clockOffsetMs);

    if (type === 'user') {
      const { text, fromAgent } = unwrapSessionText(String(item.text ?? ''));
      if (!text) return;
      const msgId = String(item.msg_id ?? item.msgId ?? '').trim();
      const lines = text.split('\n');
      const long = text.length > 380 || lines.length > 7;
      const preview = long ? `${lines.slice(0, 6).join('\n').slice(0, 320).trimEnd()}…` : text;
      out.push({
        key: `u:${itemId}`,
        role: 'user',
        at,
        ...(atMs ? { atMs } : {}),
        ...(msgId ? { msgId } : {}),
        from: fromAgent ? 'PM' : t(lang, 'you'),
        text,
        preview,
        long,
      });
      return;
    }

    let last = out[out.length - 1];
    if (!last || last.role !== 'assistant') {
      last = { key: `a:${itemId}`, role: 'assistant', at, ...(atMs ? { atMs } : {}), parts: [] };
      out.push(last);
    }
    if (at) last.at = at;
    if (atMs) last.atMs = atMs;

    if (type === 'thinking' || type === 'reasoning') {
      const txt = String(item.text ?? item.thinking ?? '').trim();
      if (!txt) return;
      const prev = last.parts[last.parts.length - 1];
      if (prev && prev.kind === 'thinking') {
        prev.text = `${prev.text}\n\n${txt}`;
      } else {
        last.parts.push({ kind: 'thinking', key: `th:${itemId}`, text: txt });
      }
      return;
    }

    if (type === 'text') {
      const txt = String(item.text ?? '').trim();
      if (!txt) return;
      const prev = last.parts[last.parts.length - 1];
      if (
        prev &&
        prev.kind === 'text' &&
        !isApiErrorMessageText(prev.text) &&
        !isApiErrorMessageText(txt)
      ) {
        prev.text = `${prev.text}\n\n${txt}`;
      } else {
        last.parts.push({ kind: 'text', key: `t:${itemId}`, text: txt });
      }
      return;
    }

    if (type === 'tool') {
      const name = String(item.name ?? 'tool');
      if (/^(?:AskUserQuestion|request_user_input|ask_user|ask_question)$/i.test(name)) {
        const rawQs = Array.isArray(item.questions) ? item.questions : [];
        const questions = rawQs
          .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
          .map((q) => ({
            header: String(q.header ?? q.title ?? ''),
            question: String(q.question ?? q.prompt ?? ''),
            multiSelect: Boolean(q.multiSelect ?? q.is_multi_select ?? q.multi_select ?? false),
            options: (Array.isArray(q.options) ? q.options : []).map((o) =>
              typeof o === 'string'
                ? { label: o, description: '' }
                : {
                    label: String((o as Record<string, unknown>)?.label ?? (o as Record<string, unknown>)?.text ?? ''),
                    description: String((o as Record<string, unknown>)?.description ?? ''),
                  },
            ),
          }));
        last.parts.push({
          kind: 'question',
          key: `q:${itemId}`,
          id: String(item.id ?? itemId),
          name,
          questions,
          output: String(item.output ?? ''),
          error: Boolean(item.error),
        });
        return;
      }

      const call: SessionToolCall = {
        id: String(item.id ?? itemId),
        name,
        input: String(item.input ?? ''),
        output: String(item.output ?? ''),
        error: Boolean(item.error),
      };
      const prev = last.parts[last.parts.length - 1];
      if (prev && prev.kind === 'tools') {
        prev.calls.push(call);
        prev.errors = prev.calls.filter((c) => c.error).length;
        prev.label = toolsSummary(lang, prev.calls);
      } else {
        const calls = [call];
        last.parts.push({
          kind: 'tools',
          key: `g:${itemId}`,
          calls,
          errors: call.error ? 1 : 0,
          label: toolsSummary(lang, calls),
        });
      }
    }
  });

  return out.filter((turn) => turn.role === 'user' || turn.parts.length > 0);
}

export const sessionTurns = parseSessionTurns;

function extractNumericSessionOffset(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const rawOff = rec.offset;
  if (typeof rawOff === 'number' && Number.isFinite(rawOff)) return rawOff;
  if (typeof rawOff === 'string' && /^\d+$/.test(rawOff.trim())) return Number(rawOff.trim());
  return null;
}

function sessionItemDedupeKey(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return String(raw ?? '');
  const rec = raw as Record<string, unknown>;
  const off = extractNumericSessionOffset(rec);
  const type = String(rec.type ?? rec.role ?? '');
  const id = String(rec.msg_id ?? rec.msgId ?? rec.id ?? rec.uuid ?? '').trim();
  if (off !== null) {
    return `off:${off}|${type}|${id}`;
  }
  if (id) {
    return `id:${type}|${id}`;
  }
  const at = String(rec.at ?? rec.ts ?? rec.time ?? rec.at_ms ?? rec.ts_ms ?? '').trim();
  const name = String(rec.name ?? '').trim();
  const body = String(rec.text ?? rec.input ?? '').slice(0, 140);
  return `fp:${type}|${at}|${name}|${body}`;
}

/**
 * Merges older loaded session transcript items with a newer tail window without
 * dropping user-expanded history or duplicating overlapping boundary items.
 * Also handles streaming updates to tail items by always preferring the newer copy.
 */
export function mergeEarlierAndTailSessionItems(
  older: unknown[],
  newer: unknown[],
): unknown[] {
  if (!older.length) return newer;
  if (!newer.length) return older;

  let minNewOffset: number | null = null;
  for (const item of newer) {
    const off = extractNumericSessionOffset(item);
    if (off !== null && (minNewOffset === null || off < minNewOffset)) {
      minNewOffset = off;
    }
  }

  if (minNewOffset !== null) {
    const firstOlderOff = extractNumericSessionOffset(older[0]);
    const maxNewOffset = newer.reduce<number>(
      (acc, it) => Math.max(acc, extractNumericSessionOffset(it) ?? -1),
      -1,
    );
    if (firstOlderOff !== null && maxNewOffset >= 0 && maxNewOffset < firstOlderOff) {
      return newer;
    }

    const newerKeys = new Set(newer.map(sessionItemDedupeKey));
    const keptOlder = older.filter((item) => {
      const off = extractNumericSessionOffset(item);
      if (off !== null) return off < minNewOffset!;
      return !newerKeys.has(sessionItemDedupeKey(item));
    });
    return [...keptOlder, ...newer];
  }

  const firstNewKey = sessionItemDedupeKey(newer[0]);
  const overlapIdx = older.findIndex((item) => sessionItemDedupeKey(item) === firstNewKey);
  if (overlapIdx >= 0) {
    return [...older.slice(0, overlapIdx), ...newer];
  }

  const newerKeys = new Set(newer.map(sessionItemDedupeKey));
  const uniqueOlder = older.filter((item) => !newerKeys.has(sessionItemDedupeKey(item)));
  return [...uniqueOlder, ...newer];
}

/**
 * Returns live ad-hoc AI agent sessions working in a project's repo/worktree folders,
 * matching Herdr (`threadSessionsAndFinished`): excludes PM, tracked task, helper terminals,
 * and plain shells (`zsh`/`bash`/`sh`/`fish`).
 */
export function filterLiveProjectSessions(
  activePm: PmRecord | null | undefined,
  terminals: HcTerminal[] = [],
  tasks: TaskRecord[] = [],
): HcTerminal[] {
  if (!activePm) return [];
  const curMachine = activePm.machine || '';
  const pmTerm = terminalFor({ ...activePm, type: 'pm' }, terminals, curMachine);
  const usedAddrs = new Set<string>();
  if (pmTerm?.address) usedAddrs.add(pmTerm.address);

  for (const tk of tasks) {
    if (!tk || tk.pm !== activePm.name) continue;
    const tTerm = terminalFor({ ...tk, type: 'task' }, terminals, tk.machine);
    if (tTerm?.address) usedAddrs.add(tTerm.address);
  }

  const repo = (activePm.repo || '').replace(/\/+$/, '');
  const rawWorktrees = Array.isArray(activePm.worktrees)
    ? activePm.worktrees
    : typeof activePm.worktrees === 'string' && activePm.worktrees.trim()
      ? [activePm.worktrees]
      : [];
  const worktrees = rawWorktrees
    .filter((w): w is string => typeof w === 'string')
    .map((w) => w.replace(/\/+$/, ''))
    .filter(Boolean);

  return terminals.filter((term) => {
    if (!term || term.state !== 'live' || !term.address || usedAddrs.has(term.address)) {
      return false;
    }
    const labels = term.labels;
    if (
      labels?.pm ||
      labels?.task ||
      labels?.['helper.of'] ||
      labels?.['helper.task'] ||
      labels?.dudu_workbench_shell === '1'
    ) {
      return false;
    }
    const agentHint = String(
      term.status?.app ||
        term.foreground?.name ||
        (term as unknown as { agent?: string }).agent ||
        '',
    )
      .trim()
      .toLowerCase();
    const isAiAgent =
      Boolean(term.status?.app) ||
      /(?:^|\/)(?:claude|codex|gemini|agy|pi|opencode|aider|goose|cursor)(?:\b|$)/i.test(agentHint);
    if (!isAiAgent) return false;

    const termMachine = term.address.includes('/')
      ? term.address.slice(0, term.address.lastIndexOf('/'))
      : '';
    if (termMachine !== curMachine) return false;

    const cwd = (term.cwd || '').replace(/\/+$/, '');
    if (!cwd) return false;
    if (repo && (cwd === repo || cwd.startsWith(`${repo}/`) || cwd.startsWith(`${repo}-`))) {
      return true;
    }
    return worktrees.some((wt) => cwd === wt || cwd.startsWith(`${wt}/`));
  });
}

// ---- Thread Section Collapse Preferences (localStorage) ---------------------

export const THREAD_SECTIONS_COLLAPSE_KEY = 'dudu.threads.sectionCollapse.v1';

export type ThreadSectionExpandedMap = Record<string, boolean>;

function resolveBrowserStorage(): Storage | null {
  try {
    const ls =
      typeof globalThis !== 'undefined'
        ? (globalThis as { localStorage?: Storage }).localStorage
        : undefined;
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      return ls;
    }
  } catch {
    /* ignore unavailable storage */
  }
  return null;
}

export function readThreadSectionPrefs(
  storage?: Pick<Storage, 'getItem'> | null,
): ThreadSectionExpandedMap {
  const target = storage === undefined ? resolveBrowserStorage() : storage;
  if (!target) return {};
  try {
    const raw = target.getItem(THREAD_SECTIONS_COLLAPSE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: ThreadSectionExpandedMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        typeof k === 'string' &&
        k.length > 0 &&
        k !== '__proto__' &&
        k !== 'constructor' &&
        k !== 'prototype' &&
        typeof v === 'boolean'
      ) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeThreadSectionPrefs(
  prefs: ThreadSectionExpandedMap,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const target = storage === undefined ? resolveBrowserStorage() : storage;
  if (!target) return;
  try {
    target.setItem(THREAD_SECTIONS_COLLAPSE_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore quota or restricted storage errors */
  }
}

export function isThreadSectionExpanded(
  prefs: ThreadSectionExpandedMap,
  sectionKey: string,
  defaultExpanded: boolean,
): boolean {
  return Object.prototype.hasOwnProperty.call(prefs, sectionKey)
    ? Boolean(prefs[sectionKey])
    : defaultExpanded;
}

export function toggleThreadSectionPref(
  prefs: ThreadSectionExpandedMap,
  sectionKey: string,
  defaultExpanded: boolean,
  storage?: Pick<Storage, 'setItem'> | null,
): ThreadSectionExpandedMap {
  const nextExpanded = !isThreadSectionExpanded(prefs, sectionKey, defaultExpanded);
  const next: ThreadSectionExpandedMap = { ...prefs, [sectionKey]: nextExpanded };
  writeThreadSectionPrefs(next, storage);
  return next;
}

export function setThreadSectionPref(
  prefs: ThreadSectionExpandedMap,
  sectionKey: string,
  expanded: boolean,
  storage?: Pick<Storage, 'setItem'> | null,
): ThreadSectionExpandedMap {
  if (Object.prototype.hasOwnProperty.call(prefs, sectionKey) && prefs[sectionKey] === expanded) {
    return prefs;
  }
  const next: ThreadSectionExpandedMap = { ...prefs, [sectionKey]: expanded };
  writeThreadSectionPrefs(next, storage);
  return next;
}
