import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, RefreshCw, X } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type {
  PmRecord,
  TokenRangeSlice as BridgeTokenRangeSlice,
} from '../../bridge/types';
import {
  filterTokenSlice as domainFilterTokenSlice,
  formatCompactInt,
  formatPct,
  formatTokens,
  formatUsd,
  type FilteredTokenBucket,
  type Lang,
  type NormalizedTokenKpiSummary,
  type NormalizedTokenPmSummary,
  projectDisplayName,
  RUNTIME_ORDER,
  selectBreakdownRows,
  selectTokenScope,
  type TokenSliceInput,
} from '../../domain';
import { attachMobileSheetDrag } from './mobileGestures';
import { resolveMobilePmSlug } from './mobileHostAdapter';

export {
  formatCompactInt,
  formatPct,
  formatTokens,
  formatUsd,
  selectBreakdownRows,
  selectTokenScope,
};
export type { FilteredTokenBucket };

export type TokenRangeKey = 'today' | '7d' | '30d' | 'all';
export type TokenMetricKey = 'tokens' | 'cost' | 'requests';
export type TokenDimKey = 'task' | 'model' | 'agent';
export type TokenAgentKey = 'all' | 'claude' | 'codex' | 'agy' | 'pi';

export const MOBILE_RUNTIME_ORDER: Array<'claude' | 'agy' | 'codex' | 'pi'> = [...RUNTIME_ORDER];

export interface TokenKpiSummary {
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  prompt_tokens: number;
  requests: number;
  errors: number;
  tasks: number;
  sessions: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  cache_hit_rate: number;
  pm_tokens: number;
  pm_weighted_tokens?: number;
  pm_cost_usd: number;
  pm_estimated_cost_usd?: number;
  pm_requests: number;
  pm_sessions: number;
  by_agent_hit_rate?: Record<string, number>;
  by_agent_requests?: Record<string, number>;
}

export interface TokenPmSummary {
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  prompt_tokens: number;
  requests: number;
  errors: number;
  sessions: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  cache_hit_rate: number;
  share: number;
  agents: string[];
  models: string[];
  by_agent?: Record<string, Partial<TokenPmSummary>>;
}

export interface TokenBucketRaw {
  key: string;
  label: string;
  start_epoch?: number;
  end_epoch?: number;
  total_tokens?: number;
  weighted_tokens?: number;
  cost_usd?: number;
  estimated_cost_usd?: number;
  requests?: number;
  advisor_tokens?: number;
  advisor_cost?: number;
  by_agent_tokens?: Record<string, number>;
  by_agent_cost?: Record<string, number>;
  by_agent_requests?: Record<string, number>;
}

export interface TokenModelRow {
  model: string;
  agent: string;
  is_advisor?: boolean;
  requests: number;
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_available?: boolean;
  cache_hit_rate: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  pm_tokens?: number;
  pm_weighted_tokens?: number;
  pm_cost_usd?: number;
  pm_estimated_cost_usd?: number;
}

export interface TokenTaskRow {
  id: string;
  title: string;
  pm?: string;
  role?: 'pm' | 'task' | string;
  number?: number;
  machine?: string;
  requests: number;
  total_tokens: number;
  weighted_tokens?: number;
  work_tokens?: number;
  review_tokens?: number;
  work_cost_usd?: number;
  review_cost_usd?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  share: number;
  models?: string[];
  agents?: string[];
  by_agent?: Record<string, number>;
  by_agent_cost?: Record<string, number>;
  by_agent_requests?: Record<string, number>;
  by_agent_io?: Record<
    string,
    {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_tokens?: number;
      cache_write_tokens?: number;
      models?: string[];
    }
  >;
}

export interface TokenAgentRow {
  agent: string;
  label: string;
  requests: number;
  errors?: number;
  sessions: number;
  tasks: number;
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_available: boolean;
  cache_hit_rate: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  pm_tokens?: number;
  pm_weighted_tokens?: number;
  pm_cost_usd?: number;
  pm_estimated_cost_usd?: number;
  pm_requests?: number;
  pm_sessions?: number;
}

export interface TokenRangeSlice {
  range?: string;
  bucket_mode?: 'hour' | 'day' | 'week' | string;
  kpi?: Partial<TokenKpiSummary>;
  pm?: Partial<TokenPmSummary>;
  buckets?: TokenBucketRaw[];
  by_model?: TokenModelRow[];
  by_task?: TokenTaskRow[];
  by_agent?: TokenAgentRow[];
}

export interface TokenProjectEntry {
  pm_name?: string;
  project?: string;
  machine?: string;
  ranges?: Partial<Record<TokenRangeKey, BridgeTokenRangeSlice | TokenRangeSlice>>;
}

export interface TokenAnalyticsPayload {
  scan_ms?: number;
  machine?: string;
  projects?: Record<string, TokenProjectEntry>;
}

interface BridgeWithTokens {
  pmTokens?: (
    scope?: string | null,
    force?: boolean,
    machine?: string | null,
  ) => Promise<TokenAnalyticsPayload>;
}

export function resolveMobileTokenTarget(
  rawScope: string | null | undefined,
  pms: PmRecord[] = [],
  activePm?: PmRecord | null,
): { scope: string | null; machine: string | null; displayScope: string } {
  const trimmed = String(rawScope ?? '').trim();
  if (!trimmed || trimmed === '__all__' || trimmed.toLowerCase() === 'all') {
    return { scope: null, machine: null, displayScope: '__all__' };
  }
  const slashIdx = trimmed.indexOf('/');
  const scopeMachine = slashIdx > 0 ? trimmed.slice(0, slashIdx).trim() : '';
  const stripped = slashIdx > 0 ? trimmed.slice(slashIdx + 1).trim() : trimmed;
  const bareClean = stripped.replace(/^pm-/, '').trim();

  const pool = activePm && !pms.some((p) => p.name === activePm.name) ? [activePm, ...pms] : pms;
  const pmObj =
    pool.find((p) => {
      if (p.name === trimmed) return true;
      const pmMachine = String(p.machine ?? '').trim();
      if (scopeMachine) {
        if (pmMachine !== scopeMachine) return false;
      } else if (pmMachine) {
        return false;
      }
      const pmSlug = resolveMobilePmSlug(p);
      return (
        p.sourceName === stripped ||
        p.sourceName === `pm-${bareClean}` ||
        p.slug === bareClean ||
        pmSlug === bareClean ||
        p.project === bareClean
      );
    }) ?? null;

  const machine = String(pmObj?.machine ?? scopeMachine ?? '').trim() || null;
  const bareSlug = (pmObj ? resolveMobilePmSlug(pmObj) : '') || bareClean || stripped;
  const displayScope = pmObj?.name || (machine ? `${machine}/${bareSlug}` : bareSlug);
  return {
    scope: bareSlug || null,
    machine,
    displayScope,
  };
}

export async function fetchMobileTokensPayload(
  scope?: string | null,
  force = false,
  machine?: string | null,
): Promise<TokenAnalyticsPayload | null> {
  const fn = (tauriBridge as unknown as BridgeWithTokens).pmTokens;
  if (typeof fn !== 'function') return null;
  try {
    const cleanMachine = machine?.trim() || null;
    const res = cleanMachine
      ? await fn(scope ?? null, force, cleanMachine)
      : await fn(scope ?? null, force);
    if (res && typeof res === 'object') {
      return res;
    }
  } catch {
    /* ignore unconfigured / offline token analytics */
  }
  return null;
}

export function filterTokenSlice(
  rawSlice: TokenRangeSlice | BridgeTokenRangeSlice | null | undefined,
  opts: {
    agent?: TokenAgentKey;
    metric?: TokenMetricKey;
    dim?: TokenDimKey;
    tokenMode?: 'raw' | 'weighted';
  } = {},
): {
  range: string;
  bucketMode: string;
  kpi: NormalizedTokenKpiSummary;
  pm: NormalizedTokenPmSummary;
  buckets: FilteredTokenBucket[];
  maxBucket: number;
  peakBucket: FilteredTokenBucket | null;
  rows: Array<
    (TokenTaskRow | TokenModelRow | TokenAgentRow) & {
      weighted_tokens: number;
      estimated_cost_usd: number;
    }
  >;
  isWeightedEstimated: boolean;
} {
  return domainFilterTokenSlice(rawSlice as TokenSliceInput | null | undefined, {
    agent: opts.agent ?? 'all',
    metric: opts.metric ?? 'tokens',
    dim: opts.dim ?? 'task',
    tokenMode: opts.tokenMode ?? 'weighted',
  }) as {
    range: string;
    bucketMode: string;
    kpi: NormalizedTokenKpiSummary;
    pm: NormalizedTokenPmSummary;
    buckets: FilteredTokenBucket[];
    maxBucket: number;
    peakBucket: FilteredTokenBucket | null;
    rows: Array<
      (TokenTaskRow | TokenModelRow | TokenAgentRow) & {
        weighted_tokens: number;
        estimated_cost_usd: number;
      }
    >;
    isWeightedEstimated: boolean;
  };
}

function formatMetricScalar(metric: TokenMetricKey, v: number): string {
  if (metric === 'cost') return formatUsd(v);
  if (metric === 'requests') return formatCompactInt(v);
  return formatTokens(v);
}

function segmentBarTone(segKey: string): string {
  if (segKey === 'claude') return 'var(--m-bar-1)';
  if (segKey === 'codex' || segKey === 'fable') return 'var(--m-bar-2)';
  return 'var(--m-bar-3)';
}

function agentShortName(agent: string): string {
  if (agent === 'claude') return 'Claude';
  if (agent === 'codex') return 'Codex';
  if (agent === 'agy') return 'Agy';
  if (agent === 'pi') return 'pi';
  return agent;
}

export interface MobileTokensSheetProps {
  open: boolean;
  initialScope: string;
  activePm?: PmRecord | null;
  pms?: PmRecord[];
  lang?: Lang;
  theme?: string;
  presentation?: 'sheet' | 'modal';
  tokenData?: TokenAnalyticsPayload | null;
  onRefreshTokens?: (
    scope?: string | null,
    force?: boolean,
    machine?: string | null,
  ) => Promise<TokenAnalyticsPayload | null> | void;
  onClose: () => void;
  onOpenThread?: (pmKey: string, taskId: string) => void;
}

export const MobileTokensSheet: React.FC<MobileTokensSheetProps> = ({
  open,
  initialScope,
  activePm = null,
  pms = [],
  lang = 'zh',
  theme,
  presentation = 'sheet',
  tokenData = null,
  onRefreshTokens,
  onClose,
  onOpenThread,
}) => {
  const zh = lang === 'zh';
  const isModal = presentation === 'modal';

  const [scope, setScope] = useState<string>(initialScope || '__all__');
  const [range, setRange] = useState<TokenRangeKey>('today');
  const [metric, setMetric] = useState<TokenMetricKey>('cost');
  const [dim, setDim] = useState<TokenDimKey>('task');
  const [agentFilter, setAgentFilter] = useState<TokenAgentKey>('all');
  const [selectedBucketKey, setSelectedBucketKey] = useState<string | null>(null);
  const [localData, setLocalData] = useState<TokenAnalyticsPayload | null>(tokenData);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || isModal) return;
    const surfaceEl = surfaceRef.current;
    if (!surfaceEl) return;
    return attachMobileSheetDrag({
      surfaceEl,
      backdropEl: backdropRef.current,
      multiDetent: false,
      onDismiss: () => onCloseRef.current(),
    });
  }, [open, isModal]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!tokenData) {
      setLocalData(null);
      return;
    }
    setLocalData((prev) => {
      if (!prev) return tokenData;
      return {
        ...prev,
        ...tokenData,
        projects: {
          ...(prev.projects || {}),
          ...(tokenData.projects || {}),
        },
      };
    });
  }, [tokenData]);

  useEffect(() => {
    if (!open) return;
    setScope(initialScope || '__all__');
    setSelectedBucketKey(null);
  }, [open, initialScope]);

  const runFetch = useCallback(
    async (targetScope: string, force: boolean) => {
      setRefreshing(true);
      try {
        const target = resolveMobileTokenTarget(targetScope, pms, activePm);
        if (onRefreshTokens) {
          const maybe = await onRefreshTokens(target.scope, force, target.machine);
          if (maybe && typeof maybe === 'object') {
            setLocalData((prev) => ({
              ...(prev || {}),
              ...maybe,
              projects: {
                ...(prev?.projects || {}),
                ...(maybe.projects || {}),
              },
            }));
            return;
          }
        }
        const fetched = await fetchMobileTokensPayload(target.scope, force, target.machine);
        if (fetched) {
          setLocalData((prev) => ({
            ...(prev || {}),
            ...fetched,
            projects: {
              ...(prev?.projects || {}),
              ...(fetched.projects || {}),
            },
          }));
        }
      } finally {
        setRefreshing(false);
      }
    },
    [onRefreshTokens, pms, activePm],
  );

  // Fetch when opened if current scope data isn't cached yet
  useEffect(() => {
    if (!open) return;
    const scoped = selectTokenScope(localData, scope, pms);
    if (!scoped?.ranges) {
      void runFetch(scope, false);
    }
  }, [open, scope]); // eslint-disable-line react-hooks/exhaustive-deps

  const activePmsCount = useMemo(
    () =>
      pms.filter((p) => !p.archived).length ||
      Object.keys(localData?.projects || {}).filter(
        (k) => k !== '__all__' && k !== '__no_workspace__',
      ).length,
    [pms, localData],
  );

  const activePmScope = useMemo(
    () => (activePm ? activePm.name || resolveMobilePmSlug(activePm) : ''),
    [activePm],
  );

  const activePmLabel = useMemo(
    () =>
      activePm
        ? projectDisplayName(activePm) || activePm.name
        : '',
    [activePm],
  );

  const scopedData = useMemo(
    () => selectTokenScope(localData, scope, pms),
    [localData, scope, pms],
  );

  const rawSlice = scopedData?.ranges?.[range] ?? null;

  const view = useMemo(
    () =>
      filterTokenSlice(rawSlice, {
        agent: agentFilter,
        metric,
        dim,
        tokenMode: 'weighted',
      }),
    [rawSlice, agentFilter, metric, dim],
  );

  const selectedBucket = useMemo(
    () =>
      selectedBucketKey
        ? view.buckets.find((b) => b.key === selectedBucketKey) ?? null
        : null,
    [selectedBucketKey, view.buckets],
  );

  const kpi = view.kpi;
  const pmSummary = view.pm;

  const activeCostUsd = selectedBucket ? selectedBucket.estimated_cost_usd : kpi.estimated_cost_usd;
  const activeWeightedTokens = selectedBucket ? selectedBucket.weighted_tokens : kpi.weighted_tokens;
  const activeRequests = selectedBucket ? selectedBucket.requests : kpi.requests;

  const heroValue = formatMetricScalar(
    metric,
    metric === 'cost'
      ? activeCostUsd
      : metric === 'requests'
        ? activeRequests
        : activeWeightedTokens,
  );

  const heroEyebrow =
    metric === 'cost'
      ? zh
        ? '估算费用 · API 折算'
        : 'Estimated Cost · API Est.'
      : metric === 'tokens'
        ? zh
          ? '加权有效 Token · 输入等价'
          : 'Weighted Tokens · Input Eq.'
        : zh
          ? 'API 请求次数'
          : 'API Requests';

  const heroSecondaryReadout =
    metric === 'cost'
      ? `${formatTokens(activeWeightedTokens)} ${zh ? '有效' : 'eff'}`
      : metric === 'tokens'
        ? formatUsd(activeCostUsd)
        : `${formatUsd(activeCostUsd)} · ${formatTokens(activeWeightedTokens)} ${zh ? '有效' : 'eff'}`;

  const cacheTotal = (kpi.cache_read_tokens || 0) + (kpi.cache_write_tokens || 0);
  const ioSum = Math.max(1, (kpi.input_tokens || 0) + (kpi.output_tokens || 0) + cacheTotal);
  const inFlex = kpi.total_tokens > 0 ? Math.max(2, ((kpi.input_tokens || 0) / ioSum) * 100) : 1;
  const outFlex = kpi.total_tokens > 0 ? Math.max(2, ((kpi.output_tokens || 0) / ioSum) * 100) : 0;
  const cacheFlex = kpi.total_tokens > 0 ? Math.max(2, (cacheTotal / ioSum) * 100) : 0;

  const isSelectedPeak = Boolean(
    selectedBucket && view.peakBucket && selectedBucket.key === view.peakBucket.key && selectedBucket.value > 0,
  );

  const heroCaption = selectedBucket
    ? `${selectedBucket.label}${isSelectedPeak ? (zh ? ' · 峰值' : ' · Peak') : ''} · ${zh ? '原始' : 'Raw'} ${formatTokens(selectedBucket.total_tokens)} · ${formatUsd(selectedBucket.estimated_cost_usd)} · ${formatTokens(selectedBucket.weighted_tokens)} ${zh ? '有效' : 'eff'} · ${formatCompactInt(selectedBucket.requests)} ${zh ? '请求' : 'reqs'}`
    : zh
      ? `原始 ${formatTokens(kpi.total_tokens)} · 未缓存 ${formatTokens(kpi.input_tokens)} · 读缓 ${formatTokens(kpi.cache_read_tokens)} · 输出 ${formatTokens(kpi.output_tokens)}${(kpi.cache_write_tokens || 0) > 0 ? ` · 写缓 ${formatTokens(kpi.cache_write_tokens)}` : ''}`
      : `Raw ${formatTokens(kpi.total_tokens)} · Uncached ${formatTokens(kpi.input_tokens)} · Cache Rd ${formatTokens(kpi.cache_read_tokens)} · Out ${formatTokens(kpi.output_tokens)}${(kpi.cache_write_tokens || 0) > 0 ? ` · CW ${formatTokens(kpi.cache_write_tokens)}` : ''}`;

  const xTicks = useMemo(() => {
    const bList = view.buckets;
    if (!bList.length) return [];
    if (bList.length <= 6) return bList.map((b) => b.label);
    if (view.bucketMode === 'hour' && bList.length >= 20) {
      const idxs = [0, Math.floor(bList.length * 0.25), Math.floor(bList.length * 0.5), Math.floor(bList.length * 0.75), bList.length - 1];
      return Array.from(new Set(idxs)).map((i) => bList[i]?.label || '');
    }
    const count = 4;
    const out: string[] = [];
    for (let k = 0; k < count; k++) {
      const idx = Math.round((k * (bList.length - 1)) / (count - 1));
      out.push(bList[idx]?.label || '');
    }
    return out;
  }, [view.buckets, view.bucketMode]);

  const hitSubline = useMemo(() => {
    const entries = Object.entries(kpi.by_agent_hit_rate || {}).filter(([, r]) => Number(r) > 0);
    if (!entries.length) {
      return zh ? 'Prompt 缓存复用' : 'Prompt cache reuse';
    }
    return entries
      .map(([a, r]) => `${agentShortName(a)} ${formatPct(r, 0)}`)
      .join(' · ');
  }, [kpi.by_agent_hit_rate, zh]);

  const pmShareRatio =
    kpi.estimated_cost_usd > 0
      ? Math.min(1, pmSummary.estimated_cost_usd / kpi.estimated_cost_usd)
      : pmSummary.share;

  const pmCostSubline =
    (pmSummary.total_tokens || 0) > 0
      ? `PM ${formatUsd(pmSummary.estimated_cost_usd)} · ${formatTokens(pmSummary.weighted_tokens)} ${zh ? '有效' : 'eff'}`
      : zh
        ? '其余为 Worker 编码与审查'
        : 'Rest is Worker code & review';

  const breakdownRows = useMemo(
    () => selectBreakdownRows(view.rows as Array<{ id?: string; role?: string; total_tokens?: number; requests?: number }>, dim, 8),
    [view.rows, dim],
  );

  const breakdownPeak = useMemo(() => {
    let peak = 1e-9;
    for (const r of breakdownRows) {
      const rowAny = r as Record<string, unknown>;
      const val =
        metric === 'cost'
          ? Number(rowAny.estimated_cost_usd ?? rowAny.cost_usd) || 0
          : metric === 'requests'
            ? Number(rowAny.requests) || 0
            : Number(rowAny.weighted_tokens ?? rowAny.total_tokens) || 0;
      if (val > peak) peak = val;
    }
    return peak;
  }, [breakdownRows, metric]);

  const handleToggleScope = useCallback(() => {
    setSelectedBucketKey(null);
    if (!activePmScope) {
      setScope('__all__');
      return;
    }
    setScope((prev) => (prev === '__all__' ? activePmScope : '__all__'));
  }, [activePmScope]);

  const handleRefreshButton = useCallback(() => {
    setSelectedBucketKey(null);
    void runFetch(scope, true);
  }, [runFetch, scope]);

  if (!open) return null;

  const rawScopeLabel = scopedData?.label || activePmLabel || scope;
  const displayScopeLabel =
    scope === '__no_workspace__' || rawScopeLabel === '__no_workspace__'
      ? zh
        ? '临时会话'
        : 'Temp Sessions'
      : rawScopeLabel;

  const scopePillText =
    scope === '__all__'
      ? zh
        ? `全部项目${activePmsCount > 0 ? ` (${activePmsCount})` : ''}`
        : `All Projects${activePmsCount > 0 ? ` (${activePmsCount})` : ''}`
      : zh
        ? `项目: ${displayScopeLabel}`
        : `Project: ${displayScopeLabel}`;

  const dimRightHint =
    dim === 'task'
      ? zh
        ? '含编码/审查拆分'
        : 'Work / review split'
      : dim === 'model'
        ? zh
          ? '含顾问与读写缓'
          : 'Advisor & cache R/W'
        : zh
          ? '本机四类适配器'
          : '4 local adapters';

  return (
    <div
      data-testid="mobile-tokens-sheet"
      data-presentation={presentation}
      data-theme={theme}
      role="dialog"
      aria-modal="true"
      aria-label={zh ? '费用与 Token 用量' : 'Cost & Token Usage'}
      style={
        isModal
          ? {
              position: 'fixed',
              inset: 0,
              zIndex: 210,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              paddingTop: 'max(20px, var(--mobile-safe-top, env(safe-area-inset-top, 0px)))',
              paddingBottom: 'max(20px, var(--mobile-safe-bottom, env(safe-area-inset-bottom, 0px)))',
              paddingLeft: 'max(24px, env(safe-area-inset-left, 0px))',
              paddingRight: 'max(24px, env(safe-area-inset-right, 0px))',
            }
          : {
              position: 'fixed',
              inset: 0,
              zIndex: 210,
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'flex-end',
            }
      }
    >
      {/* Calm Scrim Backdrop */}
      <div
        ref={backdropRef}
        data-testid="tokens-sheet-backdrop"
        className="m-scrim--entering"
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundColor: 'var(--m-scrim)',
        }}
      />

      {/* Sheet / Landscape Centered Modal Surface */}
      <div
        ref={surfaceRef}
        data-testid="tokens-sheet-surface"
        className={isModal ? 'm-modal-sheet--entering' : 'm-sheet--entering'}
        style={
          isModal
            ? {
                position: 'relative',
                zIndex: 1,
                width: '100%',
                maxWidth: 740,
                maxHeight:
                  'min(860px, calc(100dvh - max(40px, var(--mobile-safe-top, env(safe-area-inset-top, 0px)) + var(--mobile-safe-bottom, env(safe-area-inset-bottom, 0px)) + 24px)))',
                borderRadius: '22px',
                backgroundColor: 'var(--m-sheet)',
                border: '1px solid var(--m-line-strong)',
                boxShadow: 'var(--shadow-float)',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                color: 'var(--m-ink)',
              }
            : {
                position: 'relative',
                zIndex: 1,
                width: '100%',
                maxHeight: 'calc(100dvh - max(20px, var(--mobile-safe-top, env(safe-area-inset-top))) - 12px)',
                borderRadius: '30px 30px 0 0',
                backgroundColor: 'var(--m-sheet)',
                borderTop: '1px solid var(--m-line-strong)',
                boxShadow: 'var(--shadow-sheet)',
                paddingBottom: 'calc(18px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                color: 'var(--m-ink)',
              }
        }
      >
        {/* Top Bar (Bottom-sheet grabber on mobile; clean left-title + right-actions header on landscape modal) */}
        {isModal ? (
          <div
            style={{
              padding: '14px 22px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexShrink: 0,
              borderBottom: '1px solid var(--m-line)',
            }}
          >
            <span
              style={{
                fontSize: 16,
                fontWeight: 600,
                letterSpacing: '-0.015em',
                color: 'var(--m-ink)',
              }}
            >
              {zh ? '费用与 Token 用量' : 'Cost & Token Usage'}
            </span>

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <button
                type="button"
                data-testid="tokens-sheet-refresh"
                className="mobile-circle-btn"
                title={zh ? '刷新同步' : 'Refresh'}
                aria-label={zh ? '刷新同步' : 'Refresh'}
                onClick={handleRefreshButton}
                style={{ width: 32, height: 32 }}
              >
                <RefreshCw size={14.5} className={refreshing ? 'spinner' : ''} />
              </button>
              <button
                type="button"
                data-testid="tokens-sheet-close"
                className="mobile-circle-btn"
                title={zh ? '关闭 (Esc)' : 'Close (Esc)'}
                aria-label={zh ? '关闭' : 'Close'}
                onClick={onClose}
                style={{ width: 32, height: 32 }}
              >
                <X size={15.5} />
              </button>
            </div>
          </div>
        ) : (
          <div
            data-sheet-drag-zone="header"
            style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, touchAction: 'none' }}
          >
            <div
              style={{
                width: 36,
                height: 4,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-ink-3)',
                opacity: 0.4,
                margin: '9px auto 2px',
                flexShrink: 0,
              }}
            />

            <div
              style={{
                padding: '6px 18px 10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexShrink: 0,
              }}
            >
              <button
                type="button"
                data-testid="tokens-sheet-close"
                className="mobile-circle-btn"
                aria-label={zh ? '关闭' : 'Close'}
                onClick={onClose}
              >
                <X size={16} />
              </button>

              <span style={{ fontSize: 15.5, fontWeight: 600, color: 'var(--m-ink)' }}>
                {zh ? '费用与 Token 用量' : 'Cost & Token Usage'}
              </span>

              <button
                type="button"
                data-testid="tokens-sheet-refresh"
                className="mobile-circle-btn"
                aria-label={zh ? '刷新同步' : 'Refresh'}
                onClick={handleRefreshButton}
              >
                <RefreshCw size={15} className={refreshing ? 'spinner' : ''} />
              </button>
            </div>
          </div>
        )}

        {/* Scrollable Analytics Body */}
        <div
          className="scrollbar-hidden"
          style={{
            padding: isModal ? '14px 22px 20px' : '4px 18px 14px',
            overflowY: 'auto',
            overscrollBehaviorY: 'contain',
            WebkitOverflowScrolling: 'touch',
            display: 'flex',
            flexDirection: 'column',
            gap: isModal ? 16 : 14,
            flex: 1,
            minHeight: 0,
          }}
        >
          {/* Row 1: Scope Switcher Pill + Recessed Time Range Tabs */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              data-testid="tokens-scope-toggle"
              onClick={handleToggleScope}
              style={{
                height: 28,
                padding: '0 10px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                fontSize: 12,
                fontWeight: 600,
                color: 'var(--m-ink)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                maxWidth: isModal ? 260 : 180,
              }}
            >
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {scopePillText}
              </span>
              {activePmScope ? (
                <ChevronDown size={12} style={{ opacity: 0.65, flexShrink: 0 }} />
              ) : null}
            </button>

            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: 2,
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--m-surface-2)',
                gap: 1,
              }}
            >
              {(
                [
                  { id: 'today' as const, label: zh ? '今日' : 'Today' },
                  { id: '7d' as const, label: zh ? '7天' : '7d' },
                  { id: '30d' as const, label: zh ? '30天' : '30d' },
                  { id: 'all' as const, label: zh ? '全部' : 'All' },
                ] as const
              ).map((r) => {
                const active = range === r.id;
                return (
                  <button
                    key={r.id}
                    type="button"
                    data-testid={`tokens-range-${r.id}`}
                    onClick={() => {
                      setRange(r.id);
                      setSelectedBucketKey(null);
                    }}
                    style={{
                      height: 24,
                      padding: '0 9px',
                      borderRadius: 'var(--radius-md)',
                      fontSize: 11.5,
                      fontWeight: active ? 600 : 500,
                      color: active ? 'var(--m-ink)' : 'var(--m-ink-2)',
                      backgroundColor: active
                        ? 'var(--m-segment-thumb, var(--m-surface))'
                        : 'transparent',
                      boxShadow: active
                        ? 'var(--m-segment-thumb-shadow, var(--shadow-control))'
                        : 'none',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {r.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Row 2: Typographic Hero + Metric Switcher + 3.5px Tonal IO Bar */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 11,
                color: 'var(--m-ink-3)',
              }}
            >
              <span data-testid="tokens-hero-eyebrow">{heroEyebrow}</span>
              <span className="font-mono tabular-nums" style={{ flexShrink: 0 }}>
                {zh ? '去重后净值' : 'Net deduplicated'}
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'baseline',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 7, flexWrap: 'wrap', minWidth: 0 }}>
                <span
                  data-testid="tokens-hero-value"
                  className="font-mono tabular-nums"
                  style={{
                    fontSize: 29,
                    fontWeight: 700,
                    letterSpacing: '-0.03em',
                    lineHeight: 1.05,
                    color: 'var(--m-ink)',
                  }}
                >
                  {heroValue}
                </span>
                <span
                  data-testid="tokens-hero-secondary"
                  className="font-mono tabular-nums"
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: 'var(--m-ink-2)',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {heroSecondaryReadout}
                </span>
                {selectedBucket && (
                  <button
                    type="button"
                    data-testid="tokens-reset-bar-btn"
                    onClick={() => setSelectedBucketKey(null)}
                    style={{
                      fontSize: 11.5,
                      color: 'var(--m-ink-3)',
                      fontWeight: 500,
                    }}
                  >
                    {zh ? '重置' : 'Reset'}
                  </button>
                )}
              </div>

              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  padding: 2,
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--m-surface-2)',
                  gap: 1,
                  flexShrink: 0,
                }}
              >
                {(
                  [
                    { id: 'cost' as const, label: zh ? '费用' : 'Cost' },
                    { id: 'tokens' as const, label: zh ? '加权' : 'Weighted' },
                    { id: 'requests' as const, label: zh ? '请求' : 'Reqs' },
                  ] as const
                ).map((m) => {
                  const active = metric === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      data-testid={`tokens-metric-${m.id}`}
                      onClick={() => setMetric(m.id)}
                      style={{
                        height: 24,
                        padding: '0 9px',
                        borderRadius: 'var(--radius-md)',
                        fontSize: 11.5,
                        fontWeight: active ? 600 : 500,
                        color: active ? 'var(--m-ink)' : 'var(--m-ink-2)',
                        backgroundColor: active
                          ? 'var(--m-segment-thumb, var(--m-surface))'
                          : 'transparent',
                        boxShadow: active
                          ? 'var(--m-segment-thumb-shadow, var(--shadow-control))'
                          : 'none',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 3.5px 3-Segment Tonal Bar (Input / Output / Cache) */}
            <div
              style={{
                width: '100%',
                height: 3.5,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-bar-track)',
                display: 'flex',
                overflow: 'hidden',
                gap: 1.5,
              }}
            >
              {kpi.total_tokens > 0 && (
                <>
                  {inFlex > 0 && (
                    <span style={{ flex: inFlex, backgroundColor: 'var(--m-bar-1)' }} />
                  )}
                  {outFlex > 0 && (
                    <span style={{ flex: outFlex, backgroundColor: 'var(--m-bar-2)' }} />
                  )}
                  {cacheFlex > 0 && (
                    <span style={{ flex: cacheFlex, backgroundColor: 'var(--m-bar-3)' }} />
                  )}
                </>
              )}
            </div>

            <div
              className="font-mono tabular-nums"
              style={{
                fontSize: 11,
                lineHeight: 1.4,
                color: 'var(--m-ink-2)',
              }}
            >
              <span data-testid="tokens-hero-caption">{heroCaption}</span>
            </div>
          </div>

          {/* Row 3: Architectural Stacked Time-Series Chart */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div
              style={{
                position: 'relative',
                height: isModal ? 132 : 112,
                borderTop: '1px solid var(--m-line)',
                borderBottom: '1px solid var(--m-line)',
                display: 'flex',
                alignItems: 'flex-end',
                paddingLeft: 36,
              }}
            >
              {/* Dashed Midline */}
              <div
                style={{
                  position: 'absolute',
                  left: 36,
                  right: 0,
                  top: '50%',
                  borderTop: '1px dashed var(--m-line)',
                  pointerEvents: 'none',
                }}
              />

              {/* Y Axis */}
              <div
                className="font-mono tabular-nums"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 3,
                  bottom: 3,
                  width: 32,
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  fontSize: 10,
                  color: 'var(--m-ink-3)',
                  pointerEvents: 'none',
                }}
              >
                <span>{view.maxBucket > 0 ? formatMetricScalar(metric, view.maxBucket) : ''}</span>
                <span>
                  {view.maxBucket > 0 ? formatMetricScalar(metric, view.maxBucket / 2) : ''}
                </span>
                <span>0</span>
              </div>

              {/* Stacked Columns */}
              {view.buckets.length === 0 ? (
                <div
                  style={{
                    flex: 1,
                    height: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 12,
                    color: 'var(--m-ink-3)',
                  }}
                >
                  {refreshing
                    ? zh
                      ? '正在统计 Token 用量…'
                      : 'Loading token analytics…'
                    : zh
                      ? '当前时间段暂无记录'
                      : 'No usage in this window'}
                </div>
              ) : (
                <div
                  style={{
                    flex: 1,
                    height: '100%',
                    display: 'flex',
                    alignItems: 'flex-end',
                    gap: view.buckets.length > 18 ? 2.5 : 4,
                    paddingTop: 8,
                  }}
                >
                  {view.buckets.map((b) => {
                    const dimmed = Boolean(selectedBucket && selectedBucket.key !== b.key);
                    const maxVal = view.maxBucket > 0 ? view.maxBucket : 1;
                    const heightPct =
                      b.value > 0 ? Math.max(5, Math.round((b.value / maxVal) * 96)) : 2;
                    return (
                      <button
                        key={b.key}
                        type="button"
                        data-testid={`tokens-bar-${b.key}`}
                        title={`${b.label}: ${formatUsd(b.estimated_cost_usd)} · ${formatTokens(b.weighted_tokens)} ${zh ? '有效' : 'eff'} (${zh ? '原始' : 'raw'} ${formatTokens(b.total_tokens)})`}
                        onClick={() =>
                          setSelectedBucketKey((prev) => (prev === b.key ? null : b.key))
                        }
                        style={{
                          flex: 1,
                          minWidth: 0,
                          height: '100%',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'flex-end',
                          alignItems: 'center',
                          padding: '0 1px',
                        }}
                      >
                        <div
                          style={{
                            width: '100%',
                            maxWidth: 16,
                            height: `${heightPct}%`,
                            borderRadius: '3px 3px 0 0',
                            overflow: 'hidden',
                            display: 'flex',
                            flexDirection: 'column',
                            justifyContent: 'flex-end',
                            opacity: dimmed ? 0.25 : 1,
                            transition: 'opacity 150ms ease',
                            backgroundColor:
                              b.value <= 0 || b.segments.length === 0
                                ? 'var(--m-bar-inactive)'
                                : 'transparent',
                          }}
                        >
                          {b.value > 0 &&
                            [...b.segments].reverse().map((seg, idx) => (
                              <div
                                key={`${seg.key}-${idx}`}
                                style={{
                                  width: '100%',
                                  flex: Math.max(1e-6, seg.value),
                                  backgroundColor: segmentBarTone(seg.key),
                                }}
                              />
                            ))}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {xTicks.length > 0 && (
              <div
                className="font-mono tabular-nums"
                style={{
                  paddingLeft: 36,
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 10.5,
                  color: 'var(--m-ink-3)',
                }}
              >
                {xTicks.map((lbl, idx) => (
                  <span key={`${lbl}-${idx}`}>{lbl}</span>
                ))}
              </div>
            )}
          </div>

          {/* Row 4: 2x2 Architectural Hairline KPI Ledger */}
          <div
            data-testid="tokens-kpi-ledger"
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              borderTop: '1px solid var(--m-line)',
              borderBottom: '1px solid var(--m-line)',
            }}
          >
            {/* Cell 1: Weighted Effective Tokens */}
            <div
              data-testid="tokens-kpi-weighted"
              style={{
                padding: '10px 12px 10px 0',
                borderRight: '1px solid var(--m-line)',
                borderBottom: '1px solid var(--m-line)',
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                minWidth: 0,
              }}
            >
              <div
                style={{
                  fontSize: 11.5,
                  color: 'var(--m-ink-3)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 4,
                }}
              >
                <span>{zh ? '加权有效 Token' : 'Weighted Tokens'}</span>
                <span className="font-mono" style={{ color: 'var(--m-ink-3)', fontSize: 10.5 }}>
                  {zh ? '输入等价' : 'Input Eq.'}
                </span>
              </div>
              <div
                className="font-mono tabular-nums"
                style={{
                  fontSize: 16,
                  fontWeight: 600,
                  color: 'var(--m-ink)',
                  letterSpacing: '-0.015em',
                }}
              >
                {formatTokens(kpi.weighted_tokens)}
              </div>
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--m-ink-2)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {zh
                  ? `原始总量 ${formatTokens(kpi.total_tokens)} · API 折算`
                  : `Raw ${formatTokens(kpi.total_tokens)} · API Est.`}
              </div>
            </div>

            {/* Cell 2: Cache Hit Rate */}
            <div
              style={{
                padding: '10px 0 10px 12px',
                borderBottom: '1px solid var(--m-line)',
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                minWidth: 0,
              }}
            >
              <div style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                <span>{zh ? '缓存命中率' : 'Cache Hit'}</span>
              </div>
              <div
                className="font-mono tabular-nums"
                style={{
                  fontSize: 16,
                  fontWeight: 600,
                  color: 'var(--m-ink)',
                  letterSpacing: '-0.015em',
                }}
              >
                {formatPct(kpi.cache_hit_rate, 1)}
              </div>
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--m-ink-2)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {hitSubline}
              </div>
            </div>

            {/* Cell 3: API Requests */}
            <div
              style={{
                padding: '10px 12px 10px 0',
                borderRight: '1px solid var(--m-line)',
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                minWidth: 0,
              }}
            >
              <div style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                <span>{zh ? 'API 请求' : 'API Requests'}</span>
              </div>
              <div
                className="font-mono tabular-nums"
                style={{
                  fontSize: 16,
                  fontWeight: 600,
                  color: 'var(--m-ink)',
                  letterSpacing: '-0.015em',
                }}
              >
                {formatCompactInt(kpi.requests)}
              </div>
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--m-ink-2)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {zh
                  ? `${kpi.tasks || 0} 任务 · ${kpi.sessions || 0} 会话`
                  : `${kpi.tasks || 0} tasks · ${kpi.sessions || 0} sessions`}
              </div>
            </div>

            {/* Cell 4: Coordinator Share */}
            <div
              style={{
                padding: '10px 0 10px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                minWidth: 0,
              }}
            >
              <div style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
                <span>{zh ? '协调者占比' : 'Coordinator Share'}</span>
              </div>
              <div
                className="font-mono tabular-nums"
                style={{
                  fontSize: 16,
                  fontWeight: 600,
                  color: 'var(--m-ink)',
                  letterSpacing: '-0.015em',
                }}
              >
                {formatPct(pmShareRatio, 1)}
              </div>
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--m-ink-2)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {pmCostSubline}
              </div>
            </div>
          </div>

          {/* Row 5: Breakdown Dimension Switcher + Runtime Chips + Hairline Breakdown List */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  padding: 2,
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--m-surface-2)',
                  gap: 1,
                }}
              >
                {(
                  [
                    { id: 'task' as const, label: zh ? '按任务' : 'Tasks' },
                    { id: 'model' as const, label: zh ? '按模型' : 'Models' },
                    { id: 'agent' as const, label: zh ? '按运行时' : 'Runtimes' },
                  ] as const
                ).map((d) => {
                  const active = dim === d.id;
                  return (
                    <button
                      key={d.id}
                      type="button"
                      data-testid={`tokens-dim-${d.id}`}
                      onClick={() => setDim(d.id)}
                      style={{
                        height: 24,
                        padding: '0 9px',
                        borderRadius: 'var(--radius-md)',
                        fontSize: 11.5,
                        fontWeight: active ? 600 : 500,
                        color: active ? 'var(--m-ink)' : 'var(--m-ink-2)',
                        backgroundColor: active
                          ? 'var(--m-segment-thumb, var(--m-surface))'
                          : 'transparent',
                        boxShadow: active
                          ? 'var(--m-segment-thumb-shadow, var(--shadow-control))'
                          : 'none',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {d.label}
                    </button>
                  );
                })}
              </div>

              <span style={{ fontSize: 11, color: 'var(--m-ink-3)' }}>{dimRightHint}</span>
            </div>

            {/* Runtime Filter Chips */}
            <div
              className="scrollbar-hidden"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                overflowX: 'auto',
                flexShrink: 0,
              }}
            >
              {(
                [
                  { id: 'all' as const, label: zh ? '全部' : 'All' },
                  { id: 'claude' as const, label: 'Claude' },
                  { id: 'codex' as const, label: 'Codex' },
                  { id: 'agy' as const, label: 'Antigravity' },
                  { id: 'pi' as const, label: 'pi' },
                ] as const
              ).map((ag) => {
                const active = agentFilter === ag.id;
                return (
                  <button
                    key={ag.id}
                    type="button"
                    data-testid={`tokens-agent-${ag.id}`}
                    onClick={() => setAgentFilter(ag.id)}
                    style={{
                      height: 25,
                      padding: '0 9px',
                      borderRadius: 'var(--radius-pill)',
                      fontSize: 11.5,
                      fontWeight: active ? 600 : 500,
                      color: active ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                      backgroundColor: active ? 'var(--m-cta-bg)' : 'transparent',
                      border: active ? '1px solid transparent' : '1px solid var(--m-line)',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                  >
                    {ag.label}
                  </button>
                );
              })}
            </div>

            {/* Clean Hairline Breakdown List */}
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {breakdownRows.length === 0 ? (
                <div
                  style={{
                    padding: '18px 0',
                    textAlign: 'center',
                    fontSize: 12.5,
                    color: 'var(--m-ink-3)',
                  }}
                >
                  {zh ? '暂无明细数据' : 'No breakdown rows'}
                </div>
              ) : dim === 'model' ? (
                (
                  breakdownRows as Array<
                    TokenModelRow & { weighted_tokens: number; estimated_cost_usd: number }
                  >
                ).map((m, idx) => {
                  const val =
                    metric === 'cost'
                      ? m.estimated_cost_usd
                      : metric === 'requests'
                        ? m.requests
                        : m.weighted_tokens;
                  const pct =
                    val > 0 ? Math.max(2, Math.min(100, Math.round((val / breakdownPeak) * 100))) : 0;
                  const badge = m.is_advisor
                    ? `Claude · ${zh ? '顾问' : 'Advisor'}`
                    : agentShortName(m.agent);
                  const cwText = m.cache_write_available
                    ? `${zh ? '写缓' : 'CW'} ${formatTokens(m.cache_write_tokens)}`
                    : zh
                      ? '写缓不适用'
                      : 'CW N/A';
                  const subParts = [
                    `${zh ? '原始' : 'Raw'} ${formatTokens(m.total_tokens)}`,
                    `${formatCompactInt(m.requests)} ${zh ? '请求' : 'reqs'}`,
                    `${zh ? '未缓存' : 'In'} ${formatTokens(m.input_tokens)} · ${zh ? '读缓' : 'CR'} ${formatTokens(m.cache_read_tokens)} · ${zh ? '输出' : 'Out'} ${formatTokens(m.output_tokens)}`,
                    cwText,
                    ...(m.pm_tokens && m.pm_tokens > 0
                      ? [`PM ${formatTokens(m.pm_weighted_tokens ?? m.pm_tokens)}`]
                      : []),
                    `${formatPct(m.cache_hit_rate, 0)} ${zh ? '命中' : 'hit'}`,
                  ];

                  return (
                    <div
                      key={`${m.agent}-${m.model}-${m.is_advisor ? 'adv' : 'main'}-${idx}`}
                      style={{
                        padding: '10px 0',
                        borderBottom:
                          idx < breakdownRows.length - 1 ? '1px solid var(--m-line)' : 'none',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            minWidth: 0,
                            flex: 1,
                          }}
                        >
                          <span
                            style={{
                              fontSize: 13.5,
                              fontWeight: 500,
                              color: 'var(--m-ink)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {m.model}
                          </span>
                          <span
                            style={{
                              fontSize: 10.5,
                              padding: '1px 5px',
                              borderRadius: 'var(--radius-xs)',
                              backgroundColor: 'var(--m-surface-2)',
                              color: 'var(--m-ink-2)',
                              flexShrink: 0,
                            }}
                          >
                            {badge}
                          </span>
                        </div>
                        <span
                          className="font-mono tabular-nums"
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            color: 'var(--m-ink)',
                            flexShrink: 0,
                          }}
                        >
                          {formatUsd(m.estimated_cost_usd)} · {formatTokens(m.weighted_tokens)}{' '}
                          {zh ? '有效' : 'eff'}
                        </span>
                      </div>

                      <div
                        style={{
                          width: '100%',
                          height: 2.5,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--m-bar-track)',
                          display: 'flex',
                          overflow: 'hidden',
                        }}
                      >
                        <span
                          style={{
                            width: `${pct}%`,
                            backgroundColor: m.is_advisor ? 'var(--m-bar-2)' : 'var(--m-bar-1)',
                          }}
                        />
                      </div>

                      <div
                        className="font-mono tabular-nums"
                        style={{
                          fontSize: 11,
                          color: 'var(--m-ink-3)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {subParts.join(' · ')}
                      </div>
                    </div>
                  );
                })
              ) : dim === 'agent' ? (
                (
                  breakdownRows as Array<
                    TokenAgentRow & { weighted_tokens: number; estimated_cost_usd: number }
                  >
                ).map((a, idx) => {
                  const isActive = (a.total_tokens || 0) > 0 || (a.requests || 0) > 0;
                  const val =
                    metric === 'cost'
                      ? a.estimated_cost_usd
                      : metric === 'requests'
                        ? a.requests
                        : a.weighted_tokens;
                  const pct =
                    isActive && val > 0
                      ? Math.max(2, Math.min(100, Math.round((val / breakdownPeak) * 100)))
                      : 0;
                  const cwText = a.cache_write_available
                    ? `${zh ? '写缓' : 'CW'} ${formatTokens(a.cache_write_tokens)}`
                    : zh
                      ? '写缓不适用'
                      : 'CW N/A';
                  const subText = isActive
                    ? [
                        `${zh ? '原始' : 'Raw'} ${formatTokens(a.total_tokens)}`,
                        `${formatCompactInt(a.requests)} ${zh ? '请求' : 'reqs'}`,
                        zh
                          ? `${a.tasks || 0} 任务 · ${a.sessions || 0} 会话`
                          : `${a.tasks || 0} tasks · ${a.sessions || 0} sessions`,
                        ...((a.pm_tokens ?? 0) > 0
                          ? [
                              `PM ${formatUsd(a.pm_estimated_cost_usd ?? a.pm_cost_usd)} / ${formatTokens(a.pm_weighted_tokens ?? a.pm_tokens)}`,
                            ]
                          : []),
                        cwText,
                        `${formatPct(a.cache_hit_rate, 1)} ${zh ? '命中' : 'hit'}`,
                      ].join(' · ')
                    : zh
                      ? '0 请求 · 适配器就绪'
                      : '0 reqs · Adapter ready';

                  return (
                    <div
                      key={a.agent}
                      style={{
                        padding: '10px 0',
                        borderBottom:
                          idx < breakdownRows.length - 1 ? '1px solid var(--m-line)' : 'none',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        opacity: isActive ? 1 : 0.5,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <span
                          style={{
                            fontSize: 13.5,
                            fontWeight: 500,
                            color: 'var(--m-ink)',
                          }}
                        >
                          {a.label}
                        </span>
                        <span
                          className="font-mono tabular-nums"
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            color: 'var(--m-ink)',
                            flexShrink: 0,
                          }}
                        >
                          {formatUsd(a.estimated_cost_usd)} · {formatTokens(a.weighted_tokens)}{' '}
                          {zh ? '有效' : 'eff'}
                        </span>
                      </div>

                      <div
                        style={{
                          width: '100%',
                          height: 2.5,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--m-bar-track)',
                          display: 'flex',
                          overflow: 'hidden',
                        }}
                      >
                        {pct > 0 && (
                          <span
                            style={{ width: `${pct}%`, backgroundColor: 'var(--m-bar-1)' }}
                          />
                        )}
                      </div>

                      <div
                        className="font-mono tabular-nums"
                        style={{
                          fontSize: 11,
                          color: 'var(--m-ink-3)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {subText}
                      </div>
                    </div>
                  );
                })
              ) : (
                (
                  breakdownRows as Array<
                    TokenTaskRow & { weighted_tokens: number; estimated_cost_usd: number }
                  >
                ).map((tRow, idx) => {
                  const isPm = tRow.role === 'pm';
                  const tag =
                    tRow.number && tRow.number > 0
                      ? `#${tRow.number}`
                      : isPm
                        ? 'PM'
                        : tRow.machine || tRow.id?.includes('/')
                          ? 'SSH'
                          : '';
                  const workTok = Number(tRow.work_tokens ?? tRow.total_tokens) || 0;
                  const revTok = Number(tRow.review_tokens) || 0;
                  const workCost = Number(tRow.work_cost_usd) || 0;
                  const revCost = Number(tRow.review_cost_usd) || 0;
                  const val =
                    metric === 'cost'
                      ? tRow.estimated_cost_usd
                      : metric === 'requests'
                        ? tRow.requests
                        : tRow.weighted_tokens;
                  const totalPct =
                    val > 0
                      ? Math.max(2, Math.min(100, Math.round((val / breakdownPeak) * 100)))
                      : 0;
                  const hasCostSplit = !isPm && revCost > 0 && workCost > 0 && metric === 'cost';
                  const hasTokSplit = !isPm && revTok > 0 && workTok > 0 && metric === 'tokens';
                  const workPct = hasCostSplit
                    ? Math.max(2, Math.round((workCost / breakdownPeak) * 100))
                    : hasTokSplit && tRow.total_tokens > 0
                      ? Math.max(2, Math.round((totalPct * workTok) / tRow.total_tokens))
                      : totalPct;
                  const revPct = hasCostSplit
                    ? Math.max(2, Math.round((revCost / breakdownPeak) * 100))
                    : hasTokSplit && tRow.total_tokens > 0
                      ? Math.max(2, Math.round((totalPct * revTok) / tRow.total_tokens))
                      : 0;

                  const subParts: string[] = [
                    `${zh ? '原始' : 'Raw'} ${formatTokens(tRow.total_tokens)}`,
                    `${formatCompactInt(tRow.requests)} ${zh ? '请求' : 'reqs'}`,
                  ];
                  const hasIo =
                    (tRow.input_tokens || 0) +
                      (tRow.output_tokens || 0) +
                      (tRow.cache_read_tokens || 0) +
                      (tRow.cache_write_tokens || 0) >
                    0;
                  if (isPm && hasIo) {
                    subParts.push(
                      `${zh ? '未缓存' : 'In'} ${formatTokens(tRow.input_tokens)} · ${zh ? '读缓' : 'CR'} ${formatTokens(tRow.cache_read_tokens)} · ${zh ? '输出' : 'Out'} ${formatTokens(tRow.output_tokens)}`,
                    );
                  } else if (revCost > 0 && workCost > 0) {
                    subParts.push(
                      `${zh ? '编码' : 'Work'} ${formatUsd(workCost)} + ${zh ? '审查' : 'Review'} ${formatUsd(revCost)}`,
                    );
                  } else if (revTok > 0) {
                    subParts.push(
                      `${zh ? '编码' : 'Work'} ${formatTokens(workTok)} + ${zh ? '审查' : 'Review'} ${formatTokens(revTok)}`,
                    );
                  }
                  if (tRow.models?.length) {
                    subParts.push(tRow.models.slice(0, 2).join(' + '));
                  }
                  const rowShare =
                    kpi.estimated_cost_usd > 0
                      ? Math.min(1, tRow.estimated_cost_usd / kpi.estimated_cost_usd)
                      : tRow.share;
                  subParts.push(formatPct(rowShare, 0));

                  const canDrillThread = Boolean(
                    onOpenThread &&
                      tRow.id &&
                      !isPm &&
                      !tRow.id.startsWith('pm:') &&
                      !tRow.id.startsWith('other:'),
                  );
                  const targetPmKey =
                    tRow.pm ||
                    activePm?.name ||
                    (scope !== '__all__' ? scope : pms[0]?.name || '');

                  return (
                    <button
                      key={`${tRow.id}-${idx}`}
                      type="button"
                      data-testid={`tokens-bd-task-${tRow.id}`}
                      disabled={!canDrillThread}
                      onClick={() => {
                        if (canDrillThread && targetPmKey) {
                          onOpenThread?.(targetPmKey, tRow.id);
                        }
                      }}
                      style={{
                        padding: '10px 0',
                        borderBottom:
                          idx < breakdownRows.length - 1 ? '1px solid var(--m-line)' : 'none',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                        textAlign: 'left',
                        width: '100%',
                        cursor: canDrillThread ? 'pointer' : 'default',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                            minWidth: 0,
                            flex: 1,
                          }}
                        >
                          {tag && (
                            <span
                              className="font-mono"
                              style={{
                                fontSize: 10.5,
                                padding: '1px 5px',
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--m-surface-2)',
                                color: 'var(--m-ink-2)',
                                flexShrink: 0,
                              }}
                            >
                              {tag}
                            </span>
                          )}
                          <span
                            style={{
                              fontSize: 13.5,
                              fontWeight: 500,
                              color: 'var(--m-ink)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {tRow.title}
                          </span>
                        </div>
                        <span
                          className="font-mono tabular-nums"
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            color: 'var(--m-ink)',
                            flexShrink: 0,
                          }}
                        >
                          {formatUsd(tRow.estimated_cost_usd)} · {formatTokens(tRow.weighted_tokens)}{' '}
                          {zh ? '有效' : 'eff'}
                        </span>
                      </div>

                      <div
                        style={{
                          width: '100%',
                          height: 2.5,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--m-bar-track)',
                          display: 'flex',
                          overflow: 'hidden',
                          gap: 1,
                        }}
                      >
                        {workPct > 0 && (
                          <span
                            style={{ width: `${workPct}%`, backgroundColor: 'var(--m-bar-1)' }}
                          />
                        )}
                        {revPct > 0 && (
                          <span
                            style={{ width: `${revPct}%`, backgroundColor: 'var(--m-bar-2)' }}
                          />
                        )}
                      </div>

                      <div
                        className="font-mono tabular-nums"
                        style={{
                          fontSize: 11,
                          color: 'var(--m-ink-3)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {subParts.join(' · ')}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default MobileTokensSheet;
