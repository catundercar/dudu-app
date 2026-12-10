import type {
  HcMachine,
  PmRecord,
  ProviderCatalog,
  ProviderCatalogAgent,
  ProviderCatalogProfile,
  QuickSessionRecord,
  TaskRecord,
} from '../bridge/types';
import {
  type MachineProviderCatalogStateLike,
  normalizeProviderCatalog,
  projectDisplayName,
  resolveMachineProviderCatalog,
} from './board';
import type { Lang } from './i18n';
import { quickSessionMachine } from './quick';
import { modelName, normalizeSessionKind, pmColor } from './terminals';

export type BuiltinCoordinatorAgentKind =
  | 'claude'
  | 'agy'
  | 'codex'
  | 'pi'
  | 'gemini'
  | 'opencode';

export type CoordinatorAgentKind = BuiltinCoordinatorAgentKind | (string & {});

export interface AgentModelPreset {
  value: string;
  label: string;
  labelZh?: string;
}

export interface AgentKindOption {
  kind: CoordinatorAgentKind;
  label: string;
  accentColor: string;
  primary: boolean;
  models: readonly AgentModelPreset[];
}

export const COORDINATOR_AGENT_OPTIONS: readonly AgentKindOption[] = [
  {
    kind: 'claude',
    label: 'Claude',
    accentColor: 'var(--ansi3)',
    primary: true,
    models: [
      { value: '', label: 'Default (Opus)', labelZh: '默认 (Opus)' },
      { value: 'opus', label: 'Opus' },
      { value: 'sonnet', label: 'Sonnet' },
      { value: 'haiku', label: 'Haiku' },
    ],
  },
  {
    kind: 'agy',
    label: 'agy',
    accentColor: 'var(--accent)',
    primary: true,
    models: [{ value: '', label: 'Host default', labelZh: '机器默认' }],
  },
  {
    kind: 'codex',
    label: 'Codex',
    accentColor: 'var(--ansi2)',
    primary: true,
    models: [
      { value: '', label: 'Default', labelZh: '默认' },
      { value: 'gpt-5', label: 'gpt-5' },
      { value: 'gpt-5-codex', label: 'gpt-5-codex' },
      { value: 'o3', label: 'o3' },
    ],
  },
  {
    kind: 'pi',
    label: 'pi',
    accentColor: 'var(--ansi6)',
    primary: true,
    models: [
      { value: '', label: 'Default', labelZh: '默认' },
      { value: 'opus', label: 'opus' },
      { value: 'sonnet', label: 'sonnet' },
      { value: 'gpt-5', label: 'gpt-5' },
    ],
  },
  {
    kind: 'gemini',
    label: 'Gemini',
    accentColor: 'var(--ansi5)',
    primary: false,
    models: [
      { value: '', label: 'Default', labelZh: '默认' },
      { value: 'gemini-2.5-pro', label: '2.5 Pro' },
      { value: 'gemini-2.5-flash', label: '2.5 Flash' },
    ],
  },
  {
    kind: 'opencode',
    label: 'OpenCode',
    accentColor: 'var(--ansi4)',
    primary: false,
    models: [
      { value: '', label: 'Default', labelZh: '默认' },
      { value: 'opus', label: 'opus' },
      { value: 'sonnet', label: 'sonnet' },
      { value: 'gpt-5', label: 'gpt-5' },
    ],
  },
];

export const PROJECT_NAME_MAX_LEN = 80;
const CONTROL_CHAR_RE = /[\r\n\t\x00-\x1f\x7f]/;
const OPEN_TASK_STATUSES = new Set(['blocked', 'in_progress', 'review', 'proposed']);

export interface NewProjectMachineOption {
  value: string;
  label: string;
  connected: boolean;
  isHost: boolean;
  detail?: string;
}

export interface NewProjectFolderEntry {
  path: string;
  alias: string;
}

export interface StartProjectJsonResult {
  ok?: boolean;
  slug?: string;
  name?: string;
  display_name?: string;
  terminal?: string;
  cwd?: string;
  space_id?: string;
  space_name?: string;
  folders?: Array<{ path?: string; alias?: string; git?: boolean }>;
}

export function normalizeFolderPath(rawPath: string): string {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (trimmed === '/' || trimmed === '~' || /^[a-z]:[\\/]$/i.test(trimmed)) return trimmed;
  return trimmed.replace(/[\\/]+$/, '') || (trimmed.startsWith('/') ? '/' : '');
}

export function extractFolderBasename(rawPath: string): string {
  const cleaned = normalizeFolderPath(rawPath);
  if (!cleaned || cleaned === '~' || cleaned === '/') return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return last === '~' ? '' : last;
}

export function disambiguateFolderAlias(rawPath: string, existing: readonly string[] = []): string {
  const norm = normalizeFolderPath(rawPath);
  const parts = norm.split(/[\\/]/).filter(Boolean);
  const base = parts[parts.length - 1] || 'folder';
  const taken = new Set(existing.map((a) => String(a || '').toLowerCase()).filter(Boolean));
  if (!taken.has(base.toLowerCase())) return base;
  const parent = parts.length >= 2 ? parts[parts.length - 2] : '';
  if (parent && parent !== '~') {
    const cand = `${parent}-${base}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  let n = 2;
  while (taken.has(`${base}-${n}`.toLowerCase())) n += 1;
  return `${base}-${n}`;
}

export function addProjectFolder(
  folders: readonly NewProjectFolderEntry[],
  rawPath: string,
): NewProjectFolderEntry[] {
  const norm = normalizeFolderPath(rawPath);
  if (!norm) return [...folders];
  if (folders.some((f) => normalizeFolderPath(f.path) === norm)) {
    return [...folders];
  }
  const alias = disambiguateFolderAlias(
    norm,
    folders.map((f) => f.alias),
  );
  return [...folders, { path: norm, alias }];
}

export function removeProjectFolder(
  folders: readonly NewProjectFolderEntry[],
  path: string,
): NewProjectFolderEntry[] {
  const target = normalizeFolderPath(path);
  return folders.filter((f) => normalizeFolderPath(f.path) !== target);
}

export function mergeDraftFolderPaths(
  folders: readonly NewProjectFolderEntry[],
  draft: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of folders) {
    const norm = normalizeFolderPath(item.path);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  const draftNorm = normalizeFolderPath(draft);
  if (draftNorm && !seen.has(draftNorm)) {
    seen.add(draftNorm);
    out.push(draftNorm);
  }
  return out;
}

export function buildNewProjectMachineOptions(params: {
  machines: readonly HcMachine[];
  pms: readonly PmRecord[];
  quickSessions?: readonly QuickSessionRecord[];
  hostLabel: string;
  hostConnected?: boolean;
}): NewProjectMachineOption[] {
  const { machines, pms, quickSessions = [], hostLabel, hostConnected = true } = params;
  const result: NewProjectMachineOption[] = [
    {
      value: '',
      label: hostLabel.trim() || 'Local',
      connected: hostConnected,
      isHost: true,
    },
  ];

  const seen = new Map<string, NewProjectMachineOption>();
  for (const m of machines) {
    const name = String(m?.name ?? '').trim();
    if (!name || seen.has(name)) continue;
    const connected = m.state === 'connected';
    seen.set(name, {
      value: name,
      label: name,
      connected,
      isHost: false,
      detail: m.why || m.state || undefined,
    });
  }

  for (const pm of pms) {
    const mName = String(pm?.machine ?? '').trim();
    if (mName && !seen.has(mName)) {
      seen.set(mName, {
        value: mName,
        label: mName,
        connected: true,
        isHost: false,
      });
    }
  }

  for (const q of quickSessions) {
    const mName = quickSessionMachine(q);
    if (mName && !seen.has(mName)) {
      seen.set(mName, {
        value: mName,
        label: mName,
        connected: true,
        isHost: false,
      });
    }
  }

  const remotes = Array.from(seen.values()).sort(
    (a, b) => Number(b.connected) - Number(a.connected) || a.label.localeCompare(b.label),
  );
  return [...result, ...remotes];
}

const BUILTIN_AGENT_KINDS = new Set<string>(COORDINATOR_AGENT_OPTIONS.map((opt) => opt.kind));
const DEFAULT_CUSTOM_AGENT_MODELS: readonly AgentModelPreset[] = [
  { value: '', label: 'Default', labelZh: '默认' },
];

function canonicalBuiltinKind(raw: string): BuiltinCoordinatorAgentKind | null {
  const low = String(raw ?? '').trim().toLowerCase();
  if (!low || !BUILTIN_AGENT_KINDS.has(low)) return null;
  return low as BuiltinCoordinatorAgentKind;
}

function lookupCatalogLabel(labels: Record<string, string> | undefined, kind: string): string {
  if (!labels || typeof labels !== 'object') return '';
  const direct = labels[kind];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const low = kind.toLowerCase();
  const lowerHit = labels[low];
  if (typeof lowerHit === 'string' && lowerHit.trim()) return lowerHit.trim();
  for (const [k, v] of Object.entries(labels)) {
    if (typeof v !== 'string' || !v.trim()) continue;
    if (k.trim().toLowerCase() === low) return v.trim();
  }
  return '';
}

function resolveCatalogArg(params: {
  machine?: string;
  providerCatalog?: ProviderCatalog | null;
  providerCatalogByMachine?: Readonly<Record<string, ProviderCatalog | undefined>> | null;
  state?: MachineProviderCatalogStateLike | null;
}): ProviderCatalog | undefined {
  if (params.providerCatalog !== undefined) {
    return normalizeProviderCatalog(params.providerCatalog);
  }
  const targetMachine = String(params.machine ?? '').trim();
  if (params.providerCatalogByMachine) {
    if (Object.prototype.hasOwnProperty.call(params.providerCatalogByMachine, targetMachine)) {
      return normalizeProviderCatalog(params.providerCatalogByMachine[targetMachine]);
    }
    return undefined;
  }
  if (params.state) {
    return resolveMachineProviderCatalog(params.state, targetMachine);
  }
  return undefined;
}

function mergeCatalogModelsForKind(params: {
  baseModels: readonly AgentModelPreset[];
  catalogAgents: readonly ProviderCatalogAgent[];
  catalogProfiles: readonly ProviderCatalogProfile[];
}): AgentModelPreset[] {
  const out: AgentModelPreset[] = params.baseModels.map((m) => ({ ...m }));
  const indexByValue = new Map<string, number>();
  out.forEach((m, idx) => indexByValue.set(m.value.toLowerCase(), idx));

  for (const agent of params.catalogAgents) {
    for (const entry of agent.models ?? []) {
      const val = typeof entry === 'string' ? entry.trim() : String(entry?.value ?? '').trim();
      const customLabel = typeof entry === 'string' ? '' : String(entry?.label ?? '').trim();
      const customLabelZh =
        typeof entry === 'string'
          ? undefined
          : typeof entry?.labelZh === 'string' && entry.labelZh.trim()
            ? entry.labelZh.trim()
            : undefined;

      if (!val) {
        if ((customLabel || customLabelZh) && indexByValue.has('')) {
          const idx = indexByValue.get('')!;
          out[idx] = {
            ...out[idx],
            ...(customLabel ? { label: customLabel } : {}),
            ...(customLabelZh ? { labelZh: customLabelZh } : customLabel ? { labelZh: undefined } : {}),
          };
        }
        continue;
      }

      const key = val.toLowerCase();
      if (indexByValue.has(key)) {
        if (customLabel || customLabelZh) {
          const idx = indexByValue.get(key)!;
          out[idx] = {
            ...out[idx],
            ...(customLabel ? { label: customLabel } : {}),
            ...(customLabelZh ? { labelZh: customLabelZh } : {}),
          };
        }
        continue;
      }

      indexByValue.set(key, out.length);
      out.push({
        value: val,
        label: customLabel || val,
        ...(customLabelZh ? { labelZh: customLabelZh } : {}),
      });
    }
  }

  for (const profile of params.catalogProfiles) {
    const val = String(profile.model ?? '').trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (indexByValue.has(key)) continue;

    const profileTag = String(profile.label ?? '').trim() || String(profile.name ?? '').trim();
    const label = !profileTag
      ? modelName(val) || val
      : profileTag.toLowerCase().includes(val.toLowerCase())
        ? profileTag
        : `${profileTag} · ${val}`;

    indexByValue.set(key, out.length);
    out.push({ value: val, label });
  }

  return out;
}

export function getCoordinatorAgentOptionsForMachine(
  params: {
    machine?: string;
    providerCatalog?: ProviderCatalog | null;
    providerCatalogByMachine?: Readonly<Record<string, ProviderCatalog | undefined>> | null;
    state?: MachineProviderCatalogStateLike | null;
  } = {},
): AgentKindOption[] {
  const catalog = resolveCatalogArg(params);
  if (!catalog) {
    return COORDINATOR_AGENT_OPTIONS.map((opt) => ({
      ...opt,
      models: opt.models.map((m) => ({ ...m })),
    }));
  }

  const agentsByKey = new Map<string, ProviderCatalogAgent[]>();
  const customOrder: Array<{ key: string; kind: string }> = [];

  for (const agent of catalog.agents ?? []) {
    const rawKind = String(agent?.kind ?? '').trim();
    if (!rawKind) continue;
    const builtin = canonicalBuiltinKind(rawKind);
    const key = builtin ?? rawKind.toLowerCase();
    const list = agentsByKey.get(key);
    if (list) {
      list.push(agent);
    } else {
      agentsByKey.set(key, [agent]);
      if (!builtin) {
        customOrder.push({ key, kind: rawKind });
      }
    }
  }

  const profilesByKey = new Map<string, ProviderCatalogProfile[]>();
  for (const profile of catalog.profiles ?? []) {
    const rawKind = String(profile?.kind ?? '').trim();
    if (!rawKind) continue;
    const key = canonicalBuiltinKind(rawKind) ?? rawKind.toLowerCase();
    const list = profilesByKey.get(key);
    if (list) list.push(profile);
    else profilesByKey.set(key, [profile]);
  }

  const resolveAgentLabel = (agents: readonly ProviderCatalogAgent[]): string => {
    for (const a of agents) {
      const lbl = String(a.label ?? '').trim();
      if (lbl) return lbl;
    }
    return '';
  };

  const resolveAgentPrimary = (
    agents: readonly ProviderCatalogAgent[],
    fallback: boolean,
  ): boolean => {
    for (const a of agents) {
      if (typeof a.primary === 'boolean') return a.primary;
    }
    return fallback;
  };

  const builtinOptions: AgentKindOption[] = COORDINATOR_AGENT_OPTIONS.map((opt) => {
    const matchedAgents = agentsByKey.get(opt.kind) ?? [];
    const matchedProfiles = profilesByKey.get(opt.kind) ?? [];
    const label =
      resolveAgentLabel(matchedAgents) ||
      lookupCatalogLabel(catalog.labels, opt.kind) ||
      opt.label;

    return {
      ...opt,
      label,
      primary: resolveAgentPrimary(matchedAgents, opt.primary),
      models: mergeCatalogModelsForKind({
        baseModels: opt.models,
        catalogAgents: matchedAgents,
        catalogProfiles: matchedProfiles,
      }),
    };
  });

  const customOptions: AgentKindOption[] = customOrder.map(({ key, kind }) => {
    const matchedAgents = agentsByKey.get(key) ?? [];
    const matchedProfiles = profilesByKey.get(key) ?? [];
    const label =
      resolveAgentLabel(matchedAgents) ||
      lookupCatalogLabel(catalog.labels, kind) ||
      kind;

    return {
      kind,
      label,
      accentColor: `var(--${pmColor(kind)})`,
      primary: resolveAgentPrimary(matchedAgents, false),
      models: mergeCatalogModelsForKind({
        baseModels: DEFAULT_CUSTOM_AGENT_MODELS,
        catalogAgents: matchedAgents,
        catalogProfiles: matchedProfiles,
      }),
    };
  });

  return [...builtinOptions, ...customOptions];
}

function normalizeKindTag(raw: unknown): string {
  return normalizeSessionKind(typeof raw === 'string' ? raw : String(raw ?? ''));
}

export function getAgentModelPresetsForMachine(params: {
  kind: CoordinatorAgentKind;
  machine: string;
  pms: readonly PmRecord[];
  tasks: readonly TaskRecord[];
  quickSessions?: readonly QuickSessionRecord[];
  providerCatalog?: ProviderCatalog | null;
  providerCatalogByMachine?: Readonly<Record<string, ProviderCatalog | undefined>> | null;
  state?: MachineProviderCatalogStateLike | null;
}): AgentModelPreset[] {
  const { kind, machine, pms, tasks, quickSessions = [] } = params;
  const trimmedKind = String(kind ?? '').trim();
  const targetKey = canonicalBuiltinKind(trimmedKind) ?? trimmedKind.toLowerCase();
  const catalog = resolveCatalogArg(params);

  const machineOptions = getCoordinatorAgentOptionsForMachine({
    machine,
    providerCatalog: catalog ?? null,
  });
  const matchedOption = machineOptions.find(
    (opt) => (canonicalBuiltinKind(opt.kind) ?? opt.kind.toLowerCase()) === targetKey,
  );

  let out: AgentModelPreset[];
  if (matchedOption) {
    out = matchedOption.models.map((m) => ({ ...m }));
  } else {
    const matchedProfiles = (catalog?.profiles ?? []).filter((p) => {
      const pKind = String(p?.kind ?? '').trim();
      if (!pKind) return false;
      return (canonicalBuiltinKind(pKind) ?? pKind.toLowerCase()) === targetKey;
    });
    out = mergeCatalogModelsForKind({
      baseModels: DEFAULT_CUSTOM_AGENT_MODELS,
      catalogAgents: [],
      catalogProfiles: matchedProfiles,
    });
  }

  const seen = new Set(out.map((m) => m.value.toLowerCase()));
  const targetMachine = String(machine ?? '').trim();

  const maybeAdd = (rawModel: unknown, rawKind: unknown, recMachine: unknown) => {
    if (String(recMachine ?? '').trim() !== targetMachine) return;
    const recKindTrimmed = String(rawKind ?? '').trim();
    if (!recKindTrimmed) return;
    const exactMatch = recKindTrimmed.toLowerCase() === targetKey;
    const normalizedMatch = Boolean(targetKey) && normalizeKindTag(recKindTrimmed) === targetKey;
    if (!exactMatch && !normalizedMatch) return;
    const val = String(rawModel ?? '').trim();
    if (!val || seen.has(val.toLowerCase())) return;
    seen.add(val.toLowerCase());
    out.push({
      value: val,
      label: modelName(val) || val,
    });
  };

  for (const pm of pms) {
    const pmKind = pm.kind || (typeof pm.agent === 'string' ? pm.agent : '');
    maybeAdd(pm.model, pmKind, pm.machine);
  }
  for (const q of quickSessions) {
    maybeAdd(q.model, q.kind, quickSessionMachine(q));
  }
  for (const tk of tasks) {
    maybeAdd(tk.worker?.model, tk.worker?.kind, tk.machine);
  }

  return out;
}

export function validateNewProjectName(
  rawName: string,
  lang: Lang,
  opts: {
    pms?: readonly PmRecord[];
    machine?: string;
    fallbackFromFolder?: string;
  } = {},
): { ok: boolean; name: string; error: string } {
  const zh = lang === 'zh';
  const trimmed = String(rawName ?? '').trim() || String(opts.fallbackFromFolder ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      name: '',
      error: zh ? '请输入项目名称' : 'Project name is required.',
    };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      name: trimmed,
      error: zh
        ? '项目名称不能包含换行或控制字符'
        : 'Project name cannot contain line breaks or control characters.',
    };
  }
  if (trimmed.length > PROJECT_NAME_MAX_LEN) {
    return {
      ok: false,
      name: trimmed,
      error: zh
        ? `项目名称过长（最多 ${PROJECT_NAME_MAX_LEN} 个字符）`
        : `Project name is too long (max ${PROJECT_NAME_MAX_LEN} characters).`,
    };
  }
  const targetMachine = String(opts.machine ?? '').trim();
  const low = trimmed.toLowerCase();
  const conflict = (opts.pms ?? []).find((p) => {
    if (!p || p.archived) return false;
    if (String(p.machine ?? '').trim() !== targetMachine) return false;
    const disp = projectDisplayName(p).trim().toLowerCase();
    return Boolean(disp) && disp === low;
  });
  if (conflict) {
    return {
      ok: false,
      name: trimmed,
      error: zh
        ? `该机器上已存在名为「${trimmed}」的活跃项目`
        : `An active project named "${trimmed}" already exists on this machine.`,
    };
  }
  return { ok: true, name: trimmed, error: '' };
}

export function findExistingOpenTasksForNewProject(params: {
  projectName: string;
  folders: readonly string[];
  machine: string;
  pms: readonly PmRecord[];
  tasks: readonly TaskRecord[];
}): TaskRecord[] {
  const targetMachine = String(params.machine ?? '').trim();
  const normName = String(params.projectName ?? '').trim().toLowerCase();
  const normFolders = new Set(
    params.folders.map((f) => normalizeFolderPath(f).toLowerCase()).filter(Boolean),
  );
  if (!normName && normFolders.size === 0) return [];

  const pmByName = new Map(params.pms.map((p) => [p.name, p]));
  return params.tasks.filter((tk) => {
    if (!tk || !OPEN_TASK_STATUSES.has(tk.status)) return false;
    if (String(tk.machine ?? '').trim() !== targetMachine) return false;
    const pmRec = pmByName.get(tk.pm);
    const pmProj = pmRec
      ? projectDisplayName(pmRec).trim().toLowerCase()
      : String(tk.sourcePm || tk.pm || '')
          .replace(/^[^/]+\//, '')
          .replace(/^pm-/, '')
          .trim()
          .toLowerCase();
    if (normName && pmProj === normName) return true;
    const pmRepo = pmRec?.repo ? normalizeFolderPath(pmRec.repo).toLowerCase() : '';
    if (pmRepo && normFolders.has(pmRepo)) return true;
    return false;
  });
}

export function needsRemoteSpaceAttach(machine?: string | null): boolean {
  return Boolean(String(machine ?? '').trim());
}

/**
 * Builds `pm.py start` argv aligned with `project-equal-folders-1to1-space`:
 * - Gateway host / local machine (`machine === ''`): runs `pm start` WITHOUT `--no-app-space`
 *   so the host directly creates the 1:1 Herdr Space.
 * - Remote `hc` machine (`machine !== ''`, e.g. `dev` / `mbp`): passes `--no-app-space` for Stage 1,
 *   which MUST be followed by Stage 2 (`hcAttachRemoteSpace`) to label `herdr.space`/`herdr.tab`
 *   on the host and run `pm project set-space` on the remote machine.
 */
export function buildStartProjectArgs(params: {
  name: string;
  folders: readonly string[];
  kind: CoordinatorAgentKind;
  model?: string;
  machine?: string;
  noAppSpace?: boolean;
}): string[] {
  const cleanFolders: string[] = [];
  const seen = new Set<string>();
  for (const raw of params.folders) {
    const norm = normalizeFolderPath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      cleanFolders.push(norm);
    }
  }

  const effName =
    String(params.name ?? '').trim() || extractFolderBasename(cleanFolders[0] ?? '');
  const trimmedModel = String(params.model ?? '').trim();
  const useNoAppSpace = params.noAppSpace ?? needsRemoteSpaceAttach(params.machine);

  const args: string[] = ['start'];
  for (const folder of cleanFolders) {
    args.push('--folder', folder);
  }
  if (effName) {
    args.push('--name', effName);
  }
  const trimmedKind = String(params.kind ?? '').trim() || 'claude';
  args.push('--kind', trimmedKind);
  if (trimmedModel) {
    args.push('--model', trimmedModel);
  }
  if (useNoAppSpace) {
    args.push('--no-app-space');
  }
  args.push('--json');
  return args;
}

export function parseStartProjectStdout(stdout: string): StartProjectJsonResult | null {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as StartProjectJsonResult;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Some environments may emit a warning line before the trailing JSON payload.
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try {
          const parsed = JSON.parse(lines[i]) as StartProjectJsonResult;
          if (parsed && typeof parsed === 'object') return parsed;
        } catch {
          /* continue */
        }
      }
    }
  }
  return null;
}

export function resolveCreatedProjectTarget(params: {
  parsed: StartProjectJsonResult | null;
  machine: string;
  fallbackName: string;
  folders: readonly string[];
  latestPms?: readonly PmRecord[];
}): { pmKey: string; slug: string; displayName: string } {
  const machine = String(params.machine ?? '').trim();
  const qualify = (rawName: string): string => {
    const clean = String(rawName ?? '').trim();
    if (!clean) return '';
    if (!machine) return clean;
    return clean.startsWith(`${machine}/`) ? clean : `${machine}/${clean}`;
  };

  const parsedName = String(params.parsed?.name ?? '').trim();
  const parsedSlug = String(params.parsed?.slug ?? '').trim();
  const parsedDisplay =
    String(params.parsed?.display_name ?? '').trim() ||
    String(params.fallbackName ?? '').trim() ||
    extractFolderBasename(params.folders[0] ?? '') ||
    parsedSlug;

  if (parsedName) {
    return {
      pmKey: qualify(parsedName),
      slug: parsedSlug || parsedName.replace(/^pm-/, ''),
      displayName: parsedDisplay,
    };
  }

  const pms = params.latestPms ?? [];
  const firstFolder = normalizeFolderPath(params.folders[0] ?? '');
  const matched =
    (parsedSlug
      ? pms.find(
          (p) =>
            !p.archived &&
            String(p.machine ?? '').trim() === machine &&
            (p.slug === parsedSlug || p.name === qualify(`pm-${parsedSlug}`)),
        )
      : null) ||
    (firstFolder
      ? pms.find(
          (p) =>
            !p.archived &&
            String(p.machine ?? '').trim() === machine &&
            normalizeFolderPath(p.repo || '') === firstFolder,
        )
      : null) ||
    (parsedDisplay
      ? pms.find(
          (p) =>
            !p.archived &&
            String(p.machine ?? '').trim() === machine &&
            (projectDisplayName(p) === parsedDisplay ||
              p.project === parsedDisplay ||
              p.name === qualify(`pm-${parsedDisplay}`)),
        )
      : null);

  if (matched?.name) {
    return {
      pmKey: qualify(matched.name),
      slug: String(matched.slug || parsedSlug || matched.name.replace(/^[^/]+\//, '').replace(/^pm-/, '')),
      displayName: projectDisplayName(matched) || parsedDisplay,
    };
  }

  const fallbackSlug = parsedSlug || parsedDisplay;
  return {
    pmKey: fallbackSlug ? qualify(fallbackSlug.startsWith('pm-') ? fallbackSlug : `pm-${fallbackSlug}`) : '',
    slug: fallbackSlug,
    displayName: parsedDisplay,
  };
}
