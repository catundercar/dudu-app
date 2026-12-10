import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LedgerEvent, PmRecord, PmStatePayload, TaskRecord } from '../../bridge/types';
import {
  ageFrom,
  clock,
  computeClockOffsetMs,
  contextDay,
  eventTimeUtcMs,
  filterTokenSlice,
  formatEventTime,
  formatTaskLogEntry,
  formatTokenBucketLabel,
  machineClockOffsetMs,
  mergeMachineStates,
  parseSessionTurns,
  timeline,
} from '../index';

describe('cross-timezone conversion (-05:00 server -> +08:00 client)', () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    process.env.TZ = 'Asia/Shanghai';
  });

  afterEach(() => {
    if (originalTz === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTz;
    }
  });

  const SERVER_WALL_AT = '2026-11-28 22:40:12';
  const EXACT_UTC_MS = Date.parse('2026-11-29T03:40:12Z'); // 2026-11-28 22:40:12 -05:00 === 2026-11-29 11:40:12 +08:00

  it('resolves exact UTC ms from at_ms, ts_ms, ISO Z/offset, tz field, and clockOffsetMs', () => {
    expect(new Date(EXACT_UTC_MS).getTimezoneOffset()).toBe(-480);

    expect(eventTimeUtcMs({ at: SERVER_WALL_AT, at_ms: EXACT_UTC_MS })).toBe(EXACT_UTC_MS);
    expect(eventTimeUtcMs({ at: SERVER_WALL_AT, ts_ms: EXACT_UTC_MS })).toBe(EXACT_UTC_MS);
    expect(eventTimeUtcMs({ at: '2026-11-29T03:40:12Z' })).toBe(EXACT_UTC_MS);
    expect(eventTimeUtcMs({ at: '2026-11-28T22:40:12-05:00' })).toBe(EXACT_UTC_MS);
    expect(eventTimeUtcMs({ at: '2026-11-28 22:40:12-0500' })).toBe(EXACT_UTC_MS);
    expect(eventTimeUtcMs({ at: SERVER_WALL_AT, tz: '-05:00' })).toBe(EXACT_UTC_MS);
    expect(eventTimeUtcMs({ at: SERVER_WALL_AT, tz: '-0500' })).toBe(EXACT_UTC_MS);

    const offsetFromTz = computeClockOffsetMs({ server_tz: '-05:00' }, EXACT_UTC_MS);
    expect(offsetFromTz).toBe(-13 * 3_600_000);
    expect(eventTimeUtcMs({ at: SERVER_WALL_AT }, offsetFromTz)).toBe(EXACT_UTC_MS);

    const offsetFromNow = computeClockOffsetMs(
      { now: SERVER_WALL_AT, server_now_ms: EXACT_UTC_MS },
      EXACT_UTC_MS,
    );
    expect(offsetFromNow).toBe(-13 * 3_600_000);
    expect(eventTimeUtcMs({ at: SERVER_WALL_AT }, offsetFromNow)).toBe(EXACT_UTC_MS);
  });

  it('formats -05:00 server timestamps as +08:00 local time (11:40 next day) instead of slicing 22:40', () => {
    const offsetMs = computeClockOffsetMs({ server_tz: '-05:00' }, EXACT_UTC_MS);

    // Same local day (`today = 2026-11-29`) -> `11:40`
    expect(clock({ at: SERVER_WALL_AT, at_ms: EXACT_UTC_MS }, '2026-11-29')).toBe('11:40');
    expect(clock({ at: SERVER_WALL_AT, ts_ms: EXACT_UTC_MS }, '2026-11-29')).toBe('11:40');
    expect(clock({ at: SERVER_WALL_AT, tz: '-05:00' }, '2026-11-29')).toBe('11:40');
    expect(clock('2026-11-28T22:40:12-05:00', '2026-11-29')).toBe('11:40');
    expect(clock('2026-11-29T03:40:12Z', '2026-11-29')).toBe('11:40');
    expect(clock(SERVER_WALL_AT, '2026-11-29', offsetMs)).toBe('11:40');
    expect(formatEventTime(EXACT_UTC_MS, '2026-11-29')).toBe('11:40');

    // Different local day (`today = 2026-11-28`) -> `11-29 11:40`
    expect(clock('2026-11-28T22:40:12-05:00', '2026-11-28')).toBe('11-29 11:40');
    expect(clock({ at: SERVER_WALL_AT, tz: '-05:00' }, '2026-11-28')).toBe('11-29 11:40');
    expect(clock(SERVER_WALL_AT, '2026-11-28', offsetMs)).toBe('11-29 11:40');
  });

  it('computes relative ageFrom without 13-hour cross-timezone drift', () => {
    const serverNowMs = Date.parse('2026-11-29T03:40:12Z'); // 22:40:12 -05:00
    const offsetMs = computeClockOffsetMs(
      { now: '2026-11-28 22:40:12', server_now_ms: serverNowMs, server_tz: '-05:00' },
      serverNowMs,
    );

    // 2 minutes earlier on server: 22:38:12 -05:00
    expect(ageFrom('2026-11-28 22:38:12', serverNowMs, 'zh', offsetMs)).toBe('2 分钟');
    expect(ageFrom('2026-11-28 22:38:12', serverNowMs, 'en', offsetMs)).toBe('2m');

    // 30 seconds earlier on server: 22:39:42 -05:00
    expect(ageFrom('2026-11-28 22:39:42', serverNowMs, 'zh', offsetMs)).toBe('刚刚');
    expect(ageFrom('2026-11-28 22:39:42', serverNowMs, 'en', offsetMs)).toBe('<1m');

    // With explicit ISO offset, no clockOffsetMs needed
    expect(ageFrom('2026-11-28T22:38:12-05:00', serverNowMs, 'en')).toBe('2m');
  });

  it('propagates machineClockOffsetMs and converts conversation timeline day dividers & block times to local TZ', () => {
    const pm: PmRecord = {
      name: 'pm-dudu',
      project: 'dudu',
      repo: '/repo/dudu',
      updated: '2026-11-28 22:39:00',
    };
    const tasks: TaskRecord[] = [
      {
        id: 'tz-fix',
        number: 412,
        pm: 'pm-dudu',
        title: 'Fix iOS timezone',
        status: 'blocked',
        updated: '2026-11-28 22:39:00',
      },
    ];
    const events: LedgerEvent[] = [
      { type: 'user', at: '2026-11-28 22:40:12', tz: '-05:00', text: 'ios端时区没做转换' },
      { type: 'pm', at: '2026-11-28 22:41:00', at_ms: Date.parse('2026-11-29T03:41:00Z'), text: '收到，马上排查。' },
      {
        type: 'thread',
        at: '2026-11-28 22:42:00',
        task: 'tz-fix',
        status: 'blocked',
        text: 'status=blocked; Confirm timezone handling?',
        options: ['Convert all to local'],
      },
    ];

    const state: PmStatePayload = {
      home: '~/.dudu',
      lang: 'zh',
      now: '2026-11-28 22:42:00',
      server_now_ms: Date.parse('2026-11-29T03:42:00Z'),
      tz_offset: '-05:00',
      pms: [pm],
      tasks,
      events,
    };

    const merged = mergeMachineStates(state);
    const offsetMs = machineClockOffsetMs(merged, '');
    expect(offsetMs).toBe(-13 * 3_600_000);

    const blocks = timeline(merged.events, merged.tasks, merged.pms[0], {
      today: '2026-11-29',
      lang: 'zh',
      clockOffsetMs: offsetMs,
    });

    // Day divider should be local date 2026-11-29 (今天), not server date 2026-11-28
    expect(blocks[0]).toMatchObject({ kind: 'day', date: '2026-11-29', label: '今天', today: true });

    const userBlock = blocks.find((b) => b.kind === 'user');
    expect(userBlock?.kind).toBe('user');
    if (userBlock?.kind === 'user') {
      expect(userBlock.atMs).toBe(EXACT_UTC_MS);
      expect(clock(userBlock.atMs ?? userBlock.at, '2026-11-29')).toBe('11:40');
    }

    const turnBlocks = blocks.filter((b) => b.kind === 'turn');
    expect(turnBlocks.length).toBeGreaterThanOrEqual(1);
    const replyTurn = turnBlocks.find((b) => b.reply);
    expect(replyTurn?.reply?.atMs).toBe(Date.parse('2026-11-29T03:41:00Z'));
    expect(clock(replyTurn?.reply?.atMs ?? replyTurn?.reply?.at, '2026-11-29')).toBe('11:41');

    const qPart = turnBlocks
      .flatMap((b) => b.activities)
      .find((a) => a.kind === 'question');
    expect(qPart?.kind).toBe('question');
    if (qPart?.kind === 'question') {
      expect(qPart.atMs).toBe(Date.parse('2026-11-29T03:42:00Z'));
      expect(clock(qPart.atMs ?? qPart.at, '2026-11-29')).toBe('11:42');
    }
  });

  it('converts task log entries, session turns, token hour buckets, and document contextDay to local TZ', () => {
    const offsetMs = computeClockOffsetMs({ server_tz: '-05:00' }, EXACT_UTC_MS);

    // Task log entries
    const logWithOffset = formatTaskLogEntry(
      { at: '2026-11-28 22:40:12', by: 'worker', text: 'Implemented fix' },
      'zh',
      { today: '2026-11-29', clockOffsetMs: offsetMs },
    );
    expect(logWithOffset.timeLabel).toBe('11:40');

    const logWithAtMs = formatTaskLogEntry(
      { at: '2026-11-28 22:40:12', at_ms: EXACT_UTC_MS, by: 'worker', text: 'Implemented fix' },
      'zh',
      { today: '2026-11-28' },
    );
    expect(logWithAtMs.timeLabel).toBe('11-29 11:40');

    // Session turns
    const turns = parseSessionTurns(
      [
        { type: 'user', at: '2026-11-28 22:40:12', text: 'Fix timezone' },
        { type: 'text', at: '2026-11-29T03:45:00Z', text: 'Done!' },
      ],
      { lang: 'zh', clockOffsetMs: offsetMs },
    );
    expect(turns).toHaveLength(2);
    expect(turns[0].at).toBe('2026-11-29 11:40:12');
    expect(clock(turns[0].atMs ?? turns[0].at, '2026-11-29')).toBe('11:40');
    expect(turns[1].at).toBe('2026-11-29 11:45:00');
    expect(clock(turns[1].atMs ?? turns[1].at, '2026-11-29')).toBe('11:45');

    // Token hourly bucket (`22:00` in -05:00 === `11:00` in +08:00)
    const startEpochSec = Date.parse('2026-11-28T22:00:00-05:00') / 1000;
    expect(formatTokenBucketLabel({ label: '22:00', start_epoch: startEpochSec }, 'hour')).toBe('11:00');
    const filtered = filterTokenSlice(
      {
        range: 'today',
        bucket_mode: 'hour',
        kpi: {
          total_tokens: 1200,
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          prompt_tokens: 1000,
          requests: 2,
          errors: 0,
          tasks: 1,
          sessions: 1,
          cost_usd: 0.02,
          cache_savings_usd: 0,
          cache_hit_rate: 0,
        },
        buckets: [
          {
            key: '22:00',
            label: '22:00',
            start_epoch: startEpochSec,
            total_tokens: 1200,
            cost_usd: 0.02,
            requests: 2,
          },
        ],
        by_model: [],
        by_task: [],
        by_agent: [],
      },
      { agent: 'all', metric: 'tokens', dim: 'task' },
    );
    expect(filtered.buckets[0].label).toBe('11:00');

    // Document contextDay with explicit offset vs plain date
    expect(contextDay('2026-11-28T22:40:12-05:00', '2026')).toBe('11-29');
    expect(contextDay('2026-11-28', '2026')).toBe('11-28');
  });
});
