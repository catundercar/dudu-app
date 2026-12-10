import { describe, expect, it } from 'vitest';
import type { PmRecord, TokenAnalyticsPayload, TokenRangeSlice } from '../../bridge/types';
import {
  estimateWeightedTokensFromIo,
  FALLBACK_TOKEN_WEIGHTS,
  filterTokenSlice,
  formatCompactInt,
  formatPct,
  formatTokens,
  formatUsd,
  parseTokenAnalytics,
  resolveEstimatedCostUsd,
  resolveWeightedTokens,
  RUNTIME_ORDER,
  selectBreakdownRows,
  selectTokenScope,
  sparklineBars,
  TOKEN_AGENTS,
  TOKEN_DIMS,
  TOKEN_METRICS,
  TOKEN_RANGES,
} from '../index';

function makeSampleSlice(): TokenRangeSlice {
  return {
    range: 'today',
    bucket_mode: 'hour',
    kpi: {
      total_tokens: 1_500_000,
      input_tokens: 400_000,
      output_tokens: 100_000,
      cache_read_tokens: 800_000,
      cache_write_tokens: 200_000,
      prompt_tokens: 1_400_000,
      requests: 120,
      errors: 1,
      tasks: 3,
      sessions: 5,
      cost_usd: 4.5,
      cache_savings_usd: 1.8,
      cache_hit_rate: 0.65,
      pm_tokens: 300_000,
      pm_cost_usd: 0.9,
      pm_requests: 20,
      pm_sessions: 2,
      by_agent_hit_rate: { claude: 0.72, codex: 0.45 },
      by_agent_requests: { claude: 80, codex: 40 },
    },
    pm: {
      total_tokens: 300_000,
      input_tokens: 80_000,
      output_tokens: 20_000,
      cache_read_tokens: 150_000,
      cache_write_tokens: 50_000,
      prompt_tokens: 280_000,
      requests: 20,
      errors: 0,
      sessions: 2,
      cost_usd: 0.9,
      cache_savings_usd: 0.4,
      cache_hit_rate: 0.68,
      share: 0.2,
      agents: ['claude', 'codex'],
      models: ['claude-opus-4-6'],
      by_agent: {
        claude: {
          total_tokens: 220_000,
          cost_usd: 0.7,
          requests: 15,
          sessions: 1,
          models: ['claude-opus-4-6'],
        },
        codex: {
          total_tokens: 80_000,
          cost_usd: 0.2,
          requests: 5,
          sessions: 1,
          models: ['gpt-5'],
        },
      },
    },
    buckets: [
      {
        key: '09',
        label: '09:00',
        total_tokens: 1_000_000,
        cost_usd: 3.0,
        requests: 70,
        advisor_tokens: 200_000,
        advisor_cost: 0.8,
        by_agent_tokens: { claude: 700_000, codex: 300_000 },
        by_agent_cost: { claude: 2.2, codex: 0.8 },
        by_agent_requests: { claude: 50, codex: 20 },
      },
      {
        key: '10',
        label: '10:00',
        total_tokens: 500_000,
        cost_usd: 1.5,
        requests: 50,
        by_agent_tokens: { claude: 300_000, codex: 200_000 },
        by_agent_cost: { claude: 1.0, codex: 0.5 },
        by_agent_requests: { claude: 30, codex: 20 },
      },
    ],
    by_model: [
      {
        model: 'claude-opus-4-6',
        agent: 'claude',
        requests: 80,
        total_tokens: 1_000_000,
        input_tokens: 250_000,
        output_tokens: 60_000,
        cache_read_tokens: 550_000,
        cache_write_tokens: 140_000,
        cache_write_available: true,
        cache_hit_rate: 0.72,
        cost_usd: 3.2,
      },
      {
        model: 'gpt-5',
        agent: 'codex',
        requests: 40,
        total_tokens: 500_000,
        input_tokens: 150_000,
        output_tokens: 40_000,
        cache_read_tokens: 250_000,
        cache_write_tokens: 60_000,
        cache_write_available: true,
        cache_hit_rate: 0.45,
        cost_usd: 1.3,
      },
    ],
    by_task: [
      {
        id: 't-1',
        number: 1,
        title: 'Build iOS tokens sheet',
        pm: 'pm-dudu',
        role: 'worker',
        agents: ['claude', 'codex'],
        models: ['claude-opus-4-6', 'gpt-5'],
        requests: 90,
        total_tokens: 900_000,
        work_tokens: 750_000,
        review_tokens: 150_000,
        cost_usd: 1.4,
        share: 0.6,
        by_agent: { claude: 500_000, codex: 400_000 },
        by_agent_cost: { claude: 0.9, codex: 0.5 },
        by_agent_requests: { claude: 55, codex: 35 },
        by_agent_io: {
          codex: {
            input_tokens: 120_000,
            output_tokens: 30_000,
            cache_read_tokens: 200_000,
            cache_write_tokens: 50_000,
            models: ['gpt-5'],
          },
        },
      },
      {
        id: 't-2',
        number: 2,
        title: 'Gateway route tests',
        pm: 'pm-dudu',
        role: 'worker',
        agents: ['claude'],
        models: ['claude-opus-4-6'],
        requests: 10,
        total_tokens: 300_000,
        cost_usd: 2.2,
        share: 0.2,
        by_agent: { claude: 300_000 },
        by_agent_cost: { claude: 2.2 },
        by_agent_requests: { claude: 10 },
      },
      {
        id: 'pm:dudu',
        number: 0,
        title: 'PM · dudu',
        pm: 'pm-dudu',
        role: 'pm',
        agents: ['claude', 'codex'],
        requests: 20,
        total_tokens: 300_000,
        cost_usd: 0.9,
        share: 0.2,
        by_agent: { claude: 220_000, codex: 80_000 },
        by_agent_cost: { claude: 0.7, codex: 0.2 },
        by_agent_requests: { claude: 15, codex: 5 },
      },
    ],
    by_agent: [
      {
        agent: 'claude',
        label: 'Claude Code',
        requests: 80,
        sessions: 3,
        tasks: 2,
        total_tokens: 1_000_000,
        input_tokens: 250_000,
        output_tokens: 60_000,
        cache_read_tokens: 550_000,
        cache_write_tokens: 140_000,
        cache_write_available: true,
        cache_hit_rate: 0.72,
        cost_usd: 3.2,
        cache_savings_usd: 1.4,
        pm_tokens: 220_000,
        pm_cost_usd: 0.7,
        pm_requests: 15,
        pm_sessions: 1,
      },
      {
        agent: 'codex',
        label: 'Codex CLI',
        requests: 40,
        sessions: 2,
        tasks: 1,
        total_tokens: 500_000,
        input_tokens: 150_000,
        output_tokens: 40_000,
        cache_read_tokens: 250_000,
        cache_write_tokens: 60_000,
        cache_write_available: true,
        cache_hit_rate: 0.45,
        cost_usd: 1.3,
        cache_savings_usd: 0.4,
        pm_tokens: 80_000,
        pm_cost_usd: 0.2,
        pm_requests: 5,
        pm_sessions: 1,
      },
    ],
  };
}

describe('Token Analytics Domain Selectors & Formatters', () => {
  it('exports exact constants and formats tokens, USD, percentages, and compact integers 1:1', () => {
    expect(TOKEN_RANGES).toEqual(['today', '7d', '30d', 'all']);
    expect(TOKEN_METRICS).toEqual(['tokens', 'cost', 'requests']);
    expect(TOKEN_DIMS).toEqual(['model', 'task', 'agent']);
    expect(TOKEN_AGENTS).toEqual(['all', 'claude', 'agy', 'codex', 'pi']);
    expect(RUNTIME_ORDER).toEqual(['claude', 'agy', 'codex', 'pi']);

    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(-15)).toBe('0');
    expect(formatTokens(842)).toBe('842');
    expect(formatTokens(1_450)).toBe('1.4K');
    expect(formatTokens(12_800)).toBe('12.8K');
    expect(formatTokens(2_340_000)).toBe('2.3M');
    expect(formatTokens(1_250_000_000)).toBe('1.25B');

    expect(formatCompactInt(0)).toBe('0');
    expect(formatCompactInt(1234567)).toBe('1,234,567');

    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.004)).toBe('<$0.01');
    expect(formatUsd(1234.5)).toBe('$1,234.50');

    expect(formatPct(0.654)).toBe('65.4%');
    expect(formatPct(0.654, 0)).toBe('65%');
    expect(formatPct(1.4)).toBe('100.0%');
    expect(formatPct(-0.2)).toBe('0.0%');

    expect(parseTokenAnalytics('{"version":1,"projects":{}}')).toEqual({
      version: 1,
      projects: {},
    });
    expect(parseTokenAnalytics('{"version":2,"projects":{}}')).toBeNull();
  });

  it('selects __all__, matched project scopes, and empty scope fallback without leaking __all__', () => {
    const today = makeSampleSlice();
    const payload: TokenAnalyticsPayload = {
      version: 1,
      ok: true,
      scan_ms: 17,
      projects: {
        __all__: { ranges: { today } },
        'dudu-app': {
          slug: 'dudu-app',
          pm_name: 'pm-dudu-app',
          project: 'dudu Local',
          ranges: { today },
        },
        'studio/dudu-app': {
          slug: 'dudu-app',
          pm_name: 'studio/pm-dudu-app',
          project: 'dudu Mobile',
          ranges: { today },
        },
      },
    };
    const pms: PmRecord[] = [
      {
        name: 'studio/pm-dudu-app',
        sourceName: 'pm-dudu-app',
        machine: 'studio',
        display_name: 'dudu Studio',
        repo: '/Users/user/repos/dudu-app',
      },
      {
        name: 'dev/pm-dudu-app',
        sourceName: 'pm-dudu-app',
        machine: 'dev',
        display_name: 'dudu Dev',
        repo: '/home/user/repos/dudu-app',
      },
      {
        name: 'pm-empty',
        project: 'Empty Project',
        repo: '/Users/user/repos/empty',
      },
    ];

    expect(selectTokenScope(null)).toBeNull();

    const allDefault = selectTokenScope(payload, '', pms);
    expect(allDefault?.key).toBe('__all__');
    expect(allDefault?.ranges?.today).toBe(today);
    expect(allDefault?.scanMs).toBe(17);

    const allExplicit = selectTokenScope(payload, '__all__', pms);
    expect(allExplicit?.key).toBe('__all__');
    expect(allExplicit?.ranges?.today).toBe(today);

    const matchedRemote = selectTokenScope(payload, 'studio/pm-dudu-app', pms);
    expect(matchedRemote?.key).toBe('studio/dudu-app');
    expect(matchedRemote?.label).toBe('dudu Studio');
    expect(matchedRemote?.ranges?.today).toBe(today);

    // P1-5: remote project with same slug must NEVER match local un-namespaced entry
    const isolatedRemote = selectTokenScope(payload, 'dev/pm-dudu-app', pms);
    expect(isolatedRemote?.ranges).toBeNull();

    const unmatched = selectTokenScope(payload, 'pm-empty', pms);
    expect(unmatched).toEqual({
      key: 'pm-empty',
      label: 'Empty Project',
      ranges: null,
      scanMs: 17,
    });
  });

  it('filters slices by runtime agent, metric, and dimension including advisor split and empty fallback', () => {
    const slice = makeSampleSlice();

    // 1) All agents, cost metric, task dim -> sorted by cost_usd desc, advisor split into claude + fable
    const allCost = filterTokenSlice(slice, { agent: 'all', metric: 'cost', dim: 'task' });
    expect(allCost.kpi.total_tokens).toBe(1_500_000);
    expect(allCost.pm.total_tokens).toBe(300_000);
    expect(allCost.maxBucket).toBeCloseTo(3.0);
    expect(allCost.peakBucket?.key).toBe('09');
    expect(allCost.buckets[0].segments).toEqual([
      { key: 'claude', value: 2.2 - 0.8 },
      { key: 'fable', value: 0.8 },
      { key: 'codex', value: 0.8 },
    ]);
    expect(allCost.rows.map((r) => (r as { id: string }).id)).toEqual(['t-2', 't-1', 'pm:dudu']);

    // 2) Single agent filter ('codex') recomputes KPI, PM share, per-agent task IO, and model filter
    const codexView = filterTokenSlice(slice, { agent: 'codex', metric: 'tokens', dim: 'task' });
    expect(codexView.kpi.total_tokens).toBe(500_000);
    expect(codexView.kpi.prompt_tokens).toBe(150_000 + 250_000 + 60_000);
    expect(codexView.pm.total_tokens).toBe(80_000);
    expect(codexView.pm.share).toBeCloseTo(80_000 / 500_000);
    // t-2 had no codex tokens, so only t-1 and pm:dudu remain
    expect(codexView.rows).toHaveLength(2);
    const codexTask = codexView.rows[0] as { id: string; total_tokens: number; input_tokens?: number; models?: string[] };
    expect(codexTask.id).toBe('t-1');
    expect(codexTask.total_tokens).toBe(400_000);
    expect(codexTask.input_tokens).toBe(120_000);
    expect(codexTask.models).toEqual(['gpt-5']);

    const codexModels = filterTokenSlice(slice, { agent: 'codex', metric: 'requests', dim: 'model' });
    expect(codexModels.rows).toHaveLength(1);
    expect((codexModels.rows[0] as { model: string }).model).toBe('gpt-5');

    // 3) Null slice returns safe zeroed defaults with 4 runtime agents
    const empty = filterTokenSlice(null);
    expect(empty.kpi.total_tokens).toBe(0);
    expect(empty.pm.total_tokens).toBe(0);
    expect(empty.buckets).toEqual([]);
    expect(filterTokenSlice(null, { dim: 'agent' }).rows).toHaveLength(4);
  });

  it('selects breakdown rows keeping active PM rows visible and computes normalized sparkline bars', () => {
    const tasks = [
      { id: 't1', role: 'worker', total_tokens: 900, requests: 9 },
      { id: 't2', role: 'worker', total_tokens: 800, requests: 8 },
      { id: 't3', role: 'worker', total_tokens: 700, requests: 7 },
      { id: 'pm:main', role: 'pm', total_tokens: 100, requests: 2 },
    ];
    const picked = selectBreakdownRows(tasks, 'task', 3);
    expect(picked.map((r) => r.id)).toEqual(['t1', 't2', 'pm:main']);

    expect(selectBreakdownRows([1, 2, 3, 4, 5], 'agent', 6)).toEqual([1, 2, 3, 4]);

    expect(sparklineBars([], 6)).toEqual([0, 0, 0, 0, 0, 0]);
    const bars = sparklineBars(
      [{ total_tokens: 0 }, { total_tokens: 50 }, { total_tokens: 1000 }],
      5,
    );
    expect(bars).toHaveLength(5);
    expect(bars[0]).toBe(0);
    expect(bars[1]).toBe(0);
    expect(bars[2]).toBe(0);
    expect(bars[3]).toBe(0.14); // minimum visible ratio floor for non-zero bucket
    expect(bars[4]).toBe(1);
  });

  it('uses explicit backend weighted_tokens & estimated_cost_usd and supports weighted tokenMode sorting and buckets', () => {
    // 97% cache_read scenario: raw 20M tokens, but price-weighted effective tokens are only 2.6M
    const slice: TokenRangeSlice = {
      range: 'today',
      bucket_mode: 'hour',
      kpi: {
        total_tokens: 20_000_000,
        weighted_tokens: 2_600_000,
        input_tokens: 400_000,
        output_tokens: 200_000,
        cache_read_tokens: 19_400_000,
        cache_write_tokens: 0,
        prompt_tokens: 19_800_000,
        requests: 95,
        errors: 0,
        tasks: 2,
        sessions: 4,
        cost_usd: 11.4,
        estimated_cost_usd: 11.4,
        cache_savings_usd: 87.3,
        cache_hit_rate: 0.9798,
        pm_tokens: 4_000_000,
        pm_weighted_tokens: 420_000,
        pm_cost_usd: 1.85,
        pm_estimated_cost_usd: 1.85,
        pm_requests: 15,
        pm_sessions: 1,
      },
      pm: {
        total_tokens: 4_000_000,
        weighted_tokens: 420_000,
        input_tokens: 60_000,
        output_tokens: 24_000,
        cache_read_tokens: 3_916_000,
        cache_write_tokens: 0,
        prompt_tokens: 3_976_000,
        requests: 15,
        errors: 0,
        sessions: 1,
        cost_usd: 1.85,
        estimated_cost_usd: 1.85,
        cache_savings_usd: 17.6,
        cache_hit_rate: 0.9849,
        share: 0.2,
        agents: ['claude'],
        models: ['claude-opus-4-6'],
        by_agent: {
          claude: {
            total_tokens: 4_000_000,
            weighted_tokens: 420_000,
            cost_usd: 1.85,
            estimated_cost_usd: 1.85,
            requests: 15,
            sessions: 1,
          },
        },
      },
      buckets: [
        {
          key: '10:00',
          label: '10:00',
          total_tokens: 15_000_000,
          weighted_tokens: 1_100_000,
          cost_usd: 4.5,
          estimated_cost_usd: 4.5,
          requests: 50,
          by_agent_tokens: { claude: 14_000_000, codex: 1_000_000 },
          by_agent_cost: { claude: 3.0, codex: 1.5 },
          by_agent_requests: { claude: 40, codex: 10 },
        },
        {
          key: '11:00',
          label: '11:00',
          total_tokens: 5_000_000,
          weighted_tokens: 1_500_000,
          cost_usd: 6.9,
          estimated_cost_usd: 6.9,
          requests: 45,
          by_agent_tokens: { claude: 5_000_000 },
          by_agent_cost: { claude: 6.9 },
          by_agent_requests: { claude: 45 },
        },
      ],
      by_model: [
        {
          model: 'claude-sonnet-4-5',
          agent: 'claude',
          requests: 60,
          total_tokens: 15_000_000,
          weighted_tokens: 900_000,
          input_tokens: 100_000,
          output_tokens: 50_000,
          cache_read_tokens: 14_850_000,
          cache_write_tokens: 0,
          cache_write_available: true,
          cache_hit_rate: 0.99,
          cost_usd: 3.1,
          estimated_cost_usd: 3.1,
        },
        {
          model: 'claude-opus-4-6',
          agent: 'claude',
          requests: 35,
          total_tokens: 5_000_000,
          weighted_tokens: 1_700_000,
          input_tokens: 300_000,
          output_tokens: 150_000,
          cache_read_tokens: 4_550_000,
          cache_write_tokens: 0,
          cache_write_available: true,
          cache_hit_rate: 0.91,
          cost_usd: 8.3,
          estimated_cost_usd: 8.3,
        },
      ],
      by_task: [
        {
          id: 't-cache-heavy',
          number: 10,
          title: 'Cache-heavy loop',
          requests: 60,
          total_tokens: 15_000_000,
          weighted_tokens: 900_000,
          cost_usd: 3.1,
          estimated_cost_usd: 3.1,
          share: 0.75,
        },
        {
          id: 't-output-heavy',
          number: 11,
          title: 'Deep synthesis',
          requests: 35,
          total_tokens: 5_000_000,
          weighted_tokens: 1_700_000,
          cost_usd: 8.3,
          estimated_cost_usd: 8.3,
          share: 0.25,
        },
      ],
      by_agent: [
        {
          agent: 'claude',
          label: 'Claude Code',
          requests: 85,
          sessions: 3,
          tasks: 2,
          total_tokens: 19_000_000,
          weighted_tokens: 2_300_000,
          input_tokens: 320_000,
          output_tokens: 180_000,
          cache_read_tokens: 18_500_000,
          cache_write_tokens: 0,
          cache_write_available: true,
          cache_hit_rate: 0.98,
          cost_usd: 9.9,
          estimated_cost_usd: 9.9,
          pm_tokens: 4_000_000,
          pm_weighted_tokens: 420_000,
          pm_cost_usd: 1.85,
          pm_estimated_cost_usd: 1.85,
          pm_requests: 15,
          pm_sessions: 1,
        },
      ],
    };

    const weightedView = filterTokenSlice(slice, {
      agent: 'all',
      metric: 'tokens',
      dim: 'task',
      tokenMode: 'weighted',
    });
    expect(weightedView.isWeightedEstimated).toBe(false);
    expect(weightedView.kpi.weighted_tokens).toBe(2_600_000);
    expect(weightedView.kpi.estimated_cost_usd).toBe(11.4);
    expect(weightedView.pm.weighted_tokens).toBe(420_000);
    expect(weightedView.pm.estimated_cost_usd).toBe(1.85);
    // Peak bucket in weighted mode is 11:00 (1.5M weighted), NOT 10:00 (15M raw cache_read)!
    expect(weightedView.peakBucket?.key).toBe('11:00');
    expect(weightedView.buckets[0].value).toBe(1_100_000);
    // Segments in 10:00 split proportionally by cost (3.0 / 4.5 vs 1.5 / 4.5)
    expect(weightedView.buckets[0].segments[0].key).toBe('claude');
    expect(weightedView.buckets[0].segments[0].value).toBeCloseTo(1_100_000 * (3 / 4.5), 2);
    expect(weightedView.buckets[0].segments[1].key).toBe('codex');
    expect(weightedView.buckets[0].segments[1].value).toBeCloseTo(1_100_000 * (1.5 / 4.5), 2);
    // Tasks sorted by weighted_tokens desc -> Deep synthesis first despite lower raw total
    expect(weightedView.rows.map((r) => (r as { id: string }).id)).toEqual([
      't-output-heavy',
      't-cache-heavy',
    ]);

    // Model dim also sorts by weighted_tokens desc when tokenMode='weighted'
    const weightedModels = filterTokenSlice(slice, {
      agent: 'all',
      metric: 'tokens',
      dim: 'model',
      tokenMode: 'weighted',
    });
    expect(weightedModels.rows.map((r) => (r as { model: string }).model)).toEqual([
      'claude-opus-4-6',
      'claude-sonnet-4-5',
    ]);

    // Sparkline prefers weighted_tokens when present
    const spark = sparklineBars(slice.buckets, 2);
    expect(spark[1]).toBe(1);
    expect(spark[0]).toBeCloseTo(1_100_000 / 1_500_000, 4);
  });

  it('gracefully degrades when legacy backends omit weighted_tokens and estimated_cost_usd', () => {
    expect(FALLBACK_TOKEN_WEIGHTS).toEqual({
      input: 1.0,
      output: 5.0,
      cache_read: 0.1,
      cache_write: 1.25,
    });
    expect(resolveEstimatedCostUsd({ cost_usd: 4.5 })).toBe(4.5);
    expect(resolveEstimatedCostUsd({ cost_usd: 4.5, estimated_cost_usd: 4.75 })).toBe(4.75);
    expect(
      estimateWeightedTokensFromIo({
        input_tokens: 400_000,
        output_tokens: 100_000,
        cache_read_tokens: 800_000,
        cache_write_tokens: 200_000,
      }),
    ).toBe(400_000 + 500_000 + 80_000 + 250_000);
    // Minimal stub with only total_tokens falls back to total_tokens
    expect(resolveWeightedTokens({ total_tokens: 50_000 })).toBe(50_000);

    // Full legacy slice (no weighted_tokens / estimated_cost_usd anywhere)
    const legacy = makeSampleSlice();
    const filtered = filterTokenSlice(legacy, {
      agent: 'all',
      metric: 'cost',
      dim: 'task',
      tokenMode: 'weighted',
    });
    expect(filtered.isWeightedEstimated).toBe(true);
    expect(filtered.kpi.estimated_cost_usd).toBe(4.5);
    expect(filtered.kpi.weighted_tokens).toBe(1_230_000); // 400k + 500k + 80k + 250k
    expect(filtered.pm.estimated_cost_usd).toBe(0.9);
    // PM IO: 80k*1 + 20k*5 + 150k*0.1 + 50k*1.25 = 257,500
    expect(filtered.pm.weighted_tokens).toBe(257_500);
    // Buckets without I/O scale proportionally by cost ratio (3.0/4.5 = 2/3, 1.5/4.5 = 1/3)
    expect(filtered.buckets[0].weighted_tokens).toBe(Math.round(1_230_000 * (3.0 / 4.5)));
    expect(filtered.buckets[1].weighted_tokens).toBe(Math.round(1_230_000 * (1.5 / 4.5)));

    // Single-agent legacy filtering computes weighted_tokens from agent IO
    const codexFiltered = filterTokenSlice(legacy, {
      agent: 'codex',
      metric: 'cost',
      dim: 'task',
      tokenMode: 'weighted',
    });
    expect(codexFiltered.isWeightedEstimated).toBe(true);
    expect(codexFiltered.kpi.estimated_cost_usd).toBe(1.3);
    // codex IO: 150k*1 + 40k*5 + 250k*0.1 + 60k*1.25 = 450,000
    expect(codexFiltered.kpi.weighted_tokens).toBe(450_000);
  });
});
