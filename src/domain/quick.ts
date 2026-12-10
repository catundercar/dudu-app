import type {
  HcTerminal,
  PmRecord,
  QuickPromptPending,
  QuickQuestionOption,
  QuickSessionQuestion,
  QuickSessionRecord,
  QuickSessionTurnsResponse,
} from '../bridge/types';
import {
  isAbsoluteAttachmentPath,
  splitMessageAttachments,
} from './composer';
import {
  type QuestionCardPart,
  type QuestionSubItem,
  type QuestionSubmissionItem,
  stripEmbeddedEnvAnchors,
  stripInlineProtocolTail,
} from './conversation';
import type { Lang } from './i18n';
import { eventTimeUtcMs, formatLocalTimestamp } from './i18n';
import { formatHcErrorMessage, normalizeSessionKind } from './terminals';
import {
  parseSessionTurns,
  type SessionAssistantPart,
  type SessionTurn,
} from './threads';

export const QUICK_TARGET_KEY = '__no_workspace__';
export const QUICK_LAST_MACHINE_KEY = 'dudu.quick.lastMachine';
export const QUICK_LAST_PRESET_KEY = 'dudu.quick.lastPreset';
export const QUICK_OPEN_TABS_KEY = 'dudu.quick.openTabs';
export const QUICK_SIDE_PANEL_WIDTH_KEY = 'dudu.quick.sidePanelWidth';
export const QUICK_SIDE_PANEL_DEFAULT_PX = 480;
export const QUICK_SIDE_PANEL_MIN_PX = 320;
export const QUICK_SIDE_PANEL_MAIN_MIN_PX = 360;
export const QUICK_SIDE_PANEL_NARROW_BP = 700;
export const QUICK_SIDE_PANEL_MAX_RATIO = 0.72;

export interface QuickEnginePreset {
  id: string;
  labelEn: string;
  labelZh: string;
  shortLabel: string;
  badge: string;
  profile?: string;
  kind?: string;
  model?: string;
}

export const QUICK_ENGINE_PRESETS: readonly QuickEnginePreset[] = [
  {
    id: 'auto',
    labelEn: 'Auto (Host Default)',
    labelZh: '自动 (主机默认)',
    shortLabel: 'Auto',
    badge: '✦',
  },
  {
    id: 'agy:carbon',
    labelEn: 'agy · Carbon (High)',
    labelZh: 'agy · Carbon (高配)',
    shortLabel: 'agy · Carbon',
    badge: 'A',
    profile: 'carbon',
  },
  {
    id: 'agy:neon-medium',
    labelEn: 'agy · Neon (Medium)',
    labelZh: 'agy · Neon (轻量)',
    shortLabel: 'agy · Neon',
    badge: 'A',
    profile: 'neon-medium',
  },
  {
    id: 'claude:opus',
    labelEn: 'Claude · Opus',
    labelZh: 'Claude · Opus',
    shortLabel: 'Claude · Opus',
    badge: 'C',
    kind: 'claude',
    model: 'opus',
  },
  {
    id: 'claude:sonnet',
    labelEn: 'Claude · Sonnet',
    labelZh: 'Claude · Sonnet',
    shortLabel: 'Claude · Sonnet',
    badge: 'C',
    kind: 'claude',
    model: 'sonnet',
  },
  {
    id: 'codex:gpt-5',
    labelEn: 'Codex · gpt-5',
    labelZh: 'Codex · gpt-5',
    shortLabel: 'Codex · gpt-5',
    badge: 'X',
    kind: 'codex',
    model: 'gpt-5',
  },
  {
    id: 'pi:default',
    labelEn: 'pi · Default',
    labelZh: 'pi · 默认',
    shortLabel: 'pi',
    badge: 'π',
    kind: 'pi',
  },
];

export function findQuickPreset(presetId?: string | null): QuickEnginePreset {
  const clean = String(presetId ?? '').trim();
  return QUICK_ENGINE_PRESETS.find((p) => p.id === clean) ?? QUICK_ENGINE_PRESETS[0];
}

function quickMachineKey(hostId?: string) {
  return hostId === undefined ? QUICK_LAST_MACHINE_KEY : `${QUICK_LAST_MACHINE_KEY}:${hostId}`;
}

export function readQuickPrefs(hostId?: string): { machine: string; presetId: string } {
  let machine = '';
  let presetId = 'auto';
  try {
    machine = localStorage.getItem(quickMachineKey(hostId)) || '';
    const savedPreset = localStorage.getItem(QUICK_LAST_PRESET_KEY) || '';
    if (savedPreset && QUICK_ENGINE_PRESETS.some((p) => p.id === savedPreset)) {
      presetId = savedPreset;
    }
  } catch {
    /* ignore unavailable storage */
  }
  return { machine, presetId };
}

export function saveQuickPrefs(patch: { machine?: string; presetId?: string }, hostId?: string): void {
  try {
    if (patch.machine !== undefined) {
      localStorage.setItem(quickMachineKey(hostId), String(patch.machine || ''));
    }
    if (patch.presetId !== undefined) {
      localStorage.setItem(QUICK_LAST_PRESET_KEY, String(patch.presetId || 'auto'));
    }
  } catch {
    /* ignore unavailable storage */
  }
}

export function readQuickOpenTabs(): string[] {
  try {
    const raw = localStorage.getItem(QUICK_OPEN_TABS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && Boolean(x)) : [];
  } catch {
    return [];
  }
}

export function saveQuickOpenTabs(tabIds: string[]): void {
  try {
    localStorage.setItem(QUICK_OPEN_TABS_KEY, JSON.stringify(tabIds));
  } catch {
    /* ignore unavailable storage */
  }
}

export interface QuickSidePanelLayout {
  isOverlay: boolean;
  width: number;
  minWidth: number;
  maxWidth: number;
  conversationPadX: number;
}

export function readQuickSidePanelWidth(
  storage?: Pick<Storage, 'getItem'> | null,
): number {
  try {
    const store = storage === undefined ? localStorage : storage;
    const raw = store?.getItem(QUICK_SIDE_PANEL_WIDTH_KEY);
    if (!raw) return QUICK_SIDE_PANEL_DEFAULT_PX;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= QUICK_SIDE_PANEL_MIN_PX) {
      return Math.round(parsed);
    }
  } catch {
    /* ignore unavailable storage */
  }
  return QUICK_SIDE_PANEL_DEFAULT_PX;
}

export function saveQuickSidePanelWidth(
  widthPx: number,
  storage?: Pick<Storage, 'setItem'> | null,
): number {
  const clamped = Math.max(QUICK_SIDE_PANEL_MIN_PX, Math.round(Number(widthPx) || QUICK_SIDE_PANEL_DEFAULT_PX));
  try {
    const store = storage === undefined ? localStorage : storage;
    store?.setItem(QUICK_SIDE_PANEL_WIDTH_KEY, String(clamped));
  } catch {
    /* ignore unavailable storage */
  }
  return clamped;
}

export function resolveQuickSidePanelLayout(
  viewWidth: number,
  savedWidthPx: number = QUICK_SIDE_PANEL_DEFAULT_PX,
  opts?: { minMainWidthPx?: number },
): QuickSidePanelLayout {
  const hasView = Number.isFinite(viewWidth) && viewWidth > 0;
  const v = hasView ? viewWidth : 1280;
  if (hasView && v < QUICK_SIDE_PANEL_NARROW_BP) {
    const maxSheet = Math.max(260, Math.round(v - 24));
    const width = Math.min(maxSheet, Math.max(280, Math.min(Math.round(v - 40), 520)));
    return {
      isOverlay: true,
      width,
      minWidth: 260,
      maxWidth: maxSheet,
      conversationPadX: v >= 520 ? 20 : 16,
    };
  }
  const effectiveMainMin =
    opts?.minMainWidthPx && Number.isFinite(opts.minMainWidthPx) && opts.minMainWidthPx > 0
      ? opts.minMainWidthPx
      : QUICK_SIDE_PANEL_MAIN_MIN_PX;
  const maxByMain = Math.max(QUICK_SIDE_PANEL_MIN_PX, Math.round(v - effectiveMainMin));
  const maxByRatio = Math.max(QUICK_SIDE_PANEL_MIN_PX, Math.round(v * QUICK_SIDE_PANEL_MAX_RATIO));
  const maxWidth = Math.max(QUICK_SIDE_PANEL_MIN_PX, Math.min(maxByMain, maxByRatio));
  const desired = Number.isFinite(savedWidthPx) && savedWidthPx > 0 ? Math.round(savedWidthPx) : QUICK_SIDE_PANEL_DEFAULT_PX;
  const width = Math.max(QUICK_SIDE_PANEL_MIN_PX, Math.min(desired, maxWidth));
  const conversationPadX = v >= 1080 ? 24 : 18;
  return {
    isOverlay: false,
    width,
    minWidth: QUICK_SIDE_PANEL_MIN_PX,
    maxWidth,
    conversationPadX,
  };
}

export function isQuickMarkdownFile(path?: string | null): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(String(path ?? '').trim());
}

const QUICK_CODE_LANG_BY_EXT: Record<string, string> = {
  py: 'python',
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  jsx: 'jsx',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  go: 'go',
  rb: 'ruby',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  sh: 'shell',
  bash: 'bash',
  zsh: 'zsh',
  fish: 'fish',
  json: 'json',
  jsonc: 'jsonc',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  sql: 'sql',
  csv: 'csv',
  tsv: 'tsv',
  md: 'markdown',
  markdown: 'markdown',
  txt: 'text',
  log: 'log',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
};

export function quickCodeLanguageLabel(path?: string | null): string {
  const clean = String(path ?? '').trim();
  if (!clean) return 'text';
  const base = clean.split('/').filter(Boolean).pop() || clean;
  const lowerBase = base.toLowerCase();
  if (QUICK_CODE_LANG_BY_EXT[lowerBase]) return QUICK_CODE_LANG_BY_EXT[lowerBase];
  const dot = lowerBase.lastIndexOf('.');
  if (dot > 0 && dot < lowerBase.length - 1) {
    const ext = lowerBase.slice(dot + 1);
    return QUICK_CODE_LANG_BY_EXT[ext] || ext;
  }
  return 'text';
}

function expandTildePrefix(raw: string, homeDir?: string | null): string {
  const norm = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const home = String(homeDir ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (home && (norm === '~' || norm.startsWith('~/'))) {
    return `${home}${norm.slice(1)}`;
  }
  return norm;
}

/**
 * If `diskPath` points inside `sandboxCwd`, returns the normalized relative path
 * (e.g. `pm-review-flywheel.md` or `sub/report.md`); otherwise returns `null`.
 */
export function resolveQuickSandboxRelativePath(
  diskPath?: string | null,
  sandboxCwd?: string | null,
  homeDir?: string | null,
): string | null {
  const effectiveHome =
    String(homeDir ?? '').trim() ||
    /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(String(sandboxCwd ?? '').trim().replace(/\\/g, '/'))?.[1] ||
    /^(\/(?:Users|home)\/[^/]+)(?:\/|$)/.exec(String(diskPath ?? '').trim().replace(/\\/g, '/'))?.[1] ||
    '';
  const base = expandTildePrefix(sandboxCwd || '', effectiveHome);
  const target = expandTildePrefix(diskPath || '', effectiveHome);
  if (!base || !target) return null;
  if (target === base) return null;
  const prefix = `${base}/`;
  if (!target.startsWith(prefix)) return null;
  const rel = target.slice(prefix.length).replace(/^\/+/, '');
  if (!rel || rel.split('/').includes('..')) return null;
  return rel;
}

export function quickSessionForTerminal(sessions: QuickSessionRecord[], address: string) {
  return sessions.find(session => {
    const terminal = (session.terminal || session.pane || '').replace(/^hc:/, '');
    if (!terminal || session.archived_at || session.status === 'archived') return false;
    const qualified = session.machine && !terminal.includes('/') ? `${session.machine}/${terminal}` : terminal;
    return qualified === address;
  });
}

export type QuickEffectiveStatus = 'working' | 'blocked' | 'error' | 'idle' | 'archived';

export interface QuickLiveState {
  status: QuickEffectiveStatus;
  terminal: string;
  pane: string;
  liveTerminal: HcTerminal | null;
  hasLiveTerminal: boolean;
  isWorking: boolean;
  isBlocked: boolean;
  isBlockedQuestion: boolean;
  isError: boolean;
  isArchived: boolean;
}

function terminalAddressMachine(address: string): string {
  const clean = address.replace(/^hc:/i, '').trim();
  const slash = clean.indexOf('/');
  return slash > 0 ? clean.slice(0, slash) : '';
}

function terminalAddressBare(address: string): string {
  const clean = address.replace(/^hc:/i, '').trim();
  const slash = clean.indexOf('/');
  return slash > 0 ? clean.slice(slash + 1) : clean;
}

/**
 * Reconciles a QuickSessionRecord with live `HcTerminal[]` updates from `hc events`.
 * Recovers live terminal bindings via `labels.quick` or `name === quick-<sourceId>` when
 * `session.json` temporarily lost its `terminal`/`status` due to a stale snapshot race.
 */
export function resolveQuickLiveState(
  session: Partial<QuickSessionRecord> | null | undefined,
  terminals: readonly HcTerminal[] = [],
): QuickLiveState {
  if (!session) {
    return {
      status: 'idle',
      terminal: '',
      pane: '',
      liveTerminal: null,
      hasLiveTerminal: false,
      isWorking: false,
      isBlocked: false,
      isBlockedQuestion: false,
      isError: false,
      isArchived: false,
    };
  }

  if (isQuickSessionArchived(session)) {
    return {
      status: 'archived',
      terminal: '',
      pane: '',
      liveTerminal: null,
      hasLiveTerminal: false,
      isWorking: false,
      isBlocked: false,
      isBlockedQuestion: false,
      isError: false,
      isArchived: true,
    };
  }

  const machine = quickSessionMachine(session as Pick<QuickSessionRecord, 'id' | 'machine'>);
  const sourceId = quickSessionSourceId(
    session as Pick<QuickSessionRecord, 'id' | 'sourceId' | 'machine'>,
  );
  const recordedRaw = String(session.terminal || session.pane || '')
    .replace(/^hc:/i, '')
    .trim();
  const recordedQualified =
    recordedRaw && machine && !recordedRaw.includes('/') ? `${machine}/${recordedRaw}` : recordedRaw;
  const expectedName = sourceId ? `quick-${sourceId}` : '';

  const sameHostLive = terminals.filter(
    (tm) =>
      Boolean(tm) &&
      tm.state === 'live' &&
      Boolean(tm.address) &&
      terminalAddressMachine(tm.address) === machine,
  );

  let liveTerminal: HcTerminal | null = null;
  if (recordedQualified) {
    liveTerminal =
      sameHostLive.find(
        (tm) =>
          tm.address === recordedQualified ||
          terminalAddressBare(tm.address) === terminalAddressBare(recordedQualified),
      ) ?? null;
  }
  if (!liveTerminal && sourceId) {
    liveTerminal =
      sameHostLive.find((tm) => String(tm.labels?.quick ?? '').trim() === sourceId) ?? null;
  }
  if (!liveTerminal && expectedName) {
    liveTerminal =
      sameHostLive.find((tm) => String(tm.name ?? '').trim() === expectedName) ?? null;
  }

  const terminal = liveTerminal ? liveTerminal.address : recordedQualified;
  const pane = terminal ? `hc:${terminal}` : String(session.pane || '').trim();
  const hasQuestion = Boolean(session.question && typeof session.question === 'object');

  const rawSessionStatus = String(session.status || 'idle').trim().toLowerCase();
  let status: QuickEffectiveStatus =
    rawSessionStatus === 'working' ||
    rawSessionStatus === 'blocked' ||
    rawSessionStatus === 'error'
      ? (rawSessionStatus as QuickEffectiveStatus)
      : hasQuestion
        ? 'blocked'
        : 'idle';

  if (liveTerminal) {
    const termState = String(liveTerminal.status?.state ?? '').trim().toLowerCase();
    if (termState === 'working') {
      status = 'working';
    } else if (termState === 'blocked') {
      status = 'blocked';
    } else if (termState === 'error') {
      status = 'error';
    } else if (termState === 'idle' || termState === 'done') {
      status = hasQuestion ? 'blocked' : 'idle';
    }
  }

  const isBlockedQuestion = Boolean(
    liveTerminal &&
      liveTerminal.status?.state === 'blocked' &&
      liveTerminal.status?.kind === 'question',
  );

  return {
    status,
    terminal,
    pane,
    liveTerminal,
    hasLiveTerminal: Boolean(liveTerminal),
    isWorking: status === 'working',
    isBlocked: status === 'blocked',
    isBlockedQuestion,
    isError: status === 'error',
    isArchived: false,
  };
}

export function quickStatusLabel(
  lang: Lang | string | undefined,
  status: QuickEffectiveStatus | string | null | undefined,
): string {
  const zh = String(lang ?? '').toLowerCase().startsWith('zh');
  switch (String(status ?? 'idle').toLowerCase()) {
    case 'working':
      return zh ? '运行中' : 'Running';
    case 'blocked':
      return zh ? '等待确认' : 'Needs input';
    case 'error':
      return zh ? '异常' : 'Error';
    case 'archived':
      return zh ? '已归档' : 'Archived';
    default:
      return zh ? '空闲' : 'Idle';
  }
}

export interface FormattedToolInput {
  preview: string;
  full: string;
  truncated: boolean;
}

/**
 * Formats a tool call input string so long commands or backend-clipped payloads always terminate
 * cleanly with an ellipsis (`…`) instead of appearing cut off mid-token.
 */
export function formatQuickToolInput(raw?: string | null, maxChars = 180): FormattedToolInput {
  const full = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!full) {
    return { preview: '', full: '', truncated: false };
  }
  const singleLine = full.replace(/\s*\n\s*/g, ' ↵ ').trim();
  const alreadyEndsEllipsis = singleLine.endsWith('…') || singleLine.endsWith('...');
  const quoteBalance = (singleLine.match(/"/g)?.length ?? 0) % 2 !== 0 || (singleLine.match(/'/g)?.length ?? 0) % 2 !== 0;
  const openParens = (singleLine.match(/\(/g)?.length ?? 0) > (singleLine.match(/\)/g)?.length ?? 0);
  const looksBackendClipped = !alreadyEndsEllipsis && singleLine.length >= 220 && (quoteBalance || openParens);

  if (singleLine.length > maxChars) {
    const sliced = singleLine.slice(0, Math.max(24, maxChars - 1)).trimEnd();
    return {
      preview: `${sliced}…`,
      full,
      truncated: true,
    };
  }
  if (looksBackendClipped) {
    return {
      preview: `${singleLine}…`,
      full: `${full}…`,
      truncated: true,
    };
  }
  return {
    preview: singleLine,
    full,
    truncated: full.includes('\n'),
  };
}

export function quickSessionSourceId(q: Pick<QuickSessionRecord, 'id' | 'sourceId' | 'machine'> | null | undefined): string {
  if (!q) return '';
  const src = String(q.sourceId ?? '').trim();
  if (src) return src;
  const raw = String(q.id ?? '').trim();
  const machine = String(q.machine ?? '').trim();
  if (machine && raw.startsWith(`${machine}/`)) {
    return raw.slice(machine.length + 1);
  }
  const slash = raw.indexOf('/');
  return slash > 0 ? raw.slice(slash + 1) : raw;
}

export function quickSessionMachine(q: Pick<QuickSessionRecord, 'id' | 'machine'> | null | undefined): string {
  if (!q) return '';
  const explicit = String(q.machine ?? '').trim();
  if (explicit) return explicit;
  const raw = String(q.id ?? '').trim();
  const slash = raw.indexOf('/');
  return slash > 0 ? raw.slice(0, slash) : '';
}

/**
 * Safely returns the canonical linked project slug for a temp session,
 * gracefully degrading to `''` on legacy backends that omit `project_slug`.
 */
export function quickSessionProjectSlug(
  q: Pick<QuickSessionRecord, 'project_slug'> | null | undefined,
): string {
  if (!q || typeof q.project_slug !== 'string') return '';
  return q.project_slug.trim();
}

/**
 * Resolves the canonical project slug for a `PmRecord` (stripped of machine prefix and `pm-`).
 */
export function quickProjectSlugForPm(pm: Pick<PmRecord, 'slug' | 'sourceName' | 'name' | 'project'> | null | undefined): string {
  if (!pm) return '';
  const rawSlug = String(pm.slug ?? '').trim();
  if (rawSlug) {
    const slash = rawSlug.indexOf('/');
    return slash > 0 ? rawSlug.slice(slash + 1) : rawSlug;
  }
  const src = String(pm.sourceName ?? pm.name ?? '').trim();
  const noMachine = src.includes('/') ? src.slice(src.indexOf('/') + 1) : src;
  return noMachine.replace(/^pm-/, '').trim() || String(pm.project ?? '').trim();
}

/**
 * Resolves a human-friendly project display name for a linked temp session.
 */
export function quickSessionProjectName(
  q: Pick<QuickSessionRecord, 'id' | 'machine' | 'project_slug' | 'project_name'> | null | undefined,
  pms: PmRecord[] = [],
): string {
  const slug = quickSessionProjectSlug(q);
  if (!slug) return '';
  const explicit = typeof q?.project_name === 'string' ? q.project_name.trim() : '';
  const qMachine = quickSessionMachine(q);
  const hit =
    pms.find((p) => String(p.machine ?? '').trim() === qMachine && quickProjectSlugForPm(p) === slug) ??
    pms.find((p) => quickProjectSlugForPm(p) === slug);
  if (hit) {
    const display = String(hit.display_name ?? hit.space_name ?? hit.project ?? '').trim();
    if (display) return display;
  }
  return explicit || slug;
}

/**
 * Returns active (non-archived) temp sessions linked to a given project PM on the same machine,
 * sorted by most recently active first.
 */
export function quickSessionsForProject(
  sessions: QuickSessionRecord[] | null | undefined,
  pm: Pick<PmRecord, 'slug' | 'sourceName' | 'name' | 'project' | 'machine'> | null | undefined,
): QuickSessionRecord[] {
  if (!pm || !Array.isArray(sessions) || sessions.length === 0) return [];
  const targetSlug = quickProjectSlugForPm(pm);
  if (!targetSlug) return [];
  const targetMachine = String(pm.machine ?? '').trim();
  return sessions
    .filter((q) => {
      if (!q || !q.id || isQuickSessionArchived(q)) return false;
      return quickSessionMachine(q) === targetMachine && quickSessionProjectSlug(q) === targetSlug;
    })
    .sort(
      (a, b) =>
        (Number(b.last_active_ms || b.last_activity_ms) || 0) -
          (Number(a.last_active_ms || a.last_activity_ms) || 0) ||
        String(a.id).localeCompare(String(b.id)),
    );
}

export interface QuickLinkedProjectBucket {
  slug: string;
  name: string;
  machine: string;
  count: number;
}

/**
 * Computes distinct projects currently linked by active temp sessions, sorted by count desc then name.
 */
export function quickLinkedProjectsSummary(
  sessions: QuickSessionRecord[],
  pms: PmRecord[] = [],
): QuickLinkedProjectBucket[] {
  const map = new Map<string, QuickLinkedProjectBucket>();
  for (const q of sessions) {
    if (!q || isQuickSessionArchived(q)) continue;
    const slug = quickSessionProjectSlug(q);
    if (!slug) continue;
    const machine = quickSessionMachine(q);
    const key = `${machine}::${slug}`;
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(key, {
        slug,
        name: quickSessionProjectName(q, pms) || slug,
        machine,
        count: 1,
      });
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
}

export type QuickScopeFilter = 'all' | 'unlinked' | 'by_project' | `project:${string}`;

export function filterQuickSessionsByScope(
  sessions: QuickSessionRecord[],
  scope: QuickScopeFilter,
  opts: {
    query?: string;
    machineFilter?: 'all' | 'local' | 'remote' | `ssh:${string}`;
    pms?: PmRecord[];
  } = {},
): QuickSessionRecord[] {
  const qLower = String(opts.query ?? '').trim().toLowerCase();
  const mFilter = opts.machineFilter ?? 'all';
  const pms = opts.pms ?? [];
  return sessions.filter((q) => {
    const m = quickSessionMachine(q);
    const slug = quickSessionProjectSlug(q);
    if (mFilter === 'local' && m) return false;
    if (mFilter === 'remote' && !m) return false;
    if (mFilter.startsWith('ssh:') && m !== mFilter.slice(4)) return false;

    if (scope === 'unlinked' && slug) return false;
    if (scope === 'by_project' && !slug) return false;
    if (scope.startsWith('project:')) {
      const wanted = scope.slice('project:'.length);
      if (wanted.includes('::')) {
        const [wm, ws] = wanted.split('::');
        if (m !== wm || slug !== ws) return false;
      } else if (slug !== wanted) {
        return false;
      }
    }

    if (qLower) {
      const pName = quickSessionProjectName(q, pms);
      const hay = `${q.title} ${q.id} ${q.kind} ${q.model} ${m} ${slug} ${pName}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });
}

export function isQuickSessionArchived(q: Partial<QuickSessionRecord> | null | undefined): boolean {
  if (!q) return false;
  return q.status === 'archived' || Boolean(q.archived_at);
}

export function splitArchivedQuickSessions(
  list: QuickSessionRecord[],
): { active: QuickSessionRecord[]; archived: QuickSessionRecord[] } {
  const active: QuickSessionRecord[] = [];
  const archived: QuickSessionRecord[] = [];
  for (const q of list) {
    if (!q || !q.id) continue;
    if (isQuickSessionArchived(q)) {
      archived.push(q);
    } else {
      active.push(q);
    }
  }
  const byActiveDesc = (a: QuickSessionRecord, b: QuickSessionRecord) =>
    (Number(b.last_active_ms) || 0) - (Number(a.last_active_ms) || 0) ||
    String(a.id).localeCompare(String(b.id));
  active.sort(byActiveDesc);
  archived.sort(byActiveDesc);
  return { active, archived };
}

export function quickEngineDisplay(q: Partial<QuickSessionRecord> | null | undefined): string {
  if (!q) return '';
  const kind = normalizeSessionKind(q.kind);
  const profile = String(q.profile || '').trim();
  const model = String(q.model || '').trim();

  const kindName =
    kind === 'claude'
      ? 'Claude'
      : kind === 'codex'
        ? 'Codex'
        : kind === 'agy'
          ? 'agy'
          : kind === 'pi'
            ? 'pi'
            : kind;

  const detail = profile || model;
  if (kindName && detail && detail.toLowerCase() !== kindName.toLowerCase()) {
    const capDetail =
      detail === 'opus' || detail === 'sonnet' || detail === 'haiku' || detail === 'carbon' || detail === 'neon'
        ? detail.charAt(0).toUpperCase() + detail.slice(1)
        : detail;
    return `${kindName} · ${capDetail}`;
  }
  return kindName || detail || 'Agent';
}

export function formatQuickFileSize(bytes?: number | null): string {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildQuickStartArgs(opts: {
  text: string;
  presetId?: string | null;
  project?: string | null;
  msgId?: string;
  title?: string;
  attachments?: string[];
  asyncSend?: boolean;
}): string[] {
  const args = ['quick', 'start', `--text=${opts.text}`];
  const preset = findQuickPreset(opts.presetId);
  if (preset.profile) {
    args.push('--profile', preset.profile);
  }
  if (preset.kind) {
    args.push('--kind', preset.kind);
  }
  if (preset.model) {
    args.push('--model', preset.model);
  }
  if (opts.project?.trim()) {
    args.push('--project', opts.project.trim());
  }
  if (opts.title?.trim()) {
    args.push('--title', opts.title.trim());
  }
  if (opts.msgId?.trim()) {
    args.push('--msg-id', opts.msgId.trim());
  }
  for (const att of opts.attachments ?? []) {
    if (att.trim()) {
      args.push('--attachment', att.trim());
    }
  }
  if (opts.asyncSend !== false) {
    args.push('--async');
  }
  args.push('--json');
  return args;
}

export function buildQuickLinkArgs(sourceId: string, projectSlug: string): string[] {
  return ['quick', 'link', sourceId.trim(), '--project', projectSlug.trim(), '--json'];
}

export function buildQuickUnlinkArgs(sourceId: string): string[] {
  return ['quick', 'unlink', sourceId.trim(), '--json'];
}

export function buildQuickHandoffArgs(opts: {
  sourceId: string;
  to: 'pm' | 'library';
  project?: string | null;
  text?: string;
  docPath?: string;
  msgId?: string;
}): string[] {
  const args = ['quick', 'handoff', opts.sourceId.trim(), '--to', opts.to];
  if (opts.project?.trim()) {
    args.push('--project', opts.project.trim());
  }
  if (opts.to === 'library' && opts.docPath?.trim()) {
    args.push('--path', opts.docPath.trim());
  }
  if (opts.text?.trim()) {
    args.push(`--text=${opts.text.trim()}`);
  }
  if (opts.to === 'pm' && opts.msgId?.trim()) {
    args.push('--msg-id', opts.msgId.trim());
  }
  args.push('--json');
  return args;
}

export function buildQuickSendToPmArgs(opts: {
  sourceId: string;
  project?: string | null;
  text?: string;
  msgId?: string;
}): string[] {
  return buildQuickHandoffArgs({ ...opts, to: 'pm' });
}

export function buildOutboxSnoozeArgs(opts: {
  projectSlug: string;
  item?: string;
  topic?: string;
  duration?: string;
}): string[] {
  const args = ['outbox', 'snooze'];
  if (opts.item?.trim()) {
    args.push('--item', opts.item.trim());
  } else {
    args.push('--topic', opts.topic?.trim() || 'stale');
  }
  args.push('--for', opts.duration?.trim() || '1d');
  if (opts.projectSlug?.trim()) {
    args.push('--project', opts.projectSlug.trim());
  }
  args.push('--json');
  return args;
}

export function buildOutboxMuteArgs(opts: {
  projectSlug: string;
  item?: string;
  topic?: string;
  projectWide?: boolean;
}): string[] {
  const args = ['outbox', 'mute'];
  if (opts.item?.trim()) {
    args.push('--item', opts.item.trim());
  } else if (opts.topic?.trim()) {
    args.push('--topic', opts.topic.trim());
  } else {
    args.push('--project-wide');
  }
  if (opts.projectSlug?.trim()) {
    args.push('--project', opts.projectSlug.trim());
  }
  args.push('--json');
  return args;
}

export function buildQuickSendArgs(opts: {
  sourceId: string;
  text: string;
  msgId?: string;
  question?: string;
  attachments?: string[];
  machine?: string | null;
  asyncSend?: boolean;
}): string[] {
  const args = ['quick', 'send', opts.sourceId, `--text=${opts.text}`];
  if (opts.question?.trim()) {
    args.push('--question', opts.question.trim());
  }
  if (opts.msgId?.trim()) {
    args.push('--msg-id', opts.msgId.trim());
  }
  for (const att of opts.attachments ?? []) {
    if (att.trim()) {
      args.push('--attachment', att.trim());
    }
  }
  // Remote `hc exec --on <host>` terminates spawned child processes upon exit, so
  // remote `quick send` must wait synchronously instead of passing `--async`.
  const isRemoteMachine = Boolean(opts.machine?.trim());
  if (!isRemoteMachine && opts.asyncSend !== false) {
    args.push('--async');
  }
  args.push('--json');
  return args;
}

export function buildQuickPromoteArgs(opts: {
  sourceId: string;
  name?: string;
  folders?: string[];
  gitInit?: boolean;
  keepQuick?: boolean;
}): string[] {
  const args = ['quick', 'promote', opts.sourceId];
  if (opts.name?.trim()) {
    args.push('--name', opts.name.trim());
  }
  for (const folder of opts.folders ?? []) {
    const clean = folder.trim();
    if (clean) {
      args.push('--folder', clean);
    }
  }
  if (opts.gitInit) {
    args.push('--git-init');
  }
  if (opts.keepQuick) {
    args.push('--keep-quick');
  }
  args.push('--json');
  return args;
}

export interface QuickNormalizedQuestionItem {
  header: string;
  question: string;
  options: Array<{ label: string; description: string; recommended: boolean }>;
  multiSelect?: boolean;
  questionIndex?: number;
  step?: number;
  totalSteps?: number;
}

export interface QuickNormalizedQuestion {
  key: string;
  tool: string;
  header: string;
  question: string;
  options: Array<{ label: string; description: string; recommended: boolean }>;
  multiSelect?: boolean;
  questionIndex?: number;
  step?: number;
  totalSteps?: number;
  questions?: QuickNormalizedQuestionItem[];
  source?: 'session' | 'pending' | 'turn' | 'screen';
}

export function parseQuickQuestionStep(
  header?: string | null,
): { step: number; totalSteps: number; questionIndex: number } | null {
  const raw = String(header ?? '').trim();
  if (!raw) return null;
  const match =
    raw.match(/(?:^|\b)(?:question|step|q|问题)\s*(\d+)\s*(?:\/|of)\s*(\d+)(?:\b|$)/i) ||
    raw.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match) return null;
  const step = Number.parseInt(match[1], 10);
  const totalSteps = Number.parseInt(match[2], 10);
  if (
    !Number.isInteger(step) ||
    !Number.isInteger(totalSteps) ||
    step < 1 ||
    totalSteps < 1 ||
    step > totalSteps ||
    totalSteps > 50
  ) {
    return null;
  }
  return { step, totalSteps, questionIndex: step - 1 };
}

export function resolveQuestionStepIndex(
  q: Pick<QuestionCardPart, 'questionIndex' | 'title' | 'questions'> | null | undefined,
  fallbackIndex = 0,
): number {
  if (!q) return fallbackIndex;
  if (typeof q.questionIndex === 'number' && Number.isInteger(q.questionIndex) && q.questionIndex >= 0) {
    return q.questionIndex;
  }
  if (q.questions?.length === 1) {
    const subIdx = q.questions[0]?.questionIndex;
    if (typeof subIdx === 'number' && Number.isInteger(subIdx) && subIdx >= 0) {
      return subIdx;
    }
    const parsedSub = parseQuickQuestionStep(q.questions[0]?.header);
    if (parsedSub) return parsedSub.questionIndex;
  }
  const parsedTitle = parseQuickQuestionStep(q.title);
  if (parsedTitle) return parsedTitle.questionIndex;
  return fallbackIndex;
}

const RECOMMENDED_PREFIX_RE =
  /^(?:\(recommended\)|\[recommended\]|recommended:|（推荐）|\(推荐\)|推荐：)\s*(?:[-–—:]\s*)?/i;
const RECOMMENDED_SUFFIX_RE = /\s*(?:\(recommended\)|（推荐）|\(推荐\))$/i;
const RECOMMENDED_ANY_RE = /\(recommended\)|\[recommended\]|（推荐）|\(推荐\)|^recommended:|^推荐：/i;

export function stripQuickRecommendedMarker(raw: string): { label: string; recommended: boolean } {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { label: '', recommended: false };
  const hasMarker = RECOMMENDED_ANY_RE.test(trimmed);
  if (!hasMarker) return { label: trimmed, recommended: false };
  let cleaned = trimmed.replace(RECOMMENDED_PREFIX_RE, '').trim();
  cleaned = cleaned.replace(RECOMMENDED_SUFFIX_RE, '').trim();
  return { label: cleaned || trimmed, recommended: true };
}

export function quickQuestionFingerprint(
  items: ReadonlyArray<{
    question?: string;
    header?: string;
    options?: ReadonlyArray<string | { label?: string }>;
  }>,
): string {
  const normalize = (s: string) =>
    stripQuickRecommendedMarker(s)
      .label.toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  return items
    .map((it) => {
      const q = normalize(String(it.question || it.header || ''));
      const opts = (it.options ?? [])
        .map((o) => normalize(typeof o === 'string' ? o : String(o?.label ?? '')))
        .filter(Boolean)
        .join('|');
      return `${q}::${opts}`;
    })
    .filter(Boolean)
    .join('##');
}

function normalizeQuestionOptions(
  rawOpts: unknown,
): Array<{ label: string; description: string; recommended: boolean }> {
  if (!Array.isArray(rawOpts)) return [];
  const out: Array<{ label: string; description: string; recommended: boolean }> = [];
  for (let i = 0; i < rawOpts.length; i++) {
    const o = rawOpts[i];
    if (typeof o === 'string') {
      const parsed = stripQuickRecommendedMarker(o);
      if (parsed.label) {
        out.push({ label: parsed.label, description: '', recommended: parsed.recommended });
      }
    } else if (o && typeof o === 'object') {
      const rec = o as QuickQuestionOption & { title?: string; text?: string };
      const rawLabel = String(rec.label ?? rec.title ?? rec.text ?? '').trim();
      if (!rawLabel) continue;
      const parsed = stripQuickRecommendedMarker(rawLabel);
      const description = String(rec.why ?? rec.description ?? '').trim();
      const recommended =
        rec.recommended !== undefined ? Boolean(rec.recommended) : parsed.recommended;
      out.push({ label: parsed.label, description, recommended });
    }
  }
  return out;
}

function fromRawQuestionStruct(
  tool: string,
  qObj: Record<string, unknown> | null | undefined,
  source: QuickNormalizedQuestion['source'],
): QuickNormalizedQuestion | null {
  if (!qObj) return null;
  const nested = Array.isArray(qObj.questions) ? qObj.questions : null;
  const rawItems: Record<string, unknown>[] =
    nested && nested.length > 0
      ? nested.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      : [qObj];

  const normalizedItems: QuickNormalizedQuestionItem[] = [];
  for (let itemIdx = 0; itemIdx < rawItems.length; itemIdx++) {
    const item = rawItems[itemIdx];
    const question = String(item.question ?? item.prompt ?? qObj.Prompt ?? '').trim();
    const header = String(item.header ?? item.title ?? '').trim();
    const options = normalizeQuestionOptions(item.options ?? (rawItems.length === 1 ? qObj.options : []));
    if (!question && options.length === 0) continue;
    const rawStep = Number(item.step);
    const rawTotal = Number(item.totalSteps ?? item.total_steps);
    const rawQIdx = item.questionIndex ?? item.question_index;
    const parsedHeaderStep = parseQuickQuestionStep(header);
    const step =
      Number.isInteger(rawStep) && rawStep >= 1
        ? rawStep
        : parsedHeaderStep?.step;
    const totalSteps =
      Number.isInteger(rawTotal) && rawTotal >= 1
        ? rawTotal
        : parsedHeaderStep?.totalSteps;
    const explicitQIdx =
      rawQIdx !== undefined && rawQIdx !== null && Number.isInteger(Number(rawQIdx)) && Number(rawQIdx) >= 0
        ? Number(rawQIdx)
        : undefined;
    const questionIndex =
      explicitQIdx !== undefined
        ? explicitQIdx
        : rawItems.length > 1
          ? itemIdx
          : step !== undefined
            ? step - 1
            : undefined;
    normalizedItems.push({
      header,
      question: question || header,
      options,
      multiSelect: Boolean(item.multiSelect ?? item.is_multi_select ?? item.multi_select ?? false),
      ...(questionIndex !== undefined ? { questionIndex } : {}),
      ...(step !== undefined ? { step } : {}),
      ...(totalSteps !== undefined ? { totalSteps } : {}),
    });
  }

  const first = normalizedItems[0];
  if (!first) return null;
  const fp = quickQuestionFingerprint(normalizedItems);
  const stepKeySuffix =
    normalizedItems.length === 1 && first.step !== undefined ? `:step-${first.step}` : '';
  return {
    key: `quick-q:${tool || 'AskUserQuestion'}${stepKeySuffix}:${fp}`,
    tool: tool || 'AskUserQuestion',
    header: first.header,
    question: first.question,
    options: first.options,
    multiSelect: Boolean(first.multiSelect),
    ...(first.questionIndex !== undefined ? { questionIndex: first.questionIndex } : {}),
    ...(first.step !== undefined ? { step: first.step } : {}),
    ...(first.totalSteps !== undefined ? { totalSteps: first.totalSteps } : {}),
    ...(normalizedItems.length > 1 ? { questions: normalizedItems } : {}),
    source,
  };
}

export function extractQuickQuestion(
  session: Partial<QuickSessionRecord> | null | undefined,
  turnsResponse?: QuickSessionTurnsResponse | null,
  parsedTurns?: SessionTurn[],
): QuickNormalizedQuestion | null {
  const sessQ = session?.question as QuickSessionQuestion | null | undefined;
  const parsedSessQ =
    sessQ && typeof sessQ === 'object'
      ? fromRawQuestionStruct(
          String(sessQ.tool || 'AskUserQuestion'),
          sessQ as unknown as Record<string, unknown>,
          'session',
        ) ||
        fromRawQuestionStruct(
          String(sessQ.tool || 'AskUserQuestion'),
          sessQ.raw_input,
          'session',
        )
      : null;

  const pendingQ = turnsResponse?.pending_question;
  const pendingSource: QuickNormalizedQuestion['source'] =
    pendingQ?.source === 'screen' ? 'screen' : 'pending';
  const parsedPendingQ =
    pendingQ && typeof pendingQ === 'object'
      ? fromRawQuestionStruct(
          String(pendingQ.tool || 'AskUserQuestion'),
          pendingQ.input ?? null,
          pendingSource,
        )
      : null;

  // Prefer live screen extraction over a stale single-step session.question snapshot
  // (e.g., when a multi-step wizard advances from Question 1/3 to Question 2/3 before
  // session metadata refreshes), while preserving full multi-question batches from session.question.
  if (parsedSessQ && (parsedSessQ.questions?.length ?? 0) > 1) {
    return parsedSessQ;
  }
  if (parsedPendingQ && pendingSource === 'screen') {
    return parsedPendingQ;
  }
  if (parsedSessQ) {
    return parsedSessQ;
  }
  if (parsedPendingQ) {
    return parsedPendingQ;
  }

  if (parsedTurns && parsedTurns.length > 0) {
    // Scan backwards while skipping trailing pending/optimistic user prompts that have not yet
    // been committed into the transcript (e.g. a user typing while blocked on ask_question).
    for (let tIdx = parsedTurns.length - 1; tIdx >= 0; tIdx--) {
      const turn = parsedTurns[tIdx];
      if (turn.role === 'user') {
        if (turn.key.startsWith('pending:') || turn.key.startsWith('opt:')) {
          continue;
        }
        break;
      }
      for (let i = turn.parts.length - 1; i >= 0; i--) {
        const part = turn.parts[i];
        if (part.kind === 'question') {
          if (part.output && part.output.trim()) {
            return null;
          }
          const normalizedItems: QuickNormalizedQuestionItem[] = part.questions.map((q, qIdx) => {
            const parsedStep = parseQuickQuestionStep(q.header);
            const questionIndex =
              part.questions.length > 1 ? qIdx : parsedStep?.questionIndex;
            return {
              header: q.header,
              question: q.question || q.header,
              options: q.options.map((o) => {
                const parsed = stripQuickRecommendedMarker(o.label);
                return {
                  label: parsed.label,
                  description: o.description,
                  recommended: parsed.recommended,
                };
              }),
              multiSelect: Boolean(q.multiSelect),
              ...(questionIndex !== undefined ? { questionIndex } : {}),
              ...(parsedStep ? { step: parsedStep.step, totalSteps: parsedStep.totalSteps } : {}),
            };
          });
          const first = normalizedItems[0];
          if (first) {
            const fp = quickQuestionFingerprint(normalizedItems);
            const stepKeySuffix =
              normalizedItems.length === 1 && first.step !== undefined ? `:step-${first.step}` : '';
            return {
              key: part.key || `quick-q:${part.name || 'AskUserQuestion'}${stepKeySuffix}:${fp}`,
              tool: part.name || 'AskUserQuestion',
              header: first.header,
              question: first.question,
              options: first.options,
              multiSelect: Boolean(first.multiSelect),
              ...(first.questionIndex !== undefined ? { questionIndex: first.questionIndex } : {}),
              ...(first.step !== undefined ? { step: first.step } : {}),
              ...(first.totalSteps !== undefined ? { totalSteps: first.totalSteps } : {}),
              ...(normalizedItems.length > 1 ? { questions: normalizedItems } : {}),
              source: 'turn',
            };
          }
        }
        if (part.kind === 'text' && part.text.trim()) {
          return null;
        }
      }
    }
  }

  return null;
}

export function isInlineQuickQuestionSuperseded(
  turns: readonly SessionTurn[],
  turnIdx: number,
  partIdx: number,
): boolean {
  const curTurn = turns[turnIdx];
  if (curTurn && curTurn.role === 'assistant') {
    for (let i = partIdx + 1; i < curTurn.parts.length; i++) {
      const p = curTurn.parts[i];
      if (p.kind === 'text' && p.text.trim()) return true;
      if (p.kind === 'question') return true;
    }
  }
  for (let t = turnIdx + 1; t < turns.length; t++) {
    const later = turns[t];
    if (later.role === 'assistant') return true;
    if (
      later.role === 'user' &&
      !later.key.startsWith('pending:') &&
      !later.key.startsWith('opt:')
    ) {
      return true;
    }
  }
  return false;
}

export function formatQuickQuestionAnswersSummary(answers: QuestionSubmissionItem[]): string {
  const lines: string[] = [];
  answers.forEach((ans, idx) => {
    const parts = [
      ...ans.optionLabels.map((s) => s.trim()).filter(Boolean),
      ...(ans.customText?.trim() ? [ans.customText.trim()] : []),
    ];
    if (parts.length === 0) return;
    const body = parts.join(', ');
    if (answers.length > 1) {
      const prefix = ans.questionText?.trim() ? `${idx + 1}. ${ans.questionText.trim()}: ` : `${idx + 1}. `;
      lines.push(`${prefix}${body}`);
    } else {
      lines.push(body);
    }
  });
  return lines.join('\n');
}

function quickQuestionDisplayTitle(
  header: string,
  question: string,
  totalCount: number,
  lang: Lang | string | undefined,
): string {
  const cleanHeader = header.trim();
  const cleanQuestion = question.trim();
  if (cleanHeader && cleanHeader !== cleanQuestion) {
    return cleanHeader;
  }
  const zh = String(lang ?? '').toLowerCase().startsWith('zh');
  if (totalCount > 1) {
    return zh ? `需要确认 (${totalCount} 个问题)` : `Questions (${totalCount})`;
  }
  return zh ? '需要你的选择' : 'Question';
}

export function buildQuickQuestionCard(
  q: QuickNormalizedQuestion,
  opts: {
    sessionId?: string;
    lang?: Lang | string;
    at?: string;
    atMs?: number;
    answered?: boolean;
    chosen?: number;
    answeredText?: string;
  } = {},
): QuestionCardPart {
  const rawList: QuickNormalizedQuestionItem[] =
    q.questions && q.questions.length > 0
      ? q.questions
      : [
          {
            header: q.header,
            question: q.question,
            options: q.options,
            multiSelect: Boolean(q.multiSelect),
            ...(q.questionIndex !== undefined ? { questionIndex: q.questionIndex } : {}),
            ...(q.step !== undefined ? { step: q.step } : {}),
            ...(q.totalSteps !== undefined ? { totalSteps: q.totalSteps } : {}),
          },
        ];

  const subQuestions: QuestionSubItem[] = rawList.map((sq, idx) => {
    const optLabels = sq.options.map((o) => o.label).filter(Boolean);
    const optNotes = sq.options.map((o) => o.description || '');
    const recIdx = sq.options.findIndex((o) => o.recommended);
    const parsedStep = parseQuickQuestionStep(sq.header);
    const questionIndex =
      sq.questionIndex !== undefined
        ? sq.questionIndex
        : rawList.length > 1
          ? idx
          : parsedStep?.questionIndex;
    return {
      header: sq.header || '',
      question: sq.question || sq.header || '',
      options: optLabels,
      optionNotes: optNotes,
      recommended: recIdx >= 0,
      recommendedIndex: recIdx,
      multiSelect: Boolean(sq.multiSelect),
      ...(questionIndex !== undefined ? { questionIndex } : {}),
    };
  });

  const first = subQuestions[0];
  const answeredText = String(opts.answeredText ?? '').trim();
  let resolvedChosen = opts.chosen ?? -1;
  if (
    opts.chosen === undefined &&
    answeredText &&
    first.options.length > 0 &&
    subQuestions.length === 1 &&
    !first.multiSelect
  ) {
    const low = answeredText.toLowerCase();
    resolvedChosen = first.options.findIndex((opt) => low.includes(opt.toLowerCase()));
  }
  const isSettled = Boolean(opts.answered) || Boolean(answeredText) || resolvedChosen >= 0;

  return {
    kind: 'question',
    key: q.key,
    at: opts.at ?? '',
    ...(opts.atMs ? { atMs: opts.atMs } : {}),
    task: opts.sessionId || q.tool || 'quick',
    numTag: '',
    title: quickQuestionDisplayTitle(first.header, first.question, subQuestions.length, opts.lang),
    text: first.question,
    options: first.options,
    optionNotes: first.optionNotes,
    notes: first.optionNotes,
    recommended: first.recommended,
    recommendedIndex: first.recommendedIndex,
    multiSelect: Boolean(first.multiSelect),
    ...(subQuestions.length === 1 && first.questionIndex !== undefined
      ? { questionIndex: first.questionIndex }
      : {}),
    questions: subQuestions,
    open: !isSettled,
    chosen: resolvedChosen,
    answered: isSettled,
    ...(isSettled && answeredText ? { answeredSummary: answeredText } : {}),
    links: [],
  };
}

export function buildQuickTurnQuestionCard(
  part: Extract<SessionAssistantPart, { kind: 'question' }>,
  opts: {
    sessionId?: string;
    lang?: Lang | string;
    at?: string;
    atMs?: number;
    answered?: boolean;
    chosen?: number;
    answeredText?: string;
    multiSelectOverride?: boolean;
  } = {},
): QuestionCardPart | null {
  if (!Array.isArray(part.questions) || part.questions.length === 0) {
    return null;
  }
  const normalizedItems: QuickNormalizedQuestionItem[] = part.questions.map((q, qIdx) => {
    const parsedStep = parseQuickQuestionStep(q.header);
    const questionIndex =
      part.questions.length > 1 ? qIdx : parsedStep?.questionIndex;
    return {
      header: q.header || '',
      question: q.question || q.header || '',
      options: q.options.map((o) => {
        const parsed = stripQuickRecommendedMarker(o.label);
        return {
          label: parsed.label,
          description: o.description || '',
          recommended: parsed.recommended,
        };
      }),
      multiSelect: Boolean(q.multiSelect || (qIdx === 0 && opts.multiSelectOverride)),
      ...(questionIndex !== undefined ? { questionIndex } : {}),
      ...(parsedStep ? { step: parsedStep.step, totalSteps: parsedStep.totalSteps } : {}),
    };
  });
  const first = normalizedItems[0];
  if (!first) return null;
  const normalized: QuickNormalizedQuestion = {
    key: part.key || `quick-q:${part.id}`,
    tool: part.name || 'AskUserQuestion',
    header: first.header,
    question: first.question,
    options: first.options,
    multiSelect: Boolean(first.multiSelect),
    ...(first.questionIndex !== undefined ? { questionIndex: first.questionIndex } : {}),
    ...(first.step !== undefined ? { step: first.step } : {}),
    ...(first.totalSteps !== undefined ? { totalSteps: first.totalSteps } : {}),
    ...(normalizedItems.length > 1 ? { questions: normalizedItems } : {}),
    source: 'turn',
  };
  const settledOutput = String(part.output || opts.answeredText || '').trim();
  return buildQuickQuestionCard(normalized, {
    sessionId: opts.sessionId,
    lang: opts.lang,
    at: opts.at,
    atMs: opts.atMs,
    answered: opts.answered || Boolean(settledOutput),
    chosen: opts.chosen,
    answeredText: settledOutput,
  });
}

export interface OptimisticQuickPrompt {
  msgId: string;
  text: string;
  tsMs: number;
  priorSameTextCount?: number;
  attachments?: Array<{ name?: string; path?: string }>;
}

const QUICK_PM_ENVELOPE_PREFIX_RE =
  /^\[from\s+pm\.py(?:\s+[a-z0-9_.-]+)?(?:\s+#env_[0-9a-z_-]+)?\](?:[ \t]*\n+|[ \t]+|$)/i;

const QUICK_SANDBOX_PREAMBLE_RE =
  /^(?:\[(?:No Workspace Sandbox|Temporary Session · Project [^\]]+)\][ \t]*(?:You are running|[^\n]*\n[ \t]*-)|【(?:无工作区沙箱|临时会话 · 关联项目 [^】]+)】[ \t]*(?:你当前运行在|[^\n]*\n[ \t]*-))[^\n]*(?:\n[ \t]*-[^\n]*)*(?:\n{2,}|\n|$)/;

const QUICK_LINKED_NOTE_PREFIX_RE =
  /^(?:\[Linked to project [^\]]+\]|【已关联项目 [^】]+】)(?:\n{2,}|\n|$)/;

const QUICK_RESUMED_PREFIX_RE =
  /^(?:\[Resumed quick session [^\]]+\]|【续接(?:无工作区|临时)会话[^】]+】)(?:\n+|$)/;

const QUICK_QUESTION_ANSWERED_PREFIX_RE =
  /^(?:\[Question answered:[^\]]+\]|【已答复问题：[^】]+】)\n+/;

/**
 * Strips system delivery envelopes (`[from pm.py cmd #env_...]`) and auto-injected
 * Temp Session sandbox / linked-project / resume / question-answered preambles from
 * QuickSession user prompts while leaving real user text and quote annotations untouched.
 */
export function stripQuickUserPromptEnvelope(raw?: string | null): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';

  for (let pass = 0; pass < 6; pass++) {
    const before = text;
    text = text.replace(QUICK_PM_ENVELOPE_PREFIX_RE, '').trimStart();
    text = text.replace(QUICK_SANDBOX_PREAMBLE_RE, '').trimStart();
    text = text.replace(QUICK_LINKED_NOTE_PREFIX_RE, '').trimStart();
    text = text.replace(QUICK_RESUMED_PREFIX_RE, '').trimStart();
    text = text.replace(QUICK_QUESTION_ANSWERED_PREFIX_RE, '').trimStart();
    if (text === before) break;
  }

  text = stripInlineProtocolTail(text);
  text = stripEmbeddedEnvAnchors(text);

  return text.trim();
}

const QUICK_ATTACHMENTS_HEADERS = new Set(['[Attachments]', '【附件】']);

/**
 * Fallback non-empty prompt text used when sending attachment-only Quick Chat messages.
 * `pmlib quick start/send` requires non-empty `--text` and appends `--attachment` paths itself.
 */
export function quickAttachmentPlaceholderText(lang: Lang | string | undefined): string {
  return String(lang ?? '').toLowerCase().startsWith('zh') ? '请查看附件' : 'Please see attached';
}

/**
 * Extracts attachment file paths from Quick Chat user prompts formatted either by:
 * - `pmlib`'s `_format_user_prompt` (`[Attachments]\n- /path` or `【附件】\n- /path`), OR
 * - `buildOutgoingMessage` trailing absolute paths (`splitMessageAttachments`).
 */
export function splitQuickUserAttachments(rawMessage?: string | null): {
  text: string;
  files: string[];
} {
  const whole = String(rawMessage ?? '').replace(/\r\n?/g, '\n').trim();
  if (!whole) return { text: '', files: [] };

  const lines = whole.split('\n');
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end -= 1;

  const bulletPaths: string[] = [];
  let cursor = end;
  while (cursor > 0) {
    const trimmed = lines[cursor - 1].trim();
    const match = /^-\s+(.+)$/.exec(trimmed);
    if (!match) break;
    const candidate = match[1].trim();
    if (!isAbsoluteAttachmentPath(candidate)) break;
    bulletPaths.unshift(candidate);
    cursor -= 1;
  }

  let body = whole;
  const extracted: string[] = [];
  if (
    bulletPaths.length > 0 &&
    cursor > 0 &&
    QUICK_ATTACHMENTS_HEADERS.has(lines[cursor - 1].trim()) &&
    (cursor - 1 === 0 || !lines[cursor - 2].trim())
  ) {
    body = lines.slice(0, cursor - 1).join('\n').trim();
    for (const p of bulletPaths) {
      if (!extracted.includes(p)) extracted.push(p);
    }
  }

  const trailer = splitMessageAttachments(body);
  const mergedFiles: string[] = [];
  for (const p of [...trailer.files, ...extracted]) {
    if (p && !mergedFiles.includes(p)) mergedFiles.push(p);
  }
  return {
    text: trailer.text,
    files: mergedFiles,
  };
}

function normalizeQuickAttachmentPaths(
  extra?: Array<{ name?: string; path?: string } | string> | null,
): string[] {
  const out: string[] = [];
  for (const item of Array.isArray(extra) ? extra : []) {
    const raw = typeof item === 'string' ? item : item?.path;
    const clean = String(raw ?? '').trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

interface QuickDisplayResolution {
  turns: SessionTurn[];
  remainingOptimistic: OptimisticQuickPrompt[];
  remainingPending: QuickPromptPending[];
}

function resolveQuickDisplayState(
  turnsResponse: QuickSessionTurnsResponse | null | undefined,
  optimisticPrompts: OptimisticQuickPrompt[] = [],
  opts: { lang?: Lang | string; clockOffsetMs?: number } = {},
): QuickDisplayResolution {
  const clockOffsetMs = opts.clockOffsetMs ?? 0;
  const rawItems = Array.isArray(turnsResponse?.items) ? turnsResponse!.items : [];
  const rawParsed = parseSessionTurns(rawItems, opts);
  const parsed: SessionTurn[] = [];
  for (const turn of rawParsed) {
    if (turn.role !== 'user') {
      parsed.push(turn);
      continue;
    }
    const stripped = stripQuickUserPromptEnvelope(turn.text);
    const { text: cleanText, files } = splitQuickUserAttachments(stripped);
    if (!cleanText && files.length === 0) continue;
    if (cleanText === turn.text && files.length === 0) {
      parsed.push(turn);
      continue;
    }
    const lines = cleanText.split('\n');
    const long = cleanText.length > 380 || lines.length > 7;
    const preview = long ? `${lines.slice(0, 6).join('\n').slice(0, 320).trimEnd()}…` : cleanText;
    parsed.push({
      ...turn,
      text: cleanText,
      ...(files.length > 0 ? { files } : {}),
      preview,
      long,
    });
  }

  const seenMsgIds = new Set<string>();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const rawMsgId = String(item.msg_id ?? item.msgId ?? '').trim();
    if (rawMsgId) {
      seenMsgIds.add(rawMsgId);
    }
  }

  interface MatchableUserEntry {
    text: string;
    atMs: number;
    msgId: string;
  }
  const matchableUsers: MatchableUserEntry[] = [];
  for (const turn of parsed) {
    if (turn.role !== 'user') continue;
    const msgId = String(turn.msgId || '').trim();
    if (msgId) {
      seenMsgIds.add(msgId);
    }
    matchableUsers.push({
      text: turn.text.trim(),
      atMs: Number(turn.atMs) || 0,
      msgId,
    });
  }
  const consumedUserIdx = new Set<number>();

  const consumeMatchingUser = (
    cleanText: string,
    msgId: string,
    tsMs: number,
    priorSameTextCount?: number,
  ): boolean => {
    if (msgId && seenMsgIds.has(msgId)) {
      const idx = matchableUsers.findIndex(
        (entry, i) => !consumedUserIdx.has(i) && entry.msgId === msgId,
      );
      if (idx >= 0) {
        consumedUserIdx.add(idx);
      }
      return true;
    }

    const sameTextIndices: number[] = [];
    for (let i = 0; i < matchableUsers.length; i++) {
      if (matchableUsers[i].text === cleanText) {
        sameTextIndices.push(i);
      }
    }

    const startOffset =
      priorSameTextCount !== undefined && priorSameTextCount > 0
        ? priorSameTextCount
        : 0;
    if (sameTextIndices.length <= startOffset) {
      return false;
    }

    const candidates = sameTextIndices.slice(startOffset).filter((i) => {
      if (consumedUserIdx.has(i)) return false;
      const entry = matchableUsers[i];
      // Never collapse two messages that explicitly carry different msg_ids.
      if (entry.msgId && msgId && entry.msgId !== msgId) return false;
      return true;
    });
    if (candidates.length === 0) {
      return false;
    }

    // Pass 1: prefer timestamp match within [-15s, +120s]
    for (const i of candidates) {
      const entry = matchableUsers[i];
      if (
        entry.atMs > 0 &&
        tsMs > 0 &&
        entry.atMs >= tsMs - 15_000 &&
        entry.atMs <= tsMs + 120_000
      ) {
        consumedUserIdx.add(i);
        return true;
      }
    }

    // Pass 2: delayed transcript (> +120s when agent was busy) or untimed transcript/prompt
    for (const i of candidates) {
      const entry = matchableUsers[i];
      if (
        (entry.atMs > 0 && tsMs > 0 && entry.atMs >= tsMs - 15_000) ||
        entry.atMs === 0 ||
        tsMs === 0
      ) {
        consumedUserIdx.add(i);
        return true;
      }
    }

    // Pass 3: when caller recorded priorSameTextCount before send, any extra matching occurrence is guaranteed new.
    if (priorSameTextCount !== undefined) {
      consumedUserIdx.add(candidates[0]);
      return true;
    }

    return false;
  };

  const appendUser = (
    key: string,
    text: string,
    msgId: string,
    ts?: string,
    tsMs?: number,
    allowOptimisticMatch: boolean = false,
    priorSameTextCount?: number,
    extraAttachments?: Array<{ name?: string; path?: string } | string> | null,
  ): boolean => {
    const stripped = stripQuickUserPromptEnvelope(text);
    const { text: clean, files: textFiles } = splitQuickUserAttachments(stripped);
    const mergedFiles = [...textFiles];
    for (const p of normalizeQuickAttachmentPaths(extraAttachments)) {
      if (!mergedFiles.includes(p)) mergedFiles.push(p);
    }
    if (!clean && mergedFiles.length === 0) return false;
    const resolvedMs =
      Number(tsMs) ||
      (ts ? eventTimeUtcMs({ ts }, clockOffsetMs) : 0);
    if (consumeMatchingUser(clean, msgId, resolvedMs, priorSameTextCount)) {
      if (msgId) {
        seenMsgIds.add(msgId);
      }
      return false;
    }
    if (msgId) {
      seenMsgIds.add(msgId);
    }
    const addedIdx = matchableUsers.length;
    matchableUsers.push({ text: clean, atMs: resolvedMs, msgId });
    if (!allowOptimisticMatch) {
      consumedUserIdx.add(addedIdx);
    }

    const lines = clean.split('\n');
    const long = clean.length > 380 || lines.length > 7;
    const preview = long ? `${lines.slice(0, 6).join('\n').slice(0, 320).trimEnd()}…` : clean;
    const at = ts || (resolvedMs ? formatLocalTimestamp(resolvedMs) : '');
    parsed.push({
      key,
      role: 'user',
      at,
      ...(resolvedMs ? { atMs: resolvedMs } : {}),
      ...(msgId ? { msgId } : {}),
      from: opts.lang === 'zh' ? '你' : 'You',
      text: clean,
      ...(mergedFiles.length > 0 ? { files: mergedFiles } : {}),
      preview,
      long,
    });
    return true;
  };

  const pendingList: QuickPromptPending[] = Array.isArray(turnsResponse?.prompts_pending)
    ? turnsResponse!.prompts_pending!
    : [];
  const remainingPending: QuickPromptPending[] = [];
  pendingList.forEach((p, idx) => {
    const pMsgId = String(p.msg_id || '').trim();
    const kept = appendUser(
      `pending:${pMsgId || p.seq || idx}`,
      String(p.text || ''),
      pMsgId,
      p.ts,
      p.ts_ms,
      true,
      undefined,
      p.attachments,
    );
    if (kept) {
      remainingPending.push(p);
    }
  });

  const remainingOptimistic: OptimisticQuickPrompt[] = [];
  optimisticPrompts.forEach((p, idx) => {
    const pMsgId = String(p.msgId || '').trim();
    const kept = appendUser(
      `opt:${pMsgId || idx}`,
      p.text,
      pMsgId,
      undefined,
      p.tsMs,
      false,
      p.priorSameTextCount,
      p.attachments,
    );
    if (kept) {
      remainingOptimistic.push(p);
    }
  });

  return { turns: parsed, remainingOptimistic, remainingPending };
}

export const QUICK_IDLE_PENDING_GRACE_MS = 15_000;
const QUICK_PENDING_FUTURE_SKEW_MS = 60_000;

export interface QuickPendingDeliveryInput {
  liveState: QuickLiveState;
  turnsResponse?: QuickSessionTurnsResponse | null;
  optimisticPrompts?: OptimisticQuickPrompt[];
  sending?: boolean;
  /** Whether live terminals have been loaded from `hc` (so `!liveState.hasLiveTerminal` confirms exit). */
  terminalsLoaded?: boolean;
  /** Whether the session's remote machine (if any) is currently disconnected/unreachable. */
  remoteDisconnected?: boolean;
  clockOffsetMs?: number;
  lang?: Lang | string;
  nowMs?: number;
  graceMs?: number;
}

export interface QuickPendingDeliveryState {
  pendingDelivery: boolean;
  shouldPoll: boolean;
  graceExpiresInMs: number | null;
  terminalExited: boolean;
}

function extractQuickRecordTimeMs(
  rec: Record<string, unknown>,
  clockOffsetMs: number,
): { ms: number; hasSubsec: boolean } {
  const explicitAtMs = Number(rec.at_ms);
  if (Number.isFinite(explicitAtMs) && explicitAtMs > 0) {
    return { ms: explicitAtMs, hasSubsec: true };
  }
  const explicitTsMs = Number(rec.ts_ms);
  if (Number.isFinite(explicitTsMs) && explicitTsMs > 0) {
    return { ms: explicitTsMs, hasSubsec: true };
  }
  for (const key of ['at', 'ts', 'time'] as const) {
    const val = rec[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return { ms: val, hasSubsec: true };
    }
  }
  const rawStr = String(rec.at ?? rec.ts ?? rec.time ?? '').trim();
  if (!rawStr) {
    return { ms: 0, hasSubsec: false };
  }
  const ms = eventTimeUtcMs(rec, clockOffsetMs);
  return { ms: ms > 0 ? ms : 0, hasSubsec: /\.\d+/.test(rawStr) };
}

function latestQuickTranscriptItemMs(
  turnsResponse: QuickSessionTurnsResponse | null | undefined,
  clockOffsetMs: number,
): number {
  const rawItems = Array.isArray(turnsResponse?.items) ? turnsResponse!.items : [];
  let latest = 0;
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (String(item.type ?? '') === 'result') continue;
    const { ms } = extractQuickRecordTimeMs(item, clockOffsetMs);
    if (ms > latest) latest = ms;
  }
  return latest;
}

function isQuickPromptSupersededByTranscript(
  promptMs: number,
  hasSubsec: boolean,
  latestTranscriptMs: number,
): boolean {
  if (!(promptMs > 0) || !(latestTranscriptMs > 0)) return false;
  return hasSubsec ? latestTranscriptMs > promptMs : latestTranscriptMs >= promptMs + 1_000;
}

/**
 * Computes whether a Temp Session is actively awaiting prompt delivery (`pendingDelivery`)
 * and whether the 2.5s transcript poll (`shouldPoll`) should remain active.
 *
 * Frontend safeguard (pairs with Rust `prune_stale_prompts_pending` to also protect against
 * older un-upgraded remote hosts):
 * - Archived / exited / errored terminals never show "Waiting for agent to respond…" and stop polling.
 * - Idle terminals only stay in `pendingDelivery` during a short post-send grace window
 *   (`QUICK_IDLE_PENDING_GRACE_MS`) and only when no newer transcript item exists after the prompt.
 * - Working / blocked live terminals keep normal in-flight polling unaffected.
 */
export function resolveQuickPendingDelivery(
  input: QuickPendingDeliveryInput,
): QuickPendingDeliveryState {
  const { liveState } = input;
  const sending = Boolean(input.sending);
  const remoteDisconnected = Boolean(input.remoteDisconnected);
  const graceMs = Math.max(0, input.graceMs ?? QUICK_IDLE_PENDING_GRACE_MS);
  const nowMs = input.nowMs ?? Date.now();
  const clockOffsetMs = input.clockOffsetMs ?? 0;

  if (liveState.isArchived) {
    return {
      pendingDelivery: false,
      shouldPoll: false,
      graceExpiresInMs: null,
      terminalExited: true,
    };
  }

  const terminalExited =
    !liveState.hasLiveTerminal &&
    (!liveState.terminal || (Boolean(input.terminalsLoaded) && !remoteDisconnected));

  if (sending) {
    return {
      pendingDelivery: !liveState.isBlocked,
      shouldPoll:
        !terminalExited && !remoteDisconnected && (liveState.isWorking || liveState.isBlocked),
      graceExpiresInMs: null,
      terminalExited,
    };
  }

  if (terminalExited) {
    return {
      pendingDelivery: false,
      shouldPoll: false,
      graceExpiresInMs: null,
      terminalExited: true,
    };
  }

  if (remoteDisconnected || liveState.isError) {
    return {
      pendingDelivery: false,
      shouldPoll: false,
      graceExpiresInMs: null,
      terminalExited: false,
    };
  }

  if (liveState.isWorking || liveState.isBlocked) {
    return {
      pendingDelivery: false,
      shouldPoll: true,
      graceExpiresInMs: null,
      terminalExited: false,
    };
  }

  const optimistic = input.optimisticPrompts ?? [];
  const rawPending = Array.isArray(input.turnsResponse?.prompts_pending)
    ? input.turnsResponse!.prompts_pending!
    : [];
  if (optimistic.length === 0 && rawPending.length === 0) {
    return {
      pendingDelivery: false,
      shouldPoll: false,
      graceExpiresInMs: null,
      terminalExited: false,
    };
  }

  const { remainingPending, remainingOptimistic } = resolveQuickDisplayState(
    input.turnsResponse,
    optimistic,
    { lang: input.lang, clockOffsetMs },
  );
  if (remainingPending.length === 0 && remainingOptimistic.length === 0) {
    return {
      pendingDelivery: false,
      shouldPoll: false,
      graceExpiresInMs: null,
      terminalExited: false,
    };
  }

  const latestItemMs = latestQuickTranscriptItemMs(input.turnsResponse, clockOffsetMs);
  let maxRemainingGraceMs = 0;
  let hasActiveGracePrompt = false;

  const evaluateCandidate = (promptMs: number, hasSubsec: boolean) => {
    if (!(promptMs > 0)) return;
    if (isQuickPromptSupersededByTranscript(promptMs, hasSubsec, latestItemMs)) return;
    const ageMs = nowMs - promptMs;
    if (ageMs >= graceMs || -ageMs > QUICK_PENDING_FUTURE_SKEW_MS) return;
    hasActiveGracePrompt = true;
    const remaining = Math.max(0, promptMs + graceMs - nowMs);
    if (remaining > maxRemainingGraceMs) {
      maxRemainingGraceMs = remaining;
    }
  };

  for (const p of remainingPending) {
    const { ms, hasSubsec } = extractQuickRecordTimeMs(
      p as unknown as Record<string, unknown>,
      clockOffsetMs,
    );
    evaluateCandidate(ms, hasSubsec);
  }
  for (const p of remainingOptimistic) {
    evaluateCandidate(Number(p.tsMs) || 0, true);
  }

  if (hasActiveGracePrompt) {
    return {
      pendingDelivery: true,
      shouldPoll: true,
      graceExpiresInMs: maxRemainingGraceMs,
      terminalExited: false,
    };
  }

  return {
    pendingDelivery: false,
    shouldPoll: false,
    graceExpiresInMs: null,
    terminalExited: false,
  };
}

export function buildQuickDisplayTurns(
  turnsResponse: QuickSessionTurnsResponse | null | undefined,
  optimisticPrompts: OptimisticQuickPrompt[] = [],
  opts: { lang?: Lang | string; clockOffsetMs?: number } = {},
): SessionTurn[] {
  return resolveQuickDisplayState(turnsResponse, optimisticPrompts, opts).turns;
}

export function pruneReconciledOptimisticPrompts(
  turnsResponse: QuickSessionTurnsResponse | null | undefined,
  optimisticPrompts: OptimisticQuickPrompt[] = [],
  opts: { lang?: Lang | string; clockOffsetMs?: number } = {},
): OptimisticQuickPrompt[] {
  if (optimisticPrompts.length === 0) return optimisticPrompts;
  const { remainingOptimistic } = resolveQuickDisplayState(
    turnsResponse,
    optimisticPrompts,
    opts,
  );
  return remainingOptimistic.length === optimisticPrompts.length
    ? optimisticPrompts
    : remainingOptimistic;
}

export function isQuickPromptInTurns(
  turnsResponse: QuickSessionTurnsResponse | null | undefined,
  prompt: OptimisticQuickPrompt | null | undefined,
  opts: { lang?: Lang | string; clockOffsetMs?: number } = {},
): boolean {
  if (!turnsResponse || !prompt) return false;
  const { remainingOptimistic } = resolveQuickDisplayState(
    turnsResponse,
    [prompt],
    opts,
  );
  return remainingOptimistic.length === 0;
}

export type QuickActionKind =
  | 'archive'
  | 'restore'
  | 'delete'
  | 'stop'
  | 'rename'
  | 'send'
  | 'start'
  | 'link'
  | 'unlink'
  | 'handoff'
  | 'send-to-pm';

/**
 * Formats non-zero pmExec exit results or thrown rejections for quick session actions.
 */
export function formatQuickExecError(
  lang: Lang | string | undefined,
  action: QuickActionKind,
  errOrRes: unknown,
): string {
  const zh = String(lang ?? '').toLowerCase().startsWith('zh');
  const labelMap: Record<QuickActionKind, string> = zh
    ? {
        archive: '归档失败',
        restore: '恢复失败',
        delete: '删除失败',
        stop: '停止失败',
        rename: '重命名失败',
        send: '发送失败',
        start: '创建失败',
        link: '关联项目失败',
        unlink: '解除关联失败',
        handoff: '保存失败',
        'send-to-pm': '发送摘要给 PM 失败',
      }
    : {
        archive: 'Archive failed',
        restore: 'Restore failed',
        delete: 'Delete failed',
        stop: 'Stop failed',
        rename: 'Rename failed',
        send: 'Send failed',
        start: 'Start failed',
        link: 'Link project failed',
        unlink: 'Unlink project failed',
        handoff: 'Handoff failed',
        'send-to-pm': 'Send summary to PM failed',
      };

  const detail = formatHcErrorMessage(errOrRes);
  const label = labelMap[action];
  if (
    detail &&
    /(invalid choice|unrecognized arguments)/i.test(detail) &&
    (action === 'link' || action === 'unlink' || action === 'handoff' || action === 'send-to-pm')
  ) {
    return zh
      ? `${label}: 当前主机后端暂不支持此能力，请先升级 dudu`
      : `${label}: This host’s dudu backend does not support this feature yet`;
  }
  return detail ? `${label}: ${detail}` : label;
}
