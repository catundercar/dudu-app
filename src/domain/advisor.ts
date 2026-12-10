import type {
  AdvisorConfig,
  AdvisorConfigResponse,
  AdvisorOverride,
  AdvisorSource,
  CommandResult,
  PmAdvisorState,
  PmRecord,
  ProfileSummary,
} from '../bridge/types';
import { type Lang, normalizeLang } from './i18n';

import {
  DEFAULT_ADVISOR_MAX_CALLS,
  buildAdviseConfigArgv as sharedConfigArgv,
  normalizeAdvisorProfileValue,
  readAdvisorMaxCalls,
} from '../shared/domain/advisor.js';

export { DEFAULT_ADVISOR_MAX_CALLS, normalizeAdvisorProfileValue };
export {
  ADVISOR_MAX_CALLS_MIN as MIN_ADVISOR_MAX_CALLS,
  ADVISOR_MAX_CALLS_MAX as MAX_ADVISOR_MAX_CALLS,
  ADVISOR_PROFILE_INHERIT,
  ADVISOR_PROFILE_OFF,
} from '../shared/domain/advisor.js';

export type AdvisorScope = 'project' | 'global';

export function normalizeAdvisorConfig(raw?: Partial<AdvisorConfig> | null): AdvisorConfig {
  return {
    profile: normalizeAdvisorProfileValue(raw?.profile),
    max_calls: readAdvisorMaxCalls(raw?.max_calls) ?? DEFAULT_ADVISOR_MAX_CALLS,
  };
}

export function normalizeAdvisorOverride(raw?: Partial<AdvisorOverride> | null): AdvisorOverride | null {
  if (!raw || typeof raw !== 'object') return null;
  const hasProfile = Object.prototype.hasOwnProperty.call(raw, 'profile') && raw.profile !== null && raw.profile !== undefined;
  const parsedMax = readAdvisorMaxCalls(raw.max_calls);
  if (!hasProfile && parsedMax === null) return null;
  return {
    profile: hasProfile ? normalizeAdvisorProfileValue(raw.profile) : null,
    max_calls: parsedMax,
  };
}

export function normalizeAdvisorSource(raw: unknown, effectiveProfile: string, override: AdvisorOverride | null): AdvisorSource {
  if (raw === 'project' || raw === 'global' || raw === 'none') return raw;
  if (!effectiveProfile) return 'none';
  if (override && (override.profile !== null || override.max_calls !== null)) return 'project';
  return 'global';
}

export function normalizePmAdvisorState(
  raw?: Partial<PmAdvisorState> | null,
  fallbackGlobal?: Partial<AdvisorConfig> | null,
): PmAdvisorState {
  const glob = normalizeAdvisorConfig(fallbackGlobal);
  if (!raw || typeof raw !== 'object') {
    return {
      profile: glob.profile,
      max_calls: glob.max_calls,
      source: glob.profile ? 'global' : 'none',
      override: null,
    };
  }
  const override = normalizeAdvisorOverride(raw.override);
  const profile =
    raw.profile !== undefined && raw.profile !== null
      ? normalizeAdvisorProfileValue(raw.profile)
      : override?.profile !== null && override?.profile !== undefined
        ? override.profile
        : glob.profile;
  const max_calls =
    readAdvisorMaxCalls(raw.max_calls) ?? override?.max_calls ?? glob.max_calls;
  const source = normalizeAdvisorSource(raw.source, profile, override);
  return {
    profile,
    max_calls,
    source,
    override,
  };
}

export function normalizeProfileSummaries(raw: unknown): ProfileSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: ProfileSummary[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<ProfileSummary>;
    const name = String(obj.name ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      kind: String(obj.kind ?? 'claude').trim() || 'claude',
      model: String(obj.model ?? '').trim(),
      effort: String(obj.effort ?? '').trim(),
    });
  }
  return out;
}

export function formatProfileMetadata(profile: ProfileSummary): string {
  const parts: string[] = [];
  if (profile.kind) parts.push(profile.kind);
  if (profile.model) parts.push(profile.model);
  const spec = parts.join(' · ');
  const effortSuffix = profile.effort ? ` (${profile.effort})` : '';
  return spec + effortSuffix;
}

export function formatProfileSummaryLabel(profile: ProfileSummary): string {
  const detail = formatProfileMetadata(profile);
  return profile.name + (profile.kind || profile.model ? ' — ' : '') + detail;
}

export interface MachineAdvisorStateLike {
  advisor?: AdvisorConfig;
  profiles?: ProfileSummary[];
  advisorByMachine?: Record<string, AdvisorConfig>;
  profilesByMachine?: Record<string, ProfileSummary[]>;
}

export function resolveMachineAdvisorConfig(
  state: MachineAdvisorStateLike | null | undefined,
  machine?: string | null,
): AdvisorConfig {
  const key = String(machine ?? '').trim();
  const byMachine = state?.advisorByMachine;
  if (byMachine && Object.prototype.hasOwnProperty.call(byMachine, key)) {
    return normalizeAdvisorConfig(byMachine[key]);
  }
  if (!key && state?.advisor) {
    return normalizeAdvisorConfig(state.advisor);
  }
  return normalizeAdvisorConfig(null);
}

export function resolveMachineProfiles(
  state: MachineAdvisorStateLike | null | undefined,
  machine?: string | null,
): ProfileSummary[] {
  const key = String(machine ?? '').trim();
  const byMachine = state?.profilesByMachine;
  if (byMachine && Object.prototype.hasOwnProperty.call(byMachine, key)) {
    return normalizeProfileSummaries(byMachine[key]);
  }
  if (!key && state?.profiles) {
    return normalizeProfileSummaries(state.profiles);
  }
  return [];
}

export interface BuildAdviseConfigArgvOptions {
  scope: AdvisorScope;
  projectSlug?: string | null;
  machine?: string | null;
  /**
   * Profile value to set:
   * - non-empty string: sets that profile
   * - `''` / `'off'` / `'none'`: explicitly disables advisor (serialized as `--profile off`)
   * - `undefined` / `null`: omits `--profile`
   */
  profile?: string | null;
  /** Positive integer cap per task (`--max-calls <n>`). */
  maxCalls?: number | null;
  previousMaxCalls?: number | null;
  /** Clears settings for the selected scope (`--clear`). Never combined with non-empty `--profile` or `--max-calls`. */
  clear?: boolean;
  /** Explicit read-only inspect (`--show`). */
  show?: boolean;
  /** Include `--json` (defaults to `true`). */
  json?: boolean;
  /** Pass `--force` to allow unknown profile names. */
  force?: boolean;
}

/**
 * Builds the `pm.py advise config ...` argv array for local or remote execution.
 */
export function buildAdviseConfigArgv(opts: BuildAdviseConfigArgvOptions): string[] {
  return sharedConfigArgv(opts);
}

export function buildAdviseConfigShowArgv(opts: {
  projectSlug?: string | null;
  machine?: string | null;
} = {}): string[] {
  const slug = opts.projectSlug?.trim();
  return buildAdviseConfigArgv({
    scope: slug ? 'project' : 'global',
    projectSlug: slug || undefined,
    machine: opts.machine,
    show: true,
    json: true,
  });
}

export function parseAdviseConfigResponse(stdout: string): AdvisorConfigResponse | null {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as Partial<AdvisorConfigResponse> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const globalCfg = normalizeAdvisorConfig(parsed.global);
    const projectOverride = normalizeAdvisorOverride(parsed.project);
    const effRaw = parsed.effective;
    const effProfile =
      effRaw && typeof effRaw === 'object'
        ? normalizeAdvisorProfileValue(effRaw.profile)
        : projectOverride?.profile !== null && projectOverride?.profile !== undefined
          ? projectOverride.profile
          : globalCfg.profile;
    const effMax =
      (effRaw && typeof effRaw === 'object' ? readAdvisorMaxCalls(effRaw.max_calls) : null) ??
      projectOverride?.max_calls ??
      globalCfg.max_calls;
    const effSource = normalizeAdvisorSource(effRaw?.source, effProfile, projectOverride);
    return {
      global: globalCfg,
      project: projectOverride,
      effective: {
        profile: effProfile,
        max_calls: effMax,
        source: effSource,
      },
      available_profiles: normalizeProfileSummaries(parsed.available_profiles),
    };
  } catch {
    return null;
  }
}

export function advisorResponseToPmState(res: AdvisorConfigResponse): PmAdvisorState {
  return {
    profile: res.effective.profile,
    max_calls: res.effective.max_calls,
    source: res.effective.source,
    override: res.project,
  };
}

/**
 * Recomputes a project's effective advisor state after a global-only config update
 * (`pm.py advise config` without `--project`) while preserving any existing per-project override.
 */
export function recomputePmAdvisorWithGlobal(
  override: AdvisorOverride | null | undefined,
  nextGlobal: Partial<AdvisorConfig> | null | undefined,
): PmAdvisorState {
  const glob = normalizeAdvisorConfig(nextGlobal);
  const ov = normalizeAdvisorOverride(override);
  const profile = ov && ov.profile !== null ? ov.profile : glob.profile;
  const max_calls = ov && ov.max_calls !== null ? ov.max_calls : glob.max_calls;
  const source = normalizeAdvisorSource(undefined, profile, ov);
  return {
    profile,
    max_calls,
    source,
    override: ov,
  };
}

export function isUnsupportedAdviseConfig(
  res: Pick<CommandResult, 'code' | 'stdout' | 'stderr'>,
): boolean {
  if (res.code === 0) return false;
  const text = `${res.stderr || ''}\n${res.stdout || ''}`;
  return (
    /invalid choice:\s*'advise'/i.test(text) ||
    /unrecognized arguments:.*\bconfig\b/i.test(text) ||
    /unknown command.*\badvise\b/i.test(text)
  );
}

/**
 * Formats a clear PM consultation directive for `/advise <question>` so the PM executes
 * `pm.py advise --pm --ask "..."` inside its own live terminal (non-blocking, works on both local & remote hosts).
 * Never begins with `/` so Claude Code PMs do not misinterpret the line as a local CLI slash command.
 */
export function buildAdvisePromptMessage(
  question: string,
  lang: Lang | string = 'en',
  effective?: Partial<PmAdvisorState> | null,
): string {
  const clean = String(question ?? '').trim();
  const prof = String(effective?.profile ?? '').trim();
  const resolved = normalizeLang(lang);
  if (resolved === 'zh') {
    const header = prof
      ? `[顾问咨询] 请调用 \`pm.py advise --pm --ask "..."\`（当前顾问：${prof}）向顾问咨询以下问题，并把顾问建议清晰整理后回复给我：`
      : '[顾问咨询] 请调用 `pm.py advise --pm --ask "..."` 向顾问咨询以下问题，并把顾问建议清晰整理后回复给我：';
    return `${header}\n\n${clean}`;
  }
  const header = prof
    ? `[Advisor Consultation] Please run \`pm.py advise --pm --ask "..."\` (configured advisor: ${prof}) to consult the advisor on the following question and reply with the advice:`
    : '[Advisor Consultation] Please run `pm.py advise --pm --ask "..."` to consult the advisor on the following question and reply with the advice:';
  return `${header}\n\n${clean}`;
}

export function isProjectExplicitlyDisabled(advisor?: Partial<PmAdvisorState> | null): boolean {
  return Boolean(advisor?.override && advisor.override.profile === '');
}

export function resolveAdvisorPmEffective(
  pm?: Partial<PmRecord> | null,
  fallbackGlobal?: Partial<AdvisorConfig> | null,
): PmAdvisorState {
  return normalizePmAdvisorState(pm?.advisor, fallbackGlobal);
}
