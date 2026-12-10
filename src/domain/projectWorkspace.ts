import type { CommandResult, PmRecord, ProjectFolderEntry, TaskRecord } from '../bridge/types';
import { projectDisplayName } from './board';
import { type Lang, shortPath, t } from './i18n';
import { extractFolderBasename, PROJECT_NAME_MAX_LEN } from './newProject';

const CONTROL_CHAR_RE = /[\r\n\t\x00-\x1f\x7f]/;
const FOLDER_ACTIVE_STATUSES = new Set(['blocked', 'in_progress', 'review', 'proposed', 'paused']);

export interface NormalizedProjectFolder {
  path: string;
  alias: string;
  git: boolean;
  default_branch: string;
  exists: boolean;
}

export interface HeaderFoldersView {
  count: number;
  mode: 'empty' | 'single' | 'multi';
  primaryLabel: string;
  extraCount: number;
  folder?: NormalizedProjectFolder;
  folders: NormalizedProjectFolder[];
  tooltip: string;
}

export interface ProjectRenameValidation {
  ok: boolean;
  name: string;
  unchanged: boolean;
  error: string;
}

function normDir(rawPath?: string | null): string {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '') || '/';
}

/**
 * Resolve the unprefixed project slug / identifier to pass to `pm.py project ...`
 * (aligned with Herdr `mods/pm-project` `projectSlug` & `ProjectConversationView.resolvePmSlug`).
 */
export function resolveProjectSlug(pm?: Partial<PmRecord> | null): string {
  if (!pm) return '';
  const machine = String(pm.machine ?? '').trim();
  const stripMachine = (val: unknown): string => {
    const raw = String(val ?? '').trim();
    if (!raw) return '';
    if (machine && raw.startsWith(`${machine}/`)) {
      return raw.slice(machine.length + 1).trim();
    }
    return raw;
  };
  const explicit = stripMachine(pm.slug || pm.project);
  if (explicit) return explicit;
  const srcName = stripMachine(pm.sourceName).replace(/^pm-/, '');
  if (srcName) return srcName;
  const bareName = stripMachine(pm.name).replace(/^pm-/, '');
  if (bareName) return bareName;
  const disp = projectDisplayName(pm);
  if (disp) return disp;
  return String(pm.repo || pm.name || '').trim();
}

/**
 * Normalize a `ProjectFolderEntry` array coming from `pm.py project folders ls/add/remove/rename-alias`.
 */
export function normalizeFolderEntries(rawList: unknown): NormalizedProjectFolder[] {
  if (!Array.isArray(rawList)) return [];
  const out: NormalizedProjectFolder[] = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as ProjectFolderEntry;
    const path = String(item.path ?? '').trim();
    if (!path) continue;
    const alias = String(item.alias ?? '').trim() || extractFolderBasename(path) || 'folder';
    out.push({
      path,
      alias,
      git: Boolean(item.git),
      default_branch: String(item.default_branch ?? ''),
      exists: item.exists !== false,
    });
  }
  return out;
}

/**
 * Resolve all 0..N equal-status workspace folders of a project (aligned with Herdr `projectFolders`).
 * Note: `normalizePmRecord` converts missing `pm.folders` to `[]`, so when `folders` is empty
 * and legacy `pm.repo` is non-empty, synthesize the single folder entry from `pm.repo`.
 * When `pm.folders` is empty AND `pm.repo` is empty, the project genuinely has 0 folders.
 */
export function projectFolders(pm?: Partial<PmRecord> | null): NormalizedProjectFolder[] {
  if (!pm || typeof pm !== 'object') return [];
  const explicit = normalizeFolderEntries(pm.folders);
  if (explicit.length > 0) return explicit;
  const repo = String(pm.repo ?? '').trim();
  if (!repo) return [];
  return [
    {
      path: repo,
      alias: extractFolderBasename(repo) || 'repo',
      git: true,
      default_branch: '',
      exists: pm.repo_ok !== false,
    },
  ];
}

export function foldersSignature(pm?: Partial<PmRecord> | null): string {
  return projectFolders(pm)
    .map((f) => `${f.alias}\0${f.path}`)
    .join('\n');
}

export function headerFoldersView(
  pm: Partial<PmRecord> | null | undefined,
  opts: { homeDir?: string | null; lang?: Lang | string; liveFolders?: NormalizedProjectFolder[] | null } = {},
): HeaderFoldersView {
  const lang = (opts.lang === 'zh' ? 'zh' : 'en') as Lang;
  const folders = Array.isArray(opts.liveFolders) ? opts.liveFolders : projectFolders(pm);
  const count = folders.length;
  const machine = String(pm?.machine ?? '').trim();

  if (count === 0) {
    return {
      count: 0,
      mode: 'empty',
      primaryLabel: t(lang, 'foldersCountShort', 0),
      extraCount: 0,
      folders,
      tooltip: t(lang, 'workspaceFoldersEmptyTip'),
    };
  }

  const firstPath = folders[0].path;
  const firstLabel = machine ? firstPath : shortPath(firstPath, opts.homeDir);

  if (count === 1) {
    return {
      count: 1,
      mode: 'single',
      primaryLabel: firstLabel,
      extraCount: 0,
      folder: folders[0],
      folders,
      tooltip: t(lang, 'workspaceFoldersTip', 1),
    };
  }

  return {
    count,
    mode: 'multi',
    primaryLabel: firstLabel,
    extraCount: count - 1,
    folders,
    tooltip: t(lang, 'workspaceFoldersTip', count),
  };
}

export function activeThreadsInFolder(
  tasks: readonly TaskRecord[],
  folder: Pick<NormalizedProjectFolder, 'alias' | 'path'> | null | undefined,
): TaskRecord[] {
  if (!Array.isArray(tasks) || !folder) return [];
  const alias = String(folder.alias ?? '').trim();
  const fPath = normDir(folder.path);
  return tasks.filter((tk) => {
    if (!tk || !FOLDER_ACTIVE_STATUSES.has(tk.status)) return false;
    const tAlias = String(
      (tk as Record<string, unknown>).folder_alias ??
        (tk as Record<string, unknown>).folderAlias ??
        '',
    ).trim();
    const tRepo = normDir(String((tk as Record<string, unknown>).repo ?? ''));
    return Boolean((alias && tAlias === alias) || (fPath && tRepo && tRepo === fPath));
  });
}

/**
 * Compact folder alias badge for a thread row in multi-folder projects (aligned with Herdr
 * `threadFolderBadge`): shown only when the project has >= 2 folders, or when the task's
 * folder alias differs from the sole folder's alias.
 */
export function threadFolderBadge(
  taskOrRow: { folder_alias?: unknown; folderAlias?: unknown } | null | undefined,
  folders: readonly Pick<NormalizedProjectFolder, 'alias'>[] = [],
): string {
  const alias = String(taskOrRow?.folder_alias ?? taskOrRow?.folderAlias ?? '').trim();
  if (!alias) return '';
  const list = Array.isArray(folders) ? folders : [];
  if (list.length >= 2) return alias;
  if (list.length === 1 && list[0]?.alias && list[0].alias !== alias) return alias;
  return '';
}

export function validateProjectRename(
  rawName: string,
  pm: Partial<PmRecord>,
  pms: readonly PmRecord[],
  lang: Lang,
): ProjectRenameValidation {
  const trimmed = String(rawName ?? '').trim();
  const currentName = (projectDisplayName(pm) || String(pm.name ?? '')).trim();

  if (!trimmed) {
    return { ok: false, name: '', unchanged: false, error: t(lang, 'renameEmpty') };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, name: trimmed, unchanged: false, error: t(lang, 'renameControlChars') };
  }
  if (trimmed.length > PROJECT_NAME_MAX_LEN) {
    return { ok: false, name: trimmed, unchanged: false, error: t(lang, 'renameTooLong') };
  }
  if (trimmed === currentName) {
    return { ok: true, name: trimmed, unchanged: true, error: '' };
  }

  const targetMachine = String(pm.machine ?? '').trim();
  const targetKey = String(pm.name ?? '').trim();
  const targetSlug = resolveProjectSlug(pm).toLowerCase();
  const low = trimmed.toLowerCase();

  const dup = (pms ?? []).find((other) => {
    if (!other || other.archived) return false;
    if (String(other.machine ?? '').trim() !== targetMachine) return false;
    if (targetKey && other.name === targetKey) return false;
    const otherSlug = resolveProjectSlug(other).toLowerCase();
    if (targetSlug && otherSlug && otherSlug === targetSlug) return false;
    const disp = projectDisplayName(other).trim().toLowerCase();
    return Boolean(disp) && disp === low;
  });

  if (dup) {
    return {
      ok: false,
      name: trimmed,
      unchanged: false,
      error: t(lang, 'renameDuplicate', trimmed),
    };
  }

  return { ok: true, name: trimmed, unchanged: false, error: '' };
}

export function projectRenameArgv(slug: string, newName: string): string[] {
  return ['project', 'rename', String(slug), String(newName).trim()];
}

export function projectFoldersLsArgv(slug: string): string[] {
  return ['project', 'folders', 'ls', String(slug)];
}

export function projectFoldersAddArgv(
  slug: string,
  folderPath: string,
  opts: { alias?: string } = {},
): string[] {
  const args = ['project', 'folders', 'add', String(slug), String(folderPath).trim()];
  const cleanAlias = String(opts.alias ?? '').trim();
  if (cleanAlias) {
    args.push('--alias', cleanAlias);
  }
  return args;
}

export function projectFoldersRemoveArgv(
  slug: string,
  target: string,
  opts: { force?: boolean } = {},
): string[] {
  const args = ['project', 'folders', 'remove', String(slug), String(target)];
  if (opts.force) {
    args.push('--force');
  }
  return args;
}

export function projectFoldersRenameAliasArgv(
  slug: string,
  target: string,
  newAlias: string,
): string[] {
  return ['project', 'folders', 'rename-alias', String(slug), String(target), String(newAlias).trim()];
}

export function isUnsupportedPmCommand(res: Pick<CommandResult, 'code' | 'stdout' | 'stderr'>): boolean {
  if (res.code === 0) return false;
  const text = `${res.stderr || ''}\n${res.stdout || ''}`;
  return /invalid choice:\s*'(?:folders|rename)'/i.test(text) ||
    /unrecognized arguments:.*\b(?:folders|rename)\b/i.test(text);
}

export function extractCommandError(
  res: Pick<CommandResult, 'code' | 'stdout' | 'stderr'>,
  fallback?: string,
): string {
  const raw = (res.stderr || res.stdout || '').trim();
  if (raw) {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 0) return lines[lines.length - 1];
  }
  return fallback || `pm.py exited with code ${res.code}`;
}
