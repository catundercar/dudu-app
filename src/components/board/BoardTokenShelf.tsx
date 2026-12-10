import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type {
  PmRecord,
  TokenAgentFilter,
  TokenAgentRow,
  TokenAnalyticsPayload,
  TokenDimKey,
  TokenMetricKey,
  TokenModelRow,
  TokenRangeKey,
  TokenTaskRow,
} from '../../bridge/types';
import {
  filterTokenSlice,
  formatCompactInt,
  formatPct,
  formatTokens,
  formatUsd,
  selectTokenScope,
  sparklineBars,
  TOKEN_AGENTS,
  TOKEN_DIMS,
  TOKEN_RANGES,
} from '../../domain/tokens';
import type { Lang } from '../../domain';
import styles from './BoardTokenShelf.module.css';

const DESKTOP_METRIC_ORDER: TokenMetricKey[] = ['cost', 'tokens', 'requests'];

function segmentClassName(key: string): string {
  switch (key) {
    case 'fable':
      return styles.segFable;
    case 'agy':
      return styles.segAgy;
    case 'codex':
      return styles.segCodex;
    case 'pi':
      return styles.segPi;
    case 'claude':
    default:
      return styles.segClaude;
  }
}

function rangeLabel(range: TokenRangeKey, zh: boolean): string {
  switch (range) {
    case 'today':
      return zh ? '今天' : 'Today';
    case '7d':
      return zh ? '7 天' : '7D';
    case '30d':
      return zh ? '30 天' : '30D';
    case 'all':
      return zh ? '全部' : 'ALL';
  }
}

function metricLabel(metric: TokenMetricKey, zh: boolean): string {
  switch (metric) {
    case 'cost':
      return zh ? '估算费用' : 'Est. Cost';
    case 'tokens':
      return zh ? '加权 Token' : 'Weighted';
    case 'requests':
      return zh ? '请求' : 'Requests';
  }
}

function agentLabel(agent: TokenAgentFilter, zh: boolean): string {
  switch (agent) {
    case 'all':
      return zh ? '全部' : 'All';
    case 'claude':
      return 'Claude';
    case 'agy':
      return 'agy';
    case 'codex':
      return 'Codex';
    case 'pi':
      return 'pi';
  }
}

function dimLabel(dim: TokenDimKey, zh: boolean): string {
  switch (dim) {
    case 'task':
      return zh ? '按线程' : 'By Thread';
    case 'model':
      return zh ? '按模型' : 'By Model';
    case 'agent':
      return zh ? '按 Agent' : 'By Agent';
  }
}

export interface BoardTokenPulsePillProps {
  lang: Lang;
  tokenData: TokenAnalyticsPayload | null;
  scope: string;
  pms: PmRecord[];
  expanded: boolean;
  onToggle: () => void;
}

export function BoardTokenPulsePill({
  lang,
  tokenData,
  scope,
  pms,
  expanded,
  onToggle,
}: BoardTokenPulsePillProps) {
  const zh = lang === 'zh';
  const summary = useMemo(() => {
    const scoped = selectTokenScope(tokenData, scope, pms);
    const todayRaw = scoped?.ranges?.today ?? null;
    const filtered = filterTokenSlice(todayRaw, {
      agent: 'all',
      metric: 'cost',
      dim: 'task',
      tokenMode: 'weighted',
    });
    const bars = sparklineBars(filtered.buckets, 12);
    return {
      estimatedCostUsd: filtered.kpi.estimated_cost_usd,
      weightedTokens: filtered.kpi.weighted_tokens,
      totalTokens: filtered.kpi.total_tokens,
      cacheHit: filtered.kpi.cache_hit_rate,
      bars,
    };
  }, [tokenData, scope, pms]);

  return (
    <button
      type="button"
      data-testid="board-token-pulse-btn"
      aria-expanded={expanded}
      onClick={onToggle}
      className={`${styles.pulsePill} ${expanded ? styles.pulsePillOpen : ''} tabular-nums`}
      title={
        zh
          ? `展开/收起费用与 Token 用量分析（估算 ${formatUsd(summary.estimatedCostUsd)} · 加权有效 ${formatTokens(summary.weightedTokens)} · 原始总量 ${formatTokens(summary.totalTokens)}）`
          : `Toggle Cost & Token Analytics (Est. ${formatUsd(summary.estimatedCostUsd)} · Weighted ${formatTokens(summary.weightedTokens)} · Raw ${formatTokens(summary.totalTokens)})`
      }
    >
      <span className={styles.sparkBars} aria-hidden="true">
        {summary.bars.map((ratio, idx) => (
          <span
            key={idx}
            className={styles.sparkBar}
            style={{ height: `${Math.max(2, Math.round(ratio * 12))}px` }}
          />
        ))}
      </span>
      <span style={{ fontWeight: 600 }}>{formatUsd(summary.estimatedCostUsd)}</span>
      <span style={{ color: 'var(--dim)' }}>·</span>
      <span style={{ color: 'var(--muted)' }}>
        {formatTokens(summary.weightedTokens)} {zh ? '有效' : 'eff'}
      </span>
      <span style={{ color: 'var(--dim)' }}>·</span>
      <span style={{ color: 'var(--working)', fontWeight: 500 }}>
        {formatPct(summary.cacheHit, 0)} {zh ? '缓存' : 'cache'}
      </span>
      {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
    </button>
  );
}

export interface BoardTokenShelfProps {
  lang: Lang;
  tokenData: TokenAnalyticsPayload | null;
  degradedMachines?: string[];
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  scope: string;
  pms: PmRecord[];
  expanded: boolean;
  onToggleExpanded: () => void;
  onSelectThread?: (pmKey: string, threadId: string) => void;
}

export function BoardTokenShelf({
  lang,
  tokenData,
  degradedMachines = [],
  loading = false,
  error = null,
  onRetry,
  scope,
  pms,
  expanded,
  onToggleExpanded,
  onSelectThread,
}: BoardTokenShelfProps) {
  const zh = lang === 'zh';
  const [range, setRange] = useState<TokenRangeKey>('today');
  const [metric, setMetric] = useState<TokenMetricKey>('cost');
  const [agent, setAgent] = useState<TokenAgentFilter>('all');
  const [dim, setDim] = useState<TokenDimKey>('task');
  const [hoveredBucketKey, setHoveredBucketKey] = useState<string | null>(null);

  const scoped = useMemo(() => selectTokenScope(tokenData, scope, pms), [tokenData, scope, pms]);
  const rawSlice = scoped?.ranges?.[range] ?? null;

  const slice = useMemo(
    () => filterTokenSlice(rawSlice, { agent, metric, dim, tokenMode: 'weighted' }),
    [rawSlice, agent, metric, dim],
  );

  const hoveredBucket = useMemo(
    () => (hoveredBucketKey ? slice.buckets.find((b) => b.key === hoveredBucketKey) ?? null : null),
    [slice.buckets, hoveredBucketKey],
  );

  const topRowValue = useMemo(() => {
    if (!slice.rows.length) return 1;
    return Math.max(
      1e-9,
      ...slice.rows.map((r) =>
        metric === 'cost'
          ? r.estimated_cost_usd
          : metric === 'requests'
            ? r.requests
            : r.weighted_tokens,
      ),
    );
  }, [slice.rows, metric]);

  const bucketStep = Math.max(1, Math.ceil(slice.buckets.length / 6));

  return (
    <section data-testid="board-token-shelf" className={styles.shelfCard}>
      {/* Summary Header Bar (always accessible) */}
      <div
        role="button"
        tabIndex={0}
        onClick={onToggleExpanded}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleExpanded();
          }
        }}
        className={styles.shelfHeader}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>
            {zh ? '费用与 Token 用量' : 'Cost & Token Analytics'}
          </span>
          {scoped?.label && scoped.key !== '__all__' ? (
            <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>· {scoped.label}</span>
          ) : null}
          {error && !loading ? (
            <span
              data-testid="token-header-error"
              style={{ fontSize: 11.5, color: 'var(--blocked)', fontWeight: 500 }}
            >
              {zh ? '加载失败' : 'Load failed'}
            </span>
          ) : (
            <span className="tabular-nums" style={{ fontSize: 12, color: 'var(--muted)' }}>
              <strong style={{ color: 'var(--foreground)', fontWeight: 600 }}>
                {formatUsd(slice.kpi.estimated_cost_usd)}
              </strong>{' '}
              · {formatTokens(slice.kpi.weighted_tokens)} {zh ? '有效' : 'eff'}{' '}
              <span style={{ color: 'var(--dim)' }}>
                ({zh ? '原始' : 'raw'} {formatTokens(slice.kpi.total_tokens)})
              </span>{' '}
              ·{' '}
              <span style={{ color: 'var(--working)' }}>
                {formatPct(slice.kpi.cache_hit_rate, 1)} {zh ? '缓存命中' : 'cache hit'}
              </span>
            </span>
          )}
          {degradedMachines.length > 0 && !loading ? (
            <span
              data-testid="token-degraded-notice"
              title={
                zh
                  ? `以下机器超时或不可达，未计入全局统计：${degradedMachines.join(', ')}`
                  : `Excluded from global totals (timed out / unreachable): ${degradedMachines.join(', ')}`
              }
              style={{
                fontSize: 11,
                color: 'var(--blocked)',
                backgroundColor: 'color-mix(in srgb, var(--blocked) 12%, transparent)',
                padding: '1px 7px',
                borderRadius: 'var(--radius-pill)',
              }}
            >
              {zh
                ? `部分远端超时未计入: ${degradedMachines.join(', ')}`
                : `Partial timeout: ${degradedMachines.join(', ')}`}
            </span>
          ) : null}
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {(error || degradedMachines.length > 0) && onRetry && !loading ? (
            <button
              type="button"
              data-testid="token-retry-btn"
              onClick={(e) => {
                e.stopPropagation();
                onRetry();
              }}
              style={{
                height: 22,
                padding: '0 8px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border)',
                color: 'var(--foreground)',
                fontSize: 11,
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              {zh ? '重试' : 'Retry'}
            </button>
          ) : null}
          <span style={{ fontSize: 11.5, color: 'var(--dim)', flexShrink: 0 }}>
            {loading
              ? zh
                ? '加载中…'
                : 'Loading…'
              : expanded
                ? zh
                  ? '收起'
                  : 'Collapse'
                : zh
                  ? '展开分析'
                  : 'Expand'}
          </span>
        </div>
      </div>

      {expanded && (
        <div className={styles.shelfBody} data-testid="board-token-shelf-body">
          {error && !loading ? (
            <div
              role="alert"
              data-testid="token-error-banner"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '8px 12px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'color-mix(in srgb, var(--blocked) 10%, transparent)',
                border: '1px solid color-mix(in srgb, var(--blocked) 30%, transparent)',
                color: 'var(--blocked)',
                fontSize: 12,
              }}
            >
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {zh ? `Token 统计加载失败：${error}` : `Token analytics failed: ${error}`}
              </span>
              {onRetry ? (
                <button
                  type="button"
                  onClick={onRetry}
                  style={{
                    height: 24,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border)',
                    color: 'var(--foreground)',
                    fontSize: 11.5,
                    fontWeight: 500,
                    flexShrink: 0,
                    cursor: 'pointer',
                  }}
                >
                  {zh ? '重试' : 'Retry'}
                </button>
              ) : null}
            </div>
          ) : null}
          {/* Controls Row: Range · Metric · Agent · Dimension */}
          <div className={styles.controlsRow}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <div className={styles.segGroup} role="group" aria-label="Time range">
                {TOKEN_RANGES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    data-testid={`token-range-${r}`}
                    onClick={() => setRange(r)}
                    className={`${styles.segBtn} ${range === r ? styles.segBtnActive : ''}`}
                  >
                    {rangeLabel(r, zh)}
                  </button>
                ))}
              </div>

              <div className={styles.segGroup} role="group" aria-label="Metric">
                {DESKTOP_METRIC_ORDER.map((m) => (
                  <button
                    key={m}
                    type="button"
                    data-testid={`token-metric-${m}`}
                    onClick={() => setMetric(m)}
                    className={`${styles.segBtn} ${metric === m ? styles.segBtnActive : ''}`}
                  >
                    {metricLabel(m, zh)}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <div className={styles.segGroup} role="group" aria-label="Agent filter">
                {TOKEN_AGENTS.map((a) => (
                  <button
                    key={a}
                    type="button"
                    data-testid={`token-agent-${a}`}
                    onClick={() => setAgent(a)}
                    className={`${styles.segBtn} ${agent === a ? styles.segBtnActive : ''}`}
                  >
                    {agentLabel(a, zh)}
                  </button>
                ))}
              </div>

              <div className={styles.segGroup} role="group" aria-label="Breakdown dimension">
                {TOKEN_DIMS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    data-testid={`token-dim-${d}`}
                    onClick={() => setDim(d)}
                    className={`${styles.segBtn} ${dim === d ? styles.segBtnActive : ''}`}
                  >
                    {dimLabel(d, zh)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 4 KPI Cards: Primary (Estimated Cost & Weighted Effective Tokens) -> Secondary (Cache Hit & Requests) */}
          <div className={`${styles.kpiGrid} tabular-nums`}>
            <div
              className={`${styles.kpiCard} ${styles.kpiCardPrimary}`}
              data-testid="token-kpi-cost"
            >
              <div className={styles.kpiLabelRow}>
                <span className={styles.kpiLabel}>
                  {zh ? '估算 API 费用' : 'Est. API Cost'}
                </span>
                <span className={styles.kpiTag}>{zh ? '主指标' : 'Primary'}</span>
              </div>
              <div className={styles.kpiValue}>{formatUsd(slice.kpi.estimated_cost_usd)}</div>
              <div className={styles.kpiSub} style={{ color: 'var(--working)' }}>
                {zh
                  ? `缓存节省 ${formatUsd(slice.kpi.cache_savings_usd)}`
                  : `Saved ${formatUsd(slice.kpi.cache_savings_usd)} via cache`}
              </div>
            </div>

            <div
              className={`${styles.kpiCard} ${styles.kpiCardPrimary}`}
              data-testid="token-kpi-total"
            >
              <div className={styles.kpiLabelRow}>
                <span className={styles.kpiLabel}>
                  {zh ? '加权有效 Token' : 'Weighted Tokens'}
                </span>
                <span className={styles.kpiTag}>
                  {zh ? '输入等价' : 'Input eq.'}
                </span>
              </div>
              <div className={styles.kpiValue} data-testid="token-kpi-weighted-value">
                {formatTokens(slice.kpi.weighted_tokens)}
              </div>
              <div className={styles.kpiSub} data-testid="token-kpi-raw-breakdown">
                {zh ? '原始' : 'Raw'} {formatTokens(slice.kpi.total_tokens)} ·{' '}
                {zh ? '未缓存' : 'Uncached'} {formatTokens(slice.kpi.input_tokens)} ·{' '}
                {zh ? '读缓' : 'Cache Rd'} {formatTokens(slice.kpi.cache_read_tokens)} ·{' '}
                {zh ? '输出' : 'Out'} {formatTokens(slice.kpi.output_tokens)}
              </div>
            </div>

            <div className={styles.kpiCard} data-testid="token-kpi-cache">
              <div className={styles.kpiLabel}>{zh ? '缓存命中率' : 'Cache Hit Rate'}</div>
              <div className={styles.kpiValue}>{formatPct(slice.kpi.cache_hit_rate, 1)}</div>
              <div className={styles.kpiSub}>
                {zh ? '读缓' : 'Read'} {formatTokens(slice.kpi.cache_read_tokens)} /{' '}
                {formatTokens(slice.kpi.prompt_tokens)}
              </div>
            </div>

            <div className={styles.kpiCard} data-testid="token-kpi-requests">
              <div className={styles.kpiLabel}>
                {zh ? '请求数与线程' : 'Requests & Threads'}
              </div>
              <div className={styles.kpiValue}>{formatCompactInt(slice.kpi.requests)}</div>
              <div className={styles.kpiSub}>
                {slice.kpi.tasks} {zh ? '个线程' : 'threads'} · {slice.kpi.errors}{' '}
                {zh ? '错误' : 'errors'}
              </div>
            </div>
          </div>

          {/* Chart + Breakdown Split Panels */}
          <div className={styles.splitPanels}>
            {/* Left: Interactive Stacked Bar Chart */}
            <div className={styles.panelCard}>
              <div className={styles.panelHead}>
                <span>
                  {slice.bucketMode === 'hour'
                    ? zh
                      ? '按小时用量分布'
                      : 'Hourly Usage'
                    : slice.bucketMode === 'week'
                      ? zh
                        ? '按周用量分布'
                        : 'Weekly Usage'
                      : zh
                        ? '按天用量分布'
                        : 'Daily Usage'}
                </span>
                <span style={{ fontSize: 11, color: 'var(--dim)', fontWeight: 400 }}>
                  {metricLabel(metric, zh)}
                </span>
              </div>

              {hoveredBucket && (
                <div className={`${styles.tooltip} tabular-nums`} data-testid="token-bar-tooltip">
                  <div style={{ fontWeight: 600 }}>{hoveredBucket.label}</div>
                  <div>
                    {formatUsd(hoveredBucket.estimated_cost_usd)} ·{' '}
                    {formatTokens(hoveredBucket.weighted_tokens)} {zh ? '有效' : 'eff'} ·{' '}
                    {formatCompactInt(hoveredBucket.requests)} {zh ? '次' : 'req'}
                  </div>
                  <div style={{ color: 'var(--dim)', fontSize: 10.5 }}>
                    {zh ? '原始总量' : 'Raw total'} {formatTokens(hoveredBucket.total_tokens)}
                  </div>
                </div>
              )}

              {slice.buckets.length === 0 ? (
                <div
                  style={{
                    height: 118,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 12,
                    color: 'var(--dim)',
                  }}
                >
                  {zh ? '当前时间范围暂无用量数据' : 'No usage recorded in this range'}
                </div>
              ) : (
                <div className={styles.chartArea} data-testid="token-bar-chart">
                  {slice.buckets.map((bucket, idx) => {
                    const totalRatio =
                      slice.maxBucket > 0 ? Math.max(0, bucket.value / slice.maxBucket) : 0;
                    const barPx =
                      bucket.value > 0 ? Math.max(4, Math.round(totalRatio * 88)) : 0;
                    const showTick =
                      idx === 0 || idx === slice.buckets.length - 1 || idx % bucketStep === 0;

                    return (
                      <div
                        key={bucket.key}
                        data-testid={`token-bar-${bucket.key}`}
                        className={styles.barCol}
                        onMouseEnter={() => setHoveredBucketKey(bucket.key)}
                        onMouseLeave={() =>
                          setHoveredBucketKey((cur) => (cur === bucket.key ? null : cur))
                        }
                      >
                        <div className={styles.barTrack} data-testid={`token-bar-track-${bucket.key}`}>
                          {barPx === 0 ? (
                            <div className={styles.barEmpty} />
                          ) : bucket.segments.length > 0 ? (
                            bucket.segments.map((seg) => {
                              const segPx = Math.max(
                                2,
                                Math.round((seg.value / Math.max(1e-9, bucket.value)) * barPx),
                              );
                              return (
                                <div
                                  key={seg.key}
                                  className={`${styles.barSeg} ${segmentClassName(seg.key)}`}
                                  style={{ height: `${segPx}px` }}
                                />
                              );
                            })
                          ) : (
                            <div
                              className={`${styles.barSeg} ${styles.segClaude}`}
                              style={{ height: `${barPx}px` }}
                            />
                          )}
                        </div>
                        <span
                          className={`${styles.barTick} tabular-nums`}
                          data-testid={`token-bar-tick-${bucket.key}`}
                          aria-hidden={!showTick || undefined}
                        >
                          {showTick ? bucket.label : ''}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right: Breakdown List (Thread / Model / Agent) */}
            <div className={styles.panelCard}>
              <div className={styles.panelHead}>
                <span>{dimLabel(dim, zh)}</span>
                <span className="tabular-nums" style={{ fontSize: 11, color: 'var(--dim)', fontWeight: 400 }}>
                  {slice.rows.length} {zh ? '项' : 'items'}
                </span>
              </div>

              {slice.rows.length === 0 ? (
                <div
                  style={{
                    flex: 1,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 12,
                    color: 'var(--dim)',
                  }}
                >
                  {zh ? '暂无明细数据' : 'No breakdown rows'}
                </div>
              ) : (
                <div className={styles.rowsList} data-testid="token-breakdown-list">
                  {slice.rows.slice(0, 10).map((row, idx) => {
                    const rowVal =
                      metric === 'cost'
                        ? row.estimated_cost_usd
                        : metric === 'requests'
                          ? row.requests
                          : row.weighted_tokens;
                    const fillPct =
                      rowVal > 0 ? Math.max(2, Math.min(100, Math.round((rowVal / topRowValue) * 100))) : 0;
                    const primaryMeta =
                      metric === 'requests'
                        ? `${formatCompactInt(row.requests)} ${zh ? '次' : 'req'} · ${formatUsd(row.estimated_cost_usd)}`
                        : metric === 'tokens'
                          ? `${formatTokens(row.weighted_tokens)} ${zh ? '有效' : 'eff'} · ${formatUsd(row.estimated_cost_usd)}`
                          : `${formatUsd(row.estimated_cost_usd)} · ${formatTokens(row.weighted_tokens)} ${zh ? '有效' : 'eff'}`;

                    if (dim === 'task') {
                      const tRow = row as TokenTaskRow & {
                        weighted_tokens: number;
                        estimated_cost_usd: number;
                      };
                      const pmKey = tRow.pm || (scope && scope !== '__all__' ? scope : '');
                      const clickable = Boolean(
                        onSelectThread && pmKey && tRow.id && tRow.role !== 'pm',
                      );
                      const hasIo =
                        (tRow.input_tokens || 0) +
                          (tRow.output_tokens || 0) +
                          (tRow.cache_read_tokens || 0) >
                        0;
                      const taskSub = [
                        `${zh ? '原始' : 'Raw'} ${formatTokens(tRow.total_tokens)}`,
                        ...(hasIo
                          ? [
                              `${zh ? '未缓存' : 'In'} ${formatTokens(tRow.input_tokens)} · ${zh ? '读缓' : 'CR'} ${formatTokens(tRow.cache_read_tokens)} · ${zh ? '输出' : 'Out'} ${formatTokens(tRow.output_tokens)}`,
                            ]
                          : []),
                        `${formatCompactInt(tRow.requests)} ${zh ? '次' : 'req'}`,
                      ].join(' · ');
                      return (
                        <button
                          key={tRow.id || idx}
                          type="button"
                          disabled={!clickable}
                          onClick={() => {
                            if (clickable && onSelectThread) {
                              onSelectThread(pmKey, tRow.id);
                            }
                          }}
                          className={`${styles.breakdownRow} ${clickable ? styles.breakdownRowClickable : ''}`}
                        >
                          <div className={styles.rowTop}>
                            <span className={styles.rowTitle}>
                              {tRow.number ? `#${tRow.number} ` : ''}
                              {tRow.title || tRow.id}
                            </span>
                            <span className={`${styles.rowMeta} tabular-nums`}>{primaryMeta}</span>
                          </div>
                          <div className={styles.fillTrack}>
                            <div className={styles.fillBar} style={{ width: `${fillPct}%` }} />
                          </div>
                          <div className={`${styles.rowSub} tabular-nums`}>{taskSub}</div>
                        </button>
                      );
                    }

                    if (dim === 'model') {
                      const mRow = row as TokenModelRow & {
                        weighted_tokens: number;
                        estimated_cost_usd: number;
                      };
                      const modelSub = [
                        `${zh ? '原始' : 'Raw'} ${formatTokens(mRow.total_tokens)}`,
                        `${zh ? '未缓存' : 'In'} ${formatTokens(mRow.input_tokens)} · ${zh ? '读缓' : 'CR'} ${formatTokens(mRow.cache_read_tokens)} · ${zh ? '输出' : 'Out'} ${formatTokens(mRow.output_tokens)}`,
                        `${formatPct(mRow.cache_hit_rate, 0)} ${zh ? '命中' : 'hit'}`,
                      ].join(' · ');
                      return (
                        <div key={`${mRow.agent}-${mRow.model}-${idx}`} className={styles.breakdownRow}>
                          <div className={styles.rowTop}>
                            <span className={styles.rowTitle}>
                              {mRow.model}
                              <span style={{ color: 'var(--dim)' }}> · {mRow.agent}</span>
                            </span>
                            <span className={`${styles.rowMeta} tabular-nums`}>{primaryMeta}</span>
                          </div>
                          <div className={styles.fillTrack}>
                            <div className={styles.fillBar} style={{ width: `${fillPct}%` }} />
                          </div>
                          <div className={`${styles.rowSub} tabular-nums`}>{modelSub}</div>
                        </div>
                      );
                    }

                    const aRow = row as TokenAgentRow & {
                      weighted_tokens: number;
                      estimated_cost_usd: number;
                    };
                    const agentSub = [
                      `${zh ? '原始' : 'Raw'} ${formatTokens(aRow.total_tokens)}`,
                      `${zh ? '未缓存' : 'In'} ${formatTokens(aRow.input_tokens)} · ${zh ? '读缓' : 'CR'} ${formatTokens(aRow.cache_read_tokens)} · ${zh ? '输出' : 'Out'} ${formatTokens(aRow.output_tokens)}`,
                      `${formatPct(aRow.cache_hit_rate, 0)} ${zh ? '命中' : 'hit'}`,
                    ].join(' · ');
                    return (
                      <div key={aRow.agent || idx} className={styles.breakdownRow}>
                        <div className={styles.rowTop}>
                          <span className={styles.rowTitle}>{aRow.label || aRow.agent}</span>
                          <span className={`${styles.rowMeta} tabular-nums`}>{primaryMeta}</span>
                        </div>
                        <div className={styles.fillTrack}>
                          <div className={styles.fillBar} style={{ width: `${fillPct}%` }} />
                        </div>
                        <div className={`${styles.rowSub} tabular-nums`}>{agentSub}</div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
