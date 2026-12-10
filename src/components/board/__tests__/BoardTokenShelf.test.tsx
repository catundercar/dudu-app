// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BoardTokenShelf } from '../BoardTokenShelf';
import type {
  TokenAnalyticsPayload,
  TokenRangeKey,
  TokenRawBucket,
  TokenRangeSlice,
} from '../../../bridge/types';

function makeRangeSlice(
  range: TokenRangeKey,
  bucketMode: 'hour' | 'day' | 'week',
  buckets: TokenRawBucket[],
): TokenRangeSlice {
  const totalTokens = buckets.reduce((acc, b) => acc + b.total_tokens, 0);
  const weightedTokens = buckets.reduce((acc, b) => acc + (b.weighted_tokens ?? b.total_tokens), 0);
  const totalCost = buckets.reduce((acc, b) => acc + (b.estimated_cost_usd ?? b.cost_usd), 0);
  const totalRequests = buckets.reduce((acc, b) => acc + b.requests, 0);
  return {
    range,
    bucket_mode: bucketMode,
    kpi: {
      total_tokens: totalTokens,
      weighted_tokens: weightedTokens,
      input_tokens: Math.round(totalTokens * 0.2),
      output_tokens: Math.round(totalTokens * 0.1),
      cache_read_tokens: Math.round(totalTokens * 0.7),
      cache_write_tokens: 0,
      prompt_tokens: Math.round(totalTokens * 0.9),
      requests: totalRequests,
      errors: 0,
      tasks: 1,
      sessions: 1,
      cost_usd: totalCost,
      estimated_cost_usd: totalCost,
      cache_savings_usd: 0,
      cache_hit_rate: 0.5,
    },
    buckets,
    by_model: [],
    by_task: [],
    by_agent: [],
  };
}

function makeHourlyBuckets(): TokenRawBucket[] {
  return Array.from({ length: 24 }, (_, hour): TokenRawBucket => {
    const label = `${String(hour).padStart(2, '0')}:00`;
    const active = hour === 4 || hour === 5;
    const cost = hour === 4 ? 0.85 : hour === 5 ? 0.58 : 0;
    const weighted = hour === 4 ? 110_000 : hour === 5 ? 75_200 : 0;
    const raw = hour === 4 ? 160_000 : hour === 5 ? 113_900 : 0;
    const req = hour === 4 ? 3 : hour === 5 ? 2 : 0;
    const byTokens: Record<string, number> = active ? { claude: raw } : {};
    const byCost: Record<string, number> = active ? { claude: cost } : {};
    const byReq: Record<string, number> = active ? { claude: req } : {};
    return {
      key: label,
      label,
      total_tokens: raw,
      weighted_tokens: weighted,
      cost_usd: cost,
      estimated_cost_usd: cost,
      requests: req,
      by_agent_tokens: byTokens,
      by_agent_cost: byCost,
      by_agent_requests: byReq,
    };
  });
}

function makeDailyBuckets(days: number): TokenRawBucket[] {
  return Array.from({ length: days }, (_, idx): TokenRawBucket => {
    const label = `05-${String(idx + 1).padStart(2, '0')}`;
    const active = idx % 2 === 1;
    const cost = active ? 0.5 + idx * 0.05 : 0;
    const raw = active ? 50_000 : 0;
    const byTokens: Record<string, number> = active ? { claude: raw } : {};
    const byCost: Record<string, number> = active ? { claude: cost } : {};
    const byReq: Record<string, number> = active ? { claude: 4 } : {};
    return {
      key: label,
      label,
      total_tokens: raw,
      weighted_tokens: raw,
      cost_usd: cost,
      estimated_cost_usd: cost,
      requests: active ? 4 : 0,
      by_agent_tokens: byTokens,
      by_agent_cost: byCost,
      by_agent_requests: byReq,
    };
  });
}

function makeWeeklyBuckets(weeks: number): TokenRawBucket[] {
  return Array.from({ length: weeks }, (_, idx): TokenRawBucket => {
    const label = `W${String(idx + 1).padStart(2, '0')}`;
    const cost = idx === 1 ? 3.2 : idx === 2 ? 2.4 : 0;
    const raw = cost > 0 ? 120_000 : 0;
    const byTokens: Record<string, number> = cost > 0 ? { claude: raw } : {};
    const byCost: Record<string, number> = cost > 0 ? { claude: cost } : {};
    const byReq: Record<string, number> = cost > 0 ? { claude: 10 } : {};
    return {
      key: label,
      label,
      total_tokens: raw,
      weighted_tokens: raw,
      cost_usd: cost,
      estimated_cost_usd: cost,
      requests: cost > 0 ? 10 : 0,
      by_agent_tokens: byTokens,
      by_agent_cost: byCost,
      by_agent_requests: byReq,
    };
  });
}

function makeMultiRangeTokenPayload(): TokenAnalyticsPayload {
  return {
    version: 1,
    generated_at: '2026-05-15T12:00:00Z',
    scan_ms: 8,
    projects: {
      __all__: {
        ranges: {
          today: makeRangeSlice('today', 'hour', makeHourlyBuckets()),
          '7d': makeRangeSlice('7d', 'day', makeDailyBuckets(7)),
          '30d': makeRangeSlice('30d', 'day', makeDailyBuckets(30)),
          all: makeRangeSlice('all', 'week', makeWeeklyBuckets(12)),
        },
      },
    },
  };
}

function extractCssRuleBlock(cssText: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = cssText.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? '';
}

describe('BoardTokenShelf bar chart baseline alignment', () => {
  let container: HTMLDivElement | null = null;

  beforeAll(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    container?.remove();
    container = null;
  });

  it('enforces a fixed-height tick slot and flex-1 barTrack in CSS so labeled and unlabeled columns share one baseline', () => {
    const cssText = fs.readFileSync(
      path.resolve(__dirname, '../BoardTokenShelf.module.css'),
      'utf8',
    );

    const chartArea = extractCssRuleBlock(cssText, '.chartArea');
    expect(chartArea).toMatch(/display:\s*flex/);
    expect(chartArea).toMatch(/align-items:\s*stretch/);
    const chartHeightMatch = chartArea.match(/height:\s*(\d+)px/);
    expect(chartHeightMatch).toBeTruthy();
    expect(Number(chartHeightMatch![1])).toBeGreaterThanOrEqual(114);

    const barCol = extractCssRuleBlock(cssText, '.barCol');
    expect(barCol).toMatch(/display:\s*flex/);
    expect(barCol).toMatch(/flex-direction:\s*column/);
    expect(barCol).toMatch(/height:\s*100%/);

    const barTrack = extractCssRuleBlock(cssText, '.barTrack');
    expect(barTrack).toMatch(/flex:\s*1(?:\s+1\s+0%?)?;/);
    expect(barTrack).toMatch(/min-height:\s*0/);
    expect(barTrack).toMatch(/flex-direction:\s*column-reverse/);
    expect(barTrack).not.toMatch(/\bheight:\s*\d+px/);

    const barTick = extractCssRuleBlock(cssText, '.barTick');
    expect(barTick).toMatch(/height:\s*(\d+)px/);
    expect(barTick).toMatch(/line-height:\s*(\d+)px/);
    expect(barTick).toMatch(/flex-shrink:\s*0/);
    expect(barTick).toMatch(/display:\s*block/);

    const tooltip = extractCssRuleBlock(cssText, '.tooltip');
    expect(tooltip).toMatch(/position:\s*absolute/);
  });

  it('renders identical track + tick slots for labeled and unlabeled columns across today, 7d, 30d, and all ranges', async () => {
    const payload = makeMultiRangeTokenPayload();
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <BoardTokenShelf
            lang="zh"
            tokenData={payload}
            scope="__all__"
            pms={[]}
            expanded={true}
            onToggleExpanded={() => undefined}
          />,
        );
      });

      const ranges: Array<{ id: 'today' | '7d' | '30d' | 'all'; expectedCount: number }> = [
        { id: 'today', expectedCount: 24 },
        { id: '7d', expectedCount: 7 },
        { id: '30d', expectedCount: 30 },
        { id: 'all', expectedCount: 12 },
      ];

      for (const { id, expectedCount } of ranges) {
        const rangeBtn = container.querySelector<HTMLButtonElement>(
          `[data-testid="token-range-${id}"]`,
        );
        expect(rangeBtn).toBeTruthy();
        await act(async () => {
          rangeBtn!.click();
        });

        const chart = container.querySelector('[data-testid="token-bar-chart"]');
        expect(chart).toBeTruthy();
        const cols = Array.from(chart!.children) as HTMLElement[];
        expect(cols).toHaveLength(expectedCount);

        let labeledCount = 0;
        let unlabeledCount = 0;

        for (const col of cols) {
          // Every column has exactly [barTrack, barTick] in identical order
          expect(col.children).toHaveLength(2);
          const track = col.children[0] as HTMLElement;
          const tick = col.children[1] as HTMLElement;
          expect(track.getAttribute('data-testid')).toMatch(/^token-bar-track-/);
          expect(tick.getAttribute('data-testid')).toMatch(/^token-bar-tick-/);
          expect(track.children.length).toBeGreaterThanOrEqual(1);

          if (tick.textContent && tick.textContent.trim().length > 0) {
            labeledCount += 1;
            expect(tick.getAttribute('aria-hidden')).toBeNull();
          } else {
            unlabeledCount += 1;
            expect(tick.getAttribute('aria-hidden')).toBe('true');
          }
        }

        // All four granularities have both labeled and unlabeled columns
        expect(labeledCount).toBeGreaterThan(0);
        expect(unlabeledCount).toBeGreaterThan(0);
      }
    } finally {
      act(() => root.unmount());
    }
  });

  it('preserves hover hit target and tooltip updates for both labeled (04:00) and unlabeled (05:00) columns', async () => {
    const payload = makeMultiRangeTokenPayload();
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <BoardTokenShelf
            lang="zh"
            tokenData={payload}
            scope="__all__"
            pms={[]}
            expanded={true}
            onToggleExpanded={() => undefined}
          />,
        );
      });

      const col04 = container.querySelector<HTMLElement>('[data-testid="token-bar-04:00"]');
      const col05 = container.querySelector<HTMLElement>('[data-testid="token-bar-05:00"]');
      const tick04 = container.querySelector<HTMLElement>('[data-testid="token-bar-tick-04:00"]');
      const tick05 = container.querySelector<HTMLElement>('[data-testid="token-bar-tick-05:00"]');
      expect(col04).toBeTruthy();
      expect(col05).toBeTruthy();
      expect(tick04?.textContent).toBe('04:00');
      expect(tick05?.textContent).toBe('');

      // Hover labeled column 04:00
      await act(async () => {
        col04!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const tip04 = container.querySelector('[data-testid="token-bar-tooltip"]');
      expect(tip04?.textContent).toContain('04:00');
      expect(tip04?.textContent).toContain('$0.85');

      // Hover adjacent unlabeled column 05:00
      await act(async () => {
        col04!.dispatchEvent(
          new MouseEvent('mouseout', { bubbles: true, relatedTarget: col05 }),
        );
        col05!.dispatchEvent(
          new MouseEvent('mouseover', { bubbles: true, relatedTarget: col04 }),
        );
      });
      const tip05 = container.querySelector('[data-testid="token-bar-tooltip"]');
      expect(tip05?.textContent).toContain('05:00');
      expect(tip05?.textContent).toContain('$0.58');

      // Leave chart clears tooltip
      await act(async () => {
        col05!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      });
      expect(container.querySelector('[data-testid="token-bar-tooltip"]')).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
});
