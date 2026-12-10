import { projectName } from '../shared/domain/merge.js';
import { folderName } from '../shared/domain/paths.js';
import type {
  PmRecord,
  TokenAgentFilter,
  TokenAgentRow,
  TokenAnalyticsPayload,
  TokenDimKey,
  TokenKpiSummary,
  TokenMetricKey,
  TokenModelRow,
  TokenPmSummary,
  TokenProjectScopeEntry,
  TokenRangeKey,
  TokenRangeSlice,
  TokenRawBucket,
  TokenRuntimeAgent,
  TokenTaskRow,
} from '../bridge/types';

export type {
  TokenAgentFilter,
  TokenAgentRow,
  TokenAnalyticsPayload,
  TokenDimKey,
  TokenKpiSummary,
  TokenMetricKey,
  TokenModelRow,
  TokenPmSummary,
  TokenProjectScopeEntry,
  TokenRangeKey,
  TokenRangeSlice,
  TokenRawBucket,
  TokenRuntimeAgent,
  TokenTaskRow,
};

export const TOKENS_EXPANDED_KEY = 'pm-dash.tokens.expanded';
export const TOKEN_RANGES: TokenRangeKey[] = ['today', '7d', '30d', 'all'];
export const TOKEN_METRICS: TokenMetricKey[] = ['tokens', 'cost', 'requests'];
export const TOKEN_DIMS: TokenDimKey[] = ['model', 'task', 'agent'];
export const TOKEN_AGENTS: TokenAgentFilter[] = ['all', 'claude', 'agy', 'codex', 'pi'];
export const RUNTIME_ORDER: TokenRuntimeAgent[] = ['claude', 'agy', 'codex', 'pi'];

/**
 * Fallback price-weighting ratios normalized to uncached input token units (1.0x),
 * mirroring `FALLBACK_PRICING` in `pmlib/views/tokens_cache.py`
 * (`input=3.0`, `output=15.0`, `cache_read=0.30`, `cache_write_5m=3.75`).
 */
export const FALLBACK_TOKEN_WEIGHTS = Object.freeze({
  input: 1.0,
  output: 5.0,
  cache_read: 0.1,
  cache_write: 1.25,
});

const AGENT_LABELS: Record<TokenRuntimeAgent, string> = {
  claude: 'Claude Code',
  agy: 'Antigravity (agy)',
  codex: 'Codex CLI',
  pi: 'pi Agent',
};

export interface SelectedTokenScope {
  key: string;
  label: string;
  ranges: Partial<Record<TokenRangeKey, TokenRangeSlice>> | null;
  scanMs: number;
}

export interface TokenBucketSegment {
  key: TokenRuntimeAgent | 'fable' | string;
  value: number;
}

export interface FilteredTokenBucket {
  key: string;
  label: string;
  value: number;
  total_tokens: number;
  weighted_tokens: number;
  cost_usd: number;
  estimated_cost_usd: number;
  requests: number;
  by_agent_tokens: Record<string, number>;
  by_agent_cost: Record<string, number>;
  by_agent_requests: Record<string, number>;
  segments: TokenBucketSegment[];
}

export type NormalizedTokenKpiSummary = TokenKpiSummary & {
  weighted_tokens: number;
  estimated_cost_usd: number;
  pm_weighted_tokens: number;
  pm_estimated_cost_usd: number;
};

export type NormalizedTokenPmSummary = TokenPmSummary & {
  weighted_tokens: number;
  estimated_cost_usd: number;
};

export type TokenBreakdownRow = (TokenTaskRow | TokenModelRow | TokenAgentRow) & {
  weighted_tokens: number;
  estimated_cost_usd: number;
};

export interface FilteredTokenSlice {
  range: TokenRangeKey | string;
  bucketMode: 'hour' | 'day' | 'week' | string;
  kpi: NormalizedTokenKpiSummary;
  pm: NormalizedTokenPmSummary;
  buckets: FilteredTokenBucket[];
  maxBucket: number;
  peakBucket: FilteredTokenBucket | null;
  rows: TokenBreakdownRow[];
  /** True when backend omitted `weighted_tokens` and client derived it gracefully. */
  isWeightedEstimated: boolean;
}

function isFiniteNonNeg(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

export function resolveEstimatedCostUsd(
  item?: { estimated_cost_usd?: number | null; cost_usd?: number | null } | null,
): number {
  if (isFiniteNonNeg(item?.estimated_cost_usd)) return item.estimated_cost_usd;
  if (isFiniteNonNeg(item?.cost_usd)) return item.cost_usd;
  return 0;
}

export function estimateWeightedTokensFromIo(
  io?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_tokens?: number | null;
    cache_write_tokens?: number | null;
  } | null,
): number {
  if (!io) return 0;
  const input = Math.max(0, Number(io.input_tokens) || 0);
  const output = Math.max(0, Number(io.output_tokens) || 0);
  const cacheRead = Math.max(0, Number(io.cache_read_tokens) || 0);
  const cacheWrite = Math.max(0, Number(io.cache_write_tokens) || 0);
  return Math.round(
    input * FALLBACK_TOKEN_WEIGHTS.input +
      output * FALLBACK_TOKEN_WEIGHTS.output +
      cacheRead * FALLBACK_TOKEN_WEIGHTS.cache_read +
      cacheWrite * FALLBACK_TOKEN_WEIGHTS.cache_write,
  );
}

function hasPositiveIo(
  io?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_tokens?: number | null;
    cache_write_tokens?: number | null;
  } | null,
): boolean {
  if (!io) return false;
  return (
    (Number(io.input_tokens) || 0) > 0 ||
    (Number(io.output_tokens) || 0) > 0 ||
    (Number(io.cache_read_tokens) || 0) > 0 ||
    (Number(io.cache_write_tokens) || 0) > 0
  );
}

export interface WeightedFallbackContext {
  sliceCostUsd?: number;
  sliceWeightedTokens?: number;
  sliceTotalTokens?: number;
}

/**
 * Resolves `weighted_tokens` with graceful degradation for legacy backends (`< c206f866`):
 * 1) Uses backend `weighted_tokens` when present.
 * 2) Otherwise derives price-weighted tokens from I/O breakdown (`1.0x in / 5.0x out / 0.1x cache_read / 1.25x cache_write`).
 * 3) Otherwise scales proportionally using slice cost or raw token ratio when available.
 * 4) Finally falls back to `total_tokens`.
 */
export function resolveWeightedTokens(
  item?: {
    weighted_tokens?: number | null;
    total_tokens?: number | null;
    cost_usd?: number | null;
    estimated_cost_usd?: number | null;
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_tokens?: number | null;
    cache_write_tokens?: number | null;
  } | null,
  ctx?: WeightedFallbackContext,
): number {
  if (!item) return 0;
  if (isFiniteNonNeg(item.weighted_tokens)) return Math.round(item.weighted_tokens);
  if (hasPositiveIo(item)) return estimateWeightedTokensFromIo(item);
  const estCost = resolveEstimatedCostUsd(item);
  const totalTok = Math.max(0, Number(item.total_tokens) || 0);
  if (
    ctx &&
    (ctx.sliceWeightedTokens ?? 0) > 0 &&
    (ctx.sliceCostUsd ?? 0) > 0 &&
    estCost > 0
  ) {
    return Math.round(ctx.sliceWeightedTokens! * (estCost / ctx.sliceCostUsd!));
  }
  if (
    ctx &&
    (ctx.sliceWeightedTokens ?? 0) > 0 &&
    (ctx.sliceTotalTokens ?? 0) > 0 &&
    totalTok > 0
  ) {
    return Math.round(ctx.sliceWeightedTokens! * (totalTok / ctx.sliceTotalTokens!));
  }
  return Math.round(totalTok);
}

/**
 * Converts a token chart bucket label to the viewer's local timezone when an exact UTC timestamp
 * (`start_ms` or `start_epoch` in seconds) is available.
 * - `hour` mode: formats `HH:00` in the device's local timezone.
 * - Other modes (`day`, `week`): preserves the server bucket label when no hourly shift applies.
 */
export function formatTokenBucketLabel(
  bucket: { label?: string; start_epoch?: number; start_ms?: number } | null | undefined,
  bucketMode: string = 'hour',
): string {
  if (!bucket) return '';
  const fallback = String(bucket.label ?? '');
  if (bucketMode === 'hour') {
    const startMs =
      typeof bucket.start_ms === 'number' && Number.isFinite(bucket.start_ms) && bucket.start_ms > 0
        ? bucket.start_ms
        : typeof bucket.start_epoch === 'number' &&
            Number.isFinite(bucket.start_epoch) &&
            bucket.start_epoch > 0
          ? bucket.start_epoch * 1000
          : 0;
    if (startMs > 0) {
      const d = new Date(startMs);
      if (Number.isFinite(d.getTime())) {
        return `${String(d.getHours()).padStart(2, '0')}:00`;
      }
    }
  }
  return fallback;
}

export function readTokensExpanded(
  storage?: Pick<Storage, 'getItem'> | null,
): boolean {
  try {
    return storage?.getItem?.(TOKENS_EXPANDED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeTokensExpanded(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  expanded: boolean,
): void {
  try {
    storage?.setItem?.(TOKENS_EXPANDED_KEY, expanded ? '1' : '0');
  } catch {
    // Ignore unavailable storage
  }
}

export function parseTokenAnalytics(text: string): TokenAnalyticsPayload | null {
  try {
    const data = JSON.parse(text) as Record<string, unknown> | null;
    if (
      !data ||
      typeof data !== 'object' ||
      data.version !== 1 ||
      !data.projects ||
      typeof data.projects !== 'object'
    ) {
      return null;
    }
    return data as unknown as TokenAnalyticsPayload;
  } catch {
    return null;
  }
}

export function formatTokens(n?: number | null): string {
  const v = Number(n) || 0;
  if (v <= 0) return '0';
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

export function formatCompactInt(n?: number | null): string {
  const v = Math.round(Number(n) || 0);
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatUsd(
  n?: number | null,
  opts: { decimals?: number } | number = {},
): string {
  const decimals = typeof opts === 'number' ? opts : (opts?.decimals ?? 2);
  const v = Number(n) || 0;
  if (v <= 0) return '$0.00';
  if (v < 0.01) return '<$0.01';
  const [intPart, decPart] = v.toFixed(decimals).split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return decPart !== undefined ? `$${formattedInt}.${decPart}` : `$${formattedInt}`;
}

export function formatPct(ratio?: number | null, decimals: number = 1): string {
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  return `${(r * 100).toFixed(decimals)}%`;
}

function pmProjectName(pm?: PmRecord | null): string {
  if (!pm) return '';
  if (pm.sourceName) return projectName(pm);
  return projectName({ ...pm, name: String(pm.name ?? '').replace(/^[^/]+\//, '') });
}

export interface TokenAnalyticsInput {
  scan_ms?: number;
  machine?: string;
  projects?: Record<
    string,
    {
      slug?: string;
      pm_name?: string;
      project?: string;
      machine?: string;
      ranges?: Partial<Record<TokenRangeKey, unknown>>;
    }
  >;
}

export function selectTokenScope(
  data: TokenAnalyticsPayload | TokenAnalyticsInput | null | undefined,
  scope: string = '',
  pms: PmRecord[] = [],
): SelectedTokenScope | null {
  const projects = data?.projects;
  if (!projects || typeof projects !== 'object') return null;

  const cleanScope = typeof scope === 'string' ? scope.trim() : '';
  if (!cleanScope || cleanScope === '__all__' || cleanScope.toLowerCase() === 'all') {
    return {
      key: '__all__',
      label: '',
      ranges:
        (projects.__all__?.ranges as Partial<Record<TokenRangeKey, TokenRangeSlice>> | undefined) ||
        null,
      scanMs: Number(data?.scan_ms) || 0,
    };
  }

  const scopeMachine = cleanScope.includes('/')
    ? cleanScope.slice(0, cleanScope.indexOf('/'))
    : '';
  const strippedMachineScope = cleanScope.includes('/')
    ? cleanScope.slice(cleanScope.indexOf('/') + 1)
    : '';
  const bareScope = (strippedMachineScope || cleanScope).replace(/^pm-/, '');

  const pmObj = Array.isArray(pms)
    ? pms.find(
        (p) =>
          p?.name === cleanScope ||
          (!scopeMachine && !p?.machine &&
            (p?.sourceName === cleanScope ||
              p?.slug === bareScope ||
              p?.project === bareScope ||
              p?.name === `pm-${bareScope}`)) ||
          (strippedMachineScope &&
            (!scopeMachine || String(p?.machine ?? '') === scopeMachine) &&
            (p?.name === strippedMachineScope ||
              p?.sourceName === strippedMachineScope ||
              p?.sourceName === `pm-${bareScope}` ||
              p?.slug === bareScope ||
              p?.slug === strippedMachineScope)),
      ) ?? null
    : null;
  const pmRec = pmObj as Record<string, unknown> | null;
  const targetMachine = String(pmObj?.machine ?? scopeMachine ?? '').trim();

  const qualifiedCandidates = targetMachine
    ? [
        cleanScope,
        pmObj?.slug ? `${targetMachine}/${pmObj.slug}` : '',
        pmObj?.sourceName ? `${targetMachine}/${pmObj.sourceName}` : '',
        pmObj?.sourceName ? `${targetMachine}/${pmObj.sourceName.replace(/^pm-/, '')}` : '',
        strippedMachineScope ? `${targetMachine}/${strippedMachineScope}` : '',
        strippedMachineScope ? `${targetMachine}/${strippedMachineScope.replace(/^pm-/, '')}` : '',
      ].filter(Boolean)
    : [];

  const unqualifiedCandidates = [
    cleanScope,
    cleanScope.replace(/^pm-/, ''),
    strippedMachineScope,
    strippedMachineScope.replace(/^pm-/, ''),
    pmObj?.slug,
    pmObj?.sourceName,
    pmObj?.sourceName?.replace(/^pm-/, ''),
    pmRec?.display_name,
    pmRec?.space_name,
    pmObj?.project,
    folderName(pmObj?.repo),
  ].filter(Boolean);

  const buildMatch = (
    slug: string,
    entry: { pm_name?: string; project?: string; ranges?: Partial<Record<TokenRangeKey, unknown>> },
  ): SelectedTokenScope => {
    const isNoWorkspace = slug === '__no_workspace__' || entry?.pm_name === '__no_workspace__';
    return {
      key: slug,
      label: isNoWorkspace
        ? 'Temp Sessions'
        : (pmObj ? pmProjectName(pmObj) : '') || entry?.project || slug,
      ranges: (entry?.ranges as Partial<Record<TokenRangeKey, TokenRangeSlice>> | undefined) || null,
      scanMs: Number(data?.scan_ms) || 0,
    };
  };

  // Pass 1: exact machine-qualified match (prevents cross-machine slug collision)
  for (const cand of qualifiedCandidates) {
    const lower = String(cand).toLowerCase();
    for (const [slug, entry] of Object.entries(projects)) {
      if (slug === '__all__') continue;
      if (
        slug.toLowerCase() === lower ||
        String(entry?.pm_name || '').toLowerCase() === lower
      ) {
        return buildMatch(slug, entry);
      }
    }
  }

  // Pass 2: match entries belonging to the exact same machine (strict cross-machine isolation)
  const payloadMachine = String((data as unknown as Record<string, unknown> | null)?.machine ?? '').trim();
  for (const cand of unqualifiedCandidates) {
    const lower = String(cand).toLowerCase();
    for (const [slug, entry] of Object.entries(projects)) {
      if (slug === '__all__') continue;
      const entryRec = entry as unknown as Record<string, unknown> | null;
      const entryMachine = String(
        entryRec?.machine ?? (slug.includes('/') ? slug.slice(0, slug.indexOf('/')) : payloadMachine),
      ).trim();
      if (targetMachine && entryMachine !== targetMachine) continue;
      if (!targetMachine && entryMachine) continue;
      const bareSlug = slug.includes('/') ? slug.slice(slug.indexOf('/') + 1) : slug;
      const barePmName = String(entry?.pm_name || '').includes('/')
        ? String(entry?.pm_name || '').slice(String(entry?.pm_name || '').indexOf('/') + 1)
        : String(entry?.pm_name || '');
      if (
        slug.toLowerCase() === lower ||
        bareSlug.toLowerCase() === lower ||
        String(entry?.pm_name || '').toLowerCase() === lower ||
        barePmName.toLowerCase() === lower ||
        String(entry?.project || '').toLowerCase() === lower
      ) {
        return buildMatch(slug, entry);
      }
    }
  }

  // Scope has no recorded usage yet: return empty range structure instead of falling back to __all__.
  return {
    key: cleanScope,
    label:
      (pmObj ? pmProjectName(pmObj) : '') ||
      (strippedMachineScope || cleanScope).replace(/^pm-/, ''),
    ranges: null,
    scanMs: Number(data?.scan_ms) || 0,
  };
}

function emptyPmSummary(): NormalizedTokenPmSummary {
  return {
    total_tokens: 0,
    weighted_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    prompt_tokens: 0,
    requests: 0,
    errors: 0,
    sessions: 0,
    cost_usd: 0,
    estimated_cost_usd: 0,
    cache_savings_usd: 0,
    cache_hit_rate: 0,
    share: 0,
    agents: [],
    models: [],
    by_agent: {},
  };
}

function emptySlice(range: TokenRangeKey | string = 'today'): TokenRangeSlice {
  return {
    range,
    bucket_mode: range === 'today' ? 'hour' : 'day',
    kpi: {
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      prompt_tokens: 0,
      requests: 0,
      errors: 0,
      tasks: 0,
      sessions: 0,
      cost_usd: 0,
      cache_savings_usd: 0,
      cache_hit_rate: 0,
      pm_tokens: 0,
      pm_cost_usd: 0,
      pm_requests: 0,
      pm_sessions: 0,
      by_agent_hit_rate: {},
      by_agent_requests: {},
    },
    pm: emptyPmSummary(),
    buckets: [],
    by_model: [],
    by_task: [],
    by_agent: RUNTIME_ORDER.map((a) => ({
      agent: a,
      label: AGENT_LABELS[a],
      requests: 0,
      errors: 0,
      sessions: 0,
      tasks: 0,
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cache_write_available: a !== 'agy',
      cache_hit_rate: 0,
      cost_usd: 0,
      cache_savings_usd: 0,
      pm_tokens: 0,
      pm_cost_usd: 0,
      pm_requests: 0,
      pm_sessions: 0,
    })),
  };
}

export function selectBreakdownRows<T>(
  rows: T[] = [],
  dim: TokenDimKey | string = 'task',
  limit: number = 6,
): T[] {
  const list = Array.isArray(rows) ? rows : [];
  if (dim === 'agent') return list.slice(0, 4);
  if (dim !== 'task' || list.length <= limit) return list.slice(0, limit);

  const asTask = (r: T) => r as unknown as Partial<TokenTaskRow> | null | undefined;
  const top = list.slice(0, limit);
  const topIds = new Set(top.map((r) => asTask(r)?.id));
  const extraPm = list.slice(limit).filter((r) => {
    const tr = asTask(r);
    return (
      tr?.role === 'pm' &&
      ((tr.total_tokens || 0) > 0 || (tr.requests || 0) > 0) &&
      !topIds.has(tr.id)
    );
  });
  if (!extraPm.length) return top;

  const keepNonPm = Math.max(0, limit - extraPm.length);
  const kept: T[] = [];
  for (const r of top) {
    const tr = asTask(r);
    if (tr?.role === 'pm' || kept.filter((x) => asTask(x)?.role !== 'pm').length < keepNonPm) {
      kept.push(r);
    }
  }
  return [...kept, ...extraPm];
}

export interface SparklineBucketInput {
  value?: number;
  weighted_tokens?: number;
  estimated_cost_usd?: number;
  cost_usd?: number;
  total_tokens?: number;
}

export function sparklineBars(
  buckets: SparklineBucketInput[] = [],
  count: number = 12,
  metric: 'auto' | 'cost' | 'weighted' | 'tokens' = 'auto',
): number[] {
  const list = Array.isArray(buckets) ? buckets : [];
  if (!list.length) return Array.from({ length: count }, () => 0);

  const readVal = (b?: SparklineBucketInput | null): number => {
    if (!b) return 0;
    if (metric === 'cost') return resolveEstimatedCostUsd(b);
    if (metric === 'weighted') return resolveWeightedTokens(b);
    if (metric === 'tokens') return Math.max(0, Number(b.total_tokens) || 0);
    if (isFiniteNonNeg(b.value)) return b.value;
    if (isFiniteNonNeg(b.weighted_tokens)) return b.weighted_tokens;
    return Math.max(0, Number(b.total_tokens) || 0);
  };

  const activeEnd = list.reduce((last, b, idx) => (readVal(b) > 0 ? idx : last), -1);
  let slice: SparklineBucketInput[];
  if (list.length <= count) {
    slice = list;
  } else if (activeEnd >= 0) {
    const start = Math.max(0, Math.min(list.length - count, activeEnd - count + 1));
    slice = list.slice(start, start + count);
  } else {
    slice = list.slice(-count);
  }

  const vals = slice.map((b) => readVal(b));
  const peak = Math.max(1e-9, ...vals);
  const ratios = vals.map((v) => (v > 0 ? Math.max(0.14, v / peak) : 0));
  while (ratios.length < count) ratios.unshift(0);
  return ratios;
}

export type TokenSliceInput = Partial<Omit<TokenRangeSlice, 'kpi' | 'pm'>> & {
  kpi?: Partial<TokenKpiSummary>;
  pm?: Partial<TokenPmSummary>;
};

export function filterTokenSlice(
  rawSlice: TokenRangeSlice | TokenSliceInput | null | undefined,
  opts: {
    agent?: TokenAgentFilter | string;
    metric?: TokenMetricKey;
    dim?: TokenDimKey;
    /**
     * Controls what `metric: 'tokens'` plots and sorts by:
     * - `'raw'` (default): preserves raw `total_tokens` & `by_agent_tokens` for contract compatibility.
     * - `'weighted'`: uses price-weighted effective tokens (`weighted_tokens`) for charts & rankings.
     */
    tokenMode?: 'raw' | 'weighted';
  } = {},
): FilteredTokenSlice {
  const { agent = 'all', metric = 'tokens', dim = 'task', tokenMode = 'raw' } = opts;
  const fallback = emptySlice();
  const base = rawSlice && typeof rawSlice === 'object' ? rawSlice : fallback;
  const rawKpi = base.kpi && typeof base.kpi === 'object' ? base.kpi : undefined;
  const baseKpi: TokenKpiSummary = { ...fallback.kpi, ...(rawKpi || {}) };
  const isRuntimeAgent = (RUNTIME_ORDER as readonly string[]).includes(agent);
  const activeAgent: TokenAgentFilter = isRuntimeAgent ? (agent as TokenRuntimeAgent) : 'all';

  let kpi: NormalizedTokenKpiSummary;
  let pm: NormalizedTokenPmSummary;
  let isWeightedEstimated = false;

  if (activeAgent === 'all') {
    const hasBackendWeighted = isFiniteNonNeg(rawKpi?.weighted_tokens);
    isWeightedEstimated = !hasBackendWeighted && (baseKpi.total_tokens || 0) > 0;
    const estCost = resolveEstimatedCostUsd(rawKpi);
    const weightedTok = resolveWeightedTokens(rawKpi);
    const kpiCtx: WeightedFallbackContext = {
      sliceCostUsd: estCost,
      sliceWeightedTokens: weightedTok,
      sliceTotalTokens: baseKpi.total_tokens || 0,
    };

    if (base.pm && typeof base.pm === 'object') {
      const pmEstCost = resolveEstimatedCostUsd(base.pm);
      const pmWeighted = isFiniteNonNeg(base.pm.weighted_tokens)
        ? Math.round(base.pm.weighted_tokens)
        : hasPositiveIo(base.pm)
          ? estimateWeightedTokensFromIo(base.pm)
          : isFiniteNonNeg(rawKpi?.pm_weighted_tokens)
            ? Math.round(rawKpi!.pm_weighted_tokens!)
            : resolveWeightedTokens(base.pm, kpiCtx);
      pm = {
        ...emptyPmSummary(),
        ...base.pm,
        weighted_tokens: pmWeighted,
        estimated_cost_usd: pmEstCost,
      };
    } else {
      // Backwards-compatible derivation from by_task when reading pre-pm cached JSON
      const pmRows = (base.by_task || []).filter((r) => r?.role === 'pm');
      const pmTok = pmRows.reduce((s, r) => s + (Number(r.total_tokens) || 0), 0);
      const pmCost = pmRows.reduce((s, r) => s + resolveEstimatedCostUsd(r), 0);
      const pmWeighted = pmRows.reduce((s, r) => s + resolveWeightedTokens(r, kpiCtx), 0);
      const pmReqs = pmRows.reduce((s, r) => s + (Number(r.requests) || 0), 0);
      pm = {
        ...emptyPmSummary(),
        total_tokens: pmTok,
        weighted_tokens: pmWeighted,
        cost_usd: pmCost,
        estimated_cost_usd: pmCost,
        requests: pmReqs,
        share: (baseKpi.total_tokens || 0) > 0 ? pmTok / baseKpi.total_tokens : 0,
      };
    }

    const pmWeightedFinal = isFiniteNonNeg(rawKpi?.pm_weighted_tokens)
      ? Math.round(rawKpi!.pm_weighted_tokens!)
      : pm.weighted_tokens;
    const pmEstCostFinal = isFiniteNonNeg(rawKpi?.pm_estimated_cost_usd)
      ? rawKpi!.pm_estimated_cost_usd!
      : pm.estimated_cost_usd;

    kpi = {
      ...baseKpi,
      weighted_tokens: weightedTok,
      estimated_cost_usd: estCost,
      pm_weighted_tokens: pmWeightedFinal,
      pm_estimated_cost_usd: pmEstCostFinal,
    };
  } else {
    const rawAgRow = (base.by_agent || []).find((a) => a.agent === activeAgent);
    const agRow = rawAgRow || fallback.by_agent.find((a) => a.agent === activeAgent)!;
    const hasBackendWeighted = isFiniteNonNeg(rawAgRow?.weighted_tokens);
    isWeightedEstimated = !hasBackendWeighted && (agRow.total_tokens || 0) > 0;
    const promptTok =
      (agRow.input_tokens || 0) +
      (agRow.cache_read_tokens || 0) +
      (agRow.cache_write_tokens || 0);
    const agEstCost = resolveEstimatedCostUsd(agRow);
    const agWeighted = resolveWeightedTokens(agRow);
    const agCtx: WeightedFallbackContext = {
      sliceCostUsd: agEstCost,
      sliceWeightedTokens: agWeighted,
      sliceTotalTokens: agRow.total_tokens || 0,
    };

    const pmAg = base.pm?.by_agent?.[activeAgent];
    const pmTok = pmAg ? Number(pmAg.total_tokens) || 0 : Number(agRow.pm_tokens) || 0;
    const pmCost = pmAg
      ? resolveEstimatedCostUsd(pmAg)
      : isFiniteNonNeg(agRow.pm_estimated_cost_usd)
        ? agRow.pm_estimated_cost_usd
        : Number(agRow.pm_cost_usd) || 0;
    const pmWeighted =
      pmAg && isFiniteNonNeg(pmAg.weighted_tokens)
        ? Math.round(pmAg.weighted_tokens)
        : pmAg && hasPositiveIo(pmAg)
          ? estimateWeightedTokensFromIo(pmAg)
          : isFiniteNonNeg(agRow.pm_weighted_tokens)
            ? Math.round(agRow.pm_weighted_tokens)
            : resolveWeightedTokens(
                { total_tokens: pmTok, cost_usd: pmCost, estimated_cost_usd: pmCost },
                agCtx,
              );
    const pmReqs = pmAg ? Number(pmAg.requests) || 0 : Number(agRow.pm_requests) || 0;
    const pmSess = pmAg ? Number(pmAg.sessions) || 0 : Number(agRow.pm_sessions) || 0;

    kpi = {
      total_tokens: agRow.total_tokens || 0,
      weighted_tokens: agWeighted,
      input_tokens: agRow.input_tokens || 0,
      output_tokens: agRow.output_tokens || 0,
      cache_read_tokens: agRow.cache_read_tokens || 0,
      cache_write_tokens: agRow.cache_write_tokens || 0,
      prompt_tokens: promptTok,
      requests: agRow.requests || 0,
      errors: agRow.errors || 0,
      tasks: agRow.tasks || 0,
      sessions: agRow.sessions || 0,
      cost_usd: agRow.cost_usd || 0,
      estimated_cost_usd: agEstCost,
      cache_savings_usd: agRow.cache_savings_usd || 0,
      cache_hit_rate: agRow.cache_hit_rate || 0,
      pm_tokens: pmTok,
      pm_weighted_tokens: pmWeighted,
      pm_cost_usd: pmCost,
      pm_estimated_cost_usd: pmCost,
      pm_requests: pmReqs,
      pm_sessions: pmSess,
      by_agent_hit_rate: agRow.cache_hit_rate ? { [activeAgent]: agRow.cache_hit_rate } : {},
      by_agent_requests: agRow.requests ? { [activeAgent]: agRow.requests } : {},
    };
    pm = {
      ...emptyPmSummary(),
      ...(pmAg || {}),
      total_tokens: pmTok,
      weighted_tokens: pmWeighted,
      cost_usd: pmCost,
      estimated_cost_usd: pmCost,
      requests: pmReqs,
      sessions: pmSess,
      share: kpi.total_tokens > 0 ? pmTok / kpi.total_tokens : 0,
      agents: pmTok > 0 ? [activeAgent] : [],
      models: Array.isArray(pmAg?.models) ? pmAg.models : [],
    };
  }

  const sliceCtx: WeightedFallbackContext = {
    sliceCostUsd: kpi.estimated_cost_usd,
    sliceWeightedTokens: kpi.weighted_tokens,
    sliceTotalTokens: kpi.total_tokens,
  };

  const rawBuckets = Array.isArray(base.buckets) ? base.buckets : [];
  const useWeightedMode = metric === 'tokens' && tokenMode === 'weighted';
  const metricField =
    metric === 'cost'
      ? 'by_agent_cost'
      : metric === 'requests'
        ? 'by_agent_requests'
        : 'by_agent_tokens';

  const buckets: FilteredTokenBucket[] = rawBuckets.map((b) => {
    const agents: readonly TokenRuntimeAgent[] =
      activeAgent === 'all' ? RUNTIME_ORDER : [activeAgent];
    const bTotalTokens =
      activeAgent === 'all'
        ? Number(b.total_tokens) || 0
        : Number(b.by_agent_tokens?.[activeAgent]) || 0;
    const bEstCost =
      activeAgent === 'all'
        ? resolveEstimatedCostUsd(b)
        : Number(b.by_agent_cost?.[activeAgent]) || 0;
    const bRequests =
      activeAgent === 'all'
        ? Number(b.requests) || 0
        : Number(b.by_agent_requests?.[activeAgent]) || 0;

    let bWeightedTokens: number;
    if (activeAgent === 'all') {
      bWeightedTokens = resolveWeightedTokens(b, sliceCtx);
    } else if (isFiniteNonNeg(b.weighted_tokens) && b.weighted_tokens > 0) {
      const allCost = resolveEstimatedCostUsd(b);
      const allTok = Number(b.total_tokens) || 0;
      if (allCost > 0 && bEstCost > 0) {
        bWeightedTokens = Math.round(b.weighted_tokens * Math.min(1, bEstCost / allCost));
      } else if (allTok > 0 && bTotalTokens > 0) {
        bWeightedTokens = Math.round(b.weighted_tokens * Math.min(1, bTotalTokens / allTok));
      } else {
        bWeightedTokens = 0;
      }
    } else {
      bWeightedTokens = resolveWeightedTokens(
        { total_tokens: bTotalTokens, cost_usd: bEstCost, estimated_cost_usd: bEstCost },
        sliceCtx,
      );
    }

    let val = 0;
    const segments: TokenBucketSegment[] = [];

    if (useWeightedMode) {
      val = bWeightedTokens;
      if (val > 0) {
        const costMap = b.by_agent_cost || {};
        const tokMap = b.by_agent_tokens || {};
        const costSum = agents.reduce((s, a) => s + (Number(costMap[a]) || 0), 0);
        const weightMap = costSum > 0 ? costMap : tokMap;
        const weightSum = agents.reduce((s, a) => s + (Number(weightMap[a]) || 0), 0);
        if (weightSum > 0) {
          for (const a of agents) {
            const rawShare = Number(weightMap[a]) || 0;
            if (rawShare <= 0) continue;
            const segTotal = val * (rawShare / weightSum);
            if (a === 'claude') {
              const advRaw =
                costSum > 0 ? Number(b.advisor_cost) || 0 : Number(b.advisor_tokens) || 0;
              const advRatio = rawShare > 0 ? Math.min(1, Math.max(0, advRaw / rawShare)) : 0;
              const advPart = segTotal * advRatio;
              const mainPart = Math.max(0, segTotal - advPart);
              if (mainPart > 0) segments.push({ key: 'claude', value: mainPart });
              if (advPart > 0) segments.push({ key: 'fable', value: advPart });
            } else {
              segments.push({ key: a, value: segTotal });
            }
          }
        } else {
          segments.push({ key: activeAgent === 'all' ? 'claude' : activeAgent, value: val });
        }
      }
    } else {
      const map = b[metricField] || {};
      for (const a of agents) {
        const av = Number(map[a]) || 0;
        if (av <= 0) continue;
        if (a === 'claude') {
          const advVal =
            metric === 'cost'
              ? Number(b.advisor_cost) || 0
              : metric === 'tokens'
                ? Number(b.advisor_tokens) || 0
                : 0;
          const advPart = Math.min(av, Math.max(0, advVal));
          const mainPart = Math.max(0, av - advPart);
          if (mainPart > 0) segments.push({ key: 'claude', value: mainPart });
          if (advPart > 0) segments.push({ key: 'fable', value: advPart });
        } else {
          segments.push({ key: a, value: av });
        }
        val += av;
      }

      const scalarFallback =
        metric === 'cost' ? bEstCost : metric === 'requests' ? bRequests : bTotalTokens;
      if (activeAgent === 'all' && val === 0 && scalarFallback > 0) {
        val = scalarFallback;
        segments.push({ key: 'claude', value: val });
      }
    }

    return {
      key: b.key,
      label: formatTokenBucketLabel(b, base.bucket_mode || 'hour'),
      value: val,
      total_tokens: bTotalTokens,
      weighted_tokens: bWeightedTokens,
      cost_usd:
        activeAgent === 'all'
          ? Number(b.cost_usd) || 0
          : Number(b.by_agent_cost?.[activeAgent]) || 0,
      estimated_cost_usd: bEstCost,
      requests: bRequests,
      by_agent_tokens: b.by_agent_tokens || {},
      by_agent_cost: b.by_agent_cost || {},
      by_agent_requests: b.by_agent_requests || {},
      segments,
    };
  });

  const maxBucket = Math.max(0, ...buckets.map((b) => b.value));
  const peakBucket = buckets.reduce<FilteredTokenBucket | null>(
    (best, b) => (b.value > (best?.value || 0) ? b : best),
    null,
  );

  const sortRows = <
    T extends {
      estimated_cost_usd: number;
      weighted_tokens: number;
      requests: number;
      total_tokens: number;
    },
  >(
    a: T,
    b: T,
  ) => {
    if (metric === 'cost') return b.estimated_cost_usd - a.estimated_cost_usd;
    if (metric === 'requests') return b.requests - a.requests;
    return useWeightedMode
      ? b.weighted_tokens - a.weighted_tokens
      : b.total_tokens - a.total_tokens;
  };

  let rows: TokenBreakdownRow[] = [];
  if (dim === 'model') {
    rows = (base.by_model || [])
      .filter((m) => activeAgent === 'all' || m.agent === activeAgent)
      .map((m) => ({
        ...m,
        weighted_tokens: resolveWeightedTokens(m, sliceCtx),
        estimated_cost_usd: resolveEstimatedCostUsd(m),
      }))
      .sort(sortRows);
  } else if (dim === 'agent') {
    const sourceAgents =
      Array.isArray(base.by_agent) && base.by_agent.length > 0 ? base.by_agent : fallback.by_agent;
    rows = sourceAgents
      .filter((a) => activeAgent === 'all' || a.agent === activeAgent)
      .map((a) => {
        const aEstCost = resolveEstimatedCostUsd(a);
        const aWeighted = resolveWeightedTokens(a, sliceCtx);
        const aPmEstCost = isFiniteNonNeg(a.pm_estimated_cost_usd)
          ? a.pm_estimated_cost_usd
          : Number(a.pm_cost_usd) || 0;
        const aPmWeighted = isFiniteNonNeg(a.pm_weighted_tokens)
          ? Math.round(a.pm_weighted_tokens)
          : resolveWeightedTokens(
              {
                total_tokens: a.pm_tokens,
                cost_usd: aPmEstCost,
                estimated_cost_usd: aPmEstCost,
              },
              {
                sliceCostUsd: aEstCost,
                sliceWeightedTokens: aWeighted,
                sliceTotalTokens: a.total_tokens || 0,
              },
            );
        return {
          ...a,
          weighted_tokens: aWeighted,
          estimated_cost_usd: aEstCost,
          pm_weighted_tokens: aPmWeighted,
          pm_estimated_cost_usd: aPmEstCost,
        };
      });
  } else {
    rows = (base.by_task || [])
      .map((tRow): (TokenTaskRow & { weighted_tokens: number; estimated_cost_usd: number }) | null => {
        if (activeAgent === 'all') {
          return {
            ...tRow,
            weighted_tokens: resolveWeightedTokens(tRow, sliceCtx),
            estimated_cost_usd: resolveEstimatedCostUsd(tRow),
          };
        }
        const tok = Number(tRow.by_agent?.[activeAgent]) || 0;
        const cost = Number(tRow.by_agent_cost?.[activeAgent]) || 0;
        const reqs = Number(tRow.by_agent_requests?.[activeAgent]) || 0;
        if (tok <= 0 && reqs <= 0) return null;
        const io = tRow.by_agent_io?.[activeAgent];
        const rowEstCost = resolveEstimatedCostUsd(tRow);
        const rowWeighted =
          io && hasPositiveIo(io)
            ? estimateWeightedTokensFromIo(io)
            : tRow.agents?.length === 1 &&
                tRow.agents[0] === activeAgent &&
                isFiniteNonNeg(tRow.weighted_tokens)
              ? Math.round(tRow.weighted_tokens)
              : rowEstCost > 0 && cost > 0
                ? Math.round(
                    resolveWeightedTokens(tRow, sliceCtx) * Math.min(1, cost / rowEstCost),
                  )
                : resolveWeightedTokens(
                    { total_tokens: tok, cost_usd: cost, estimated_cost_usd: cost },
                    sliceCtx,
                  );
        return {
          ...tRow,
          total_tokens: tok,
          weighted_tokens: rowWeighted,
          cost_usd: cost,
          estimated_cost_usd: cost,
          requests: reqs,
          input_tokens: io ? Number(io.input_tokens) || 0 : 0,
          output_tokens: io ? Number(io.output_tokens) || 0 : 0,
          cache_read_tokens: io ? Number(io.cache_read_tokens) || 0 : 0,
          cache_write_tokens: io ? Number(io.cache_write_tokens) || 0 : 0,
          models: Array.isArray(io?.models) && io.models.length ? io.models : tRow.models,
          agents: [activeAgent],
          work_tokens: tok,
          review_tokens: 0,
          share: kpi.total_tokens > 0 ? tok / kpi.total_tokens : 0,
        };
      })
      .filter(
        (r): r is TokenTaskRow & { weighted_tokens: number; estimated_cost_usd: number } =>
          r !== null,
      )
      .sort(sortRows);
  }

  return {
    range: base.range || 'today',
    bucketMode: base.bucket_mode || 'hour',
    kpi,
    pm,
    buckets,
    maxBucket,
    peakBucket,
    rows,
    isWeightedEstimated,
  };
}
