import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HcTerminal, PmStatePayload, TaskRecord } from '../../bridge/types';
import {
  AGENT_PROGRAM_NAMES,
  agentProgramName,
  age,
  archivedDay,
  cleanTaskLog,
  CLOSED_STATUSES,
  contextLabel,
  contextShort,
  contextTokens,
  CONTRACT_VERSION,
  DEFAULT_COMPACT_TOKENS,
  disconnected,
  focusPlan,
  folderName,
  foldReviews,
  FONT_SIZE,
  formatShortcut,
  formatTaskNumber,
  getStatusMeta,
  inferStepAnchor,
  isClosedTask,
  isDarkTheme,
  isPostGateTask,
  isQuickRef,
  isSubpath,
  lastEventAt,
  layoutTopologyGraph,
  LINE_HEIGHT,
  lostSummary,
  mergeMachineStates,
  mixHex,
  MOTION,
  normalizeDirPath,
  normalizeHcList,
  normalizeHcTerminal,
  normalizePmRecord,
  normalizeStatePayload,
  normalizeWorktreesPath,
  parsePaneAddress,
  parsePlanItems,
  parseRemoteStatesEnvelope,
  parseTaskDeps,
  parseTaskSteps,
  pmContextLevel,
  pmContextTip,
  projectCounts,
  projectDisplayName,
  projectName,
  RADIUS,
  relativeLuminance,
  resolveCompactTokens,
  resolveStatusColor,
  reviewWorking,
  solidText,
  SPACE,
  splitMachineAddress,
  stateClockOffsetMs,
  STATUS_KEYS,
  STATUS_META,
  taskNumber,
  terminalFor,
  terminalTargetFor,
  termStatusWord,
  THEME_NAMES,
  THEME_PALETTES,
  tonalSurfaces,
  waitingCount,
  withAlpha,
} from '../index';
import { checkTokensCss, generateTokensCss } from '../../../scripts/gen-tokens.mjs';
import { checkSharedSync, MANAGED_FILES } from '../../../scripts/sync-shared.mjs';

describe('shared layer contracts, domain convergence & tokens.generated.css sync', () => {
  it('enforces Layer 0 foldReviews precedence (open beats closed, newer beats older, no phantom folded_status mutation)', () => {
    const parent: TaskRecord = { id: 't1', pm: 'pm-a', status: 'in_progress', title: 'Task 1' };
    const openNew: TaskRecord = {
      id: 't1-r2',
      pm: 'pm-a',
      review_of: 't1',
      status: 'in_progress',
      title: 'Review 2',
    };
    const closedOld: TaskRecord = {
      id: 't1-r1',
      pm: 'pm-a',
      review_of: 't1',
      status: 'done',
      title: 'Review 1',
    };

    // Open review always wins over closed review regardless of ordering
    const f1 = foldReviews([parent, openNew, closedOld]);
    const p1 = f1.find((t) => t.id === 't1')!;
    expect(p1.status).toBe('review');
    expect(p1.review?.id).toBe('t1-r2');

    const f2 = foldReviews([parent, closedOld, openNew]);
    const p2 = f2.find((t) => t.id === 't1')!;
    expect(p2.status).toBe('review');
    expect(p2.review?.id).toBe('t1-r2');

    // Among two open reviews, newer (earlier in newest-first list) wins
    const openOlder: TaskRecord = {
      id: 't1-r0',
      pm: 'pm-a',
      review_of: 't1',
      status: 'blocked',
      title: 'Review 0',
    };
    const f3 = foldReviews([parent, openNew, openOlder]);
    expect(f3.find((t) => t.id === 't1')?.review?.id).toBe('t1-r2');

    // Open review of a closed parent stays its own row so nothing disappears
    const closedParent: TaskRecord = { id: 't-closed', pm: 'pm-a', status: 'merged', title: 'Done' };
    const openRevOfClosed: TaskRecord = {
      id: 't-closed-r',
      pm: 'pm-a',
      review_of: 't-closed',
      status: 'in_progress',
      title: 'Late review',
    };
    const fClosed = foldReviews([closedParent, openRevOfClosed]);
    expect(fClosed.map((t) => t.id)).toEqual(['t-closed', 't-closed-r']);

    // Unbacked folded_status does not mutate status when no review row targets the task
    const plain: TaskRecord = {
      id: 't2',
      pm: 'pm-a',
      status: 'in_progress',
      folded_status: 'review',
      title: 'Plain',
    };
    expect(foldReviews([plain])[0].status).toBe('in_progress');
    expect(CLOSED_STATUSES).toEqual(['merged', 'released', 'done', 'abandoned']);
  });

  it('derives tonalSurfaces, STATUS_META, and color helpers across all 4 dudu-app palettes', () => {
    expect(withAlpha('#000', 0.5)).toBe('#00000080');
    expect(withAlpha('#58a6ff80', 0.5)).toBe('#58a6ff40');
    expect(withAlpha('transparent', 0.5)).toBe('transparent');
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixHex('#abc', '#def', 0)).toBe('#aabbcc');

    for (const name of THEME_NAMES) {
      const palette = THEME_PALETTES[name];
      const expectedDark = name !== 'paper';
      expect(isDarkTheme(name)).toBe(expectedDark);
      expect(isDarkTheme(palette)).toBe(expectedDark);

      const tonal = tonalSurfaces(palette);
      expect(tonal.dark).toBe(expectedDark);
      expect(tonal.borderSubtle).toBe(tonal.hairline);
      expect(tonal.hover).toBe(tonal.chipHover);
      expect(tonal.selected).toBe(tonal.chipOpen);
      expect(tonal.tonalGroupBg).toBe(tonal.pod);
      expect(tonal.tonalCardBg).toBe(tonal.card);
      expect(relativeLuminance(tonal.well)).toBeLessThan(relativeLuminance(palette.background));
      if (expectedDark) {
        expect(tonal.segActive).toBe(palette.raised);
        expect(relativeLuminance(tonal.pod)).toBeGreaterThan(relativeLuminance(palette.background));
      } else {
        expect(tonal.segActive).toBe(palette.background);
      }

      expect(solidText(palette.background, palette)).toBe(palette.foreground);
    }

    // Same-surface dark theme still derives distinct pod/card layers
    const flatDark = tonalSurfaces({
      ...THEME_PALETTES.graphite,
      surface: THEME_PALETTES.graphite.background,
    });
    expect(flatDark.pod).not.toBe(THEME_PALETTES.graphite.background);
    expect(flatDark.card).not.toBe(flatDark.pod);

    // STATUS_META covers all 8 canonical statuses & ledger/live aliases
    expect([...STATUS_KEYS]).toEqual([
      'working',
      'blocked',
      'review',
      'done',
      'paused',
      'proposed',
      'archived',
      'offline',
    ]);
    for (const key of STATUS_KEYS) {
      const meta = STATUS_META[key];
      expect(meta.key).toBe(key);
      expect(meta.labels.en.length).toBeGreaterThan(0);
      expect(meta.labels.zh.length).toBeGreaterThan(0);
      expect(resolveStatusColor(key, THEME_PALETTES.graphite)).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(getStatusMeta('in_progress').key).toBe('working');
    expect(getStatusMeta('merged').key).toBe('done');
    expect(getStatusMeta('error').key).toBe('blocked');
    expect(getStatusMeta('abandoned').key).toBe('archived');
    expect(getStatusMeta('disconnected').key).toBe('offline');
    expect(resolveStatusColor('review', THEME_PALETTES.paper)).toBe(THEME_PALETTES.paper.accent);
  });

  it('handles cross-platform paths, terminal matching, focusPlan, context helpers, and reviewWorking', () => {
    // Paths (POSIX & Windows)
    expect(normalizeDirPath('/Users/dev/repo///')).toBe('/Users/dev/repo');
    expect(normalizeDirPath('C:\\Users\\dev\\repo\\')).toBe('C:/Users/dev/repo');
    expect(normalizeDirPath('C:\\')).toBe('C:/');
    expect(folderName('C:\\Users\\dev\\dudu\\')).toBe('dudu');
    expect(folderName('/Users/dev/dudu/')).toBe('dudu');
    expect(isSubpath('C:\\Users\\dev\\repo\\src', 'C:/Users/dev/repo/')).toBe(true);
    expect(isSubpath('/a/bc', '/a/b')).toBe(false);

    // Terminals across Windows paths & remote namespaces
    const terms: HcTerminal[] = [
      {
        address: 't1',
        state: 'live',
        cwd: 'C:/Users/dev/app',
        argv: ['claude'],
        created_ms: 1000,
        labels: {},
        status: { state: 'working', app: 'claude' },
      },
      {
        address: 'dev/t2',
        state: 'live',
        cwd: 'C:/Users/dev/app',
        argv: ['claude'],
        created_ms: 1000,
        labels: { pm: 'win' },
        status: { state: 'idle' },
      },
      {
        address: 't9',
        state: 'live',
        cwd: '/repo',
        argv: ['claude'],
        created_ms: 1000,
        labels: { task: 't1-r' },
        status: { state: 'working' },
      },
    ];
    const pmRow = { type: 'pm' as const, name: 'pm-win', project: 'win', repo: 'C:\\Users\\dev\\app\\' };
    const fallback = terminalTargetFor(pmRow, terms);
    expect(fallback.exact).toBe(false);
    expect(fallback.terminal?.address).toBe('t1');

    const remoteMatch = terminalFor({ ...pmRow, machine: 'dev' }, terms);
    expect(remoteMatch?.address).toBe('dev/t2');

    // focusPlan skips other PM tabs and falls back to project home pane
    const chain: HcTerminal[] = [
      { address: 't-other-pm', state: 'live', argv: [], cwd: '/', created_ms: 1, labels: { pm: 'other' } },
      { address: 't-worker', state: 'live', argv: [], cwd: '/', created_ms: 1, parent: 't-other-pm', labels: { task: 'k1' } },
      { address: 't-home', state: 'live', argv: [], cwd: '/', created_ms: 1, labels: { pm: 'mine' } },
    ];
    expect(focusPlan('t-worker', chain, ['t-other-pm', 't-home'], 't-home')).toEqual({
      focus: 't-home',
      peek: 't-worker',
    });

    expect(agentProgramName('claude')).toBe(AGENT_PROGRAM_NAMES.claude);
    expect(isQuickRef({ mode: 'quick' })).toBe(true);
    expect(isQuickRef({ pm: 'pm-a' })).toBe(false);

    // Context label & tip (both argument orders + zh-CN normalization)
    expect(resolveCompactTokens(undefined)).toBe(DEFAULT_COMPACT_TOKENS);
    expect(contextTokens(123_456.9)).toBe(123_456);
    expect(contextShort(123_456)).toBe('123k');
    expect(contextLabel(123_000, 'zh-CN')).toBe('上下文 123k');
    expect(contextLabel('zh', 123_000)).toBe('上下文 123k');
    expect(pmContextLevel(200_001, 200_000)).toBe('over');
    expect(pmContextTip('zh-CN', 210_000)).toBe(pmContextTip(210_000, 'zh'));

    // reviewWorking + thread helpers
    const revTask = {
      id: 't1',
      pm: 'pm-a',
      title: 'T1',
      status: 'review',
      review: { id: 't1-r', pm: 'pm-a', title: 'R', status: 'in_progress', terminal: 't9' },
    };
    expect(reviewWorking(revTask, terms)).toBe(true);
    expect(reviewWorking(revTask, [{ ...terms[2], status: { state: 'idle' } }], [{ address: 't9', status: 'working' }])).toBe(true);
    expect(reviewWorking(revTask, [{ ...terms[2], status: { state: 'idle' } }], [])).toBe(false);

    expect(disconnected({ offline: true, status: 'in_progress' })).toBe(true);
    expect(isClosedTask({ offline: true, closed: true })).toBe(true);
    expect(lostSummary('zh-CN', { pm: { address: 't1' }, threads: [{}], restart: false }, { compact: true })).toBe(
      'PM 和 1 个 agent 停了',
    );
    expect(lostSummary('en', { pm: { address: 't1' }, threads: [{}], restart: true })).toBe(
      'PM and 1 agent did not come back after restart',
    );
    expect(taskNumber({ number: 42 })).toBe(42);
    expect(formatTaskNumber({ num: 7 })).toBe('#7');
    expect(cleanTaskLog('status=review, commit=abc1234; ready')).toEqual({ text: 'ready', commit: 'abc1234' });
    expect(waitingCount({ name: 'pm-a', repo: '/a', counts: { waiting: 3 } }, [])).toBe(3);
  });

  it('converges merge, steps, deps, normalize, and ui helpers onto src/shared/', () => {
    const local: PmStatePayload = {
      home: '/Users/dev',
      lang: 'en',
      pms: [{ name: 'pm-alpha', display_name: 'Alpha App', project: 'alpha', repo: '/r/alpha' }],
      tasks: [
        { id: 't1', pm: 'pm-alpha', title: 'Base', status: 'in_progress' },
        { id: 't1-r', pm: 'pm-alpha', review_of: 't1', title: 'Rev', status: 'in_progress' },
      ],
      events: [{ pm: 'pm-alpha', task: 't1-r', at_ms: 1_700_000_000_000, status: 'in_progress', text: 'status=in_progress; reviewing' }],
    };
    const remote: Record<string, PmStatePayload> = {
      'dev-box': {
        home: '/home/dev',
        lang: 'en',
        pms: [{ name: 'pm-beta', project: 'beta', repo: '/r/beta' }],
        tasks: [{ id: 'b1', pm: 'pm-beta', title: 'Remote', status: 'blocked', answered: false }],
        events: [],
      },
    };
    const merged = mergeMachineStates(local, remote);
    expect(merged.pms.map((p) => p.name)).toEqual(['pm-alpha', 'dev-box/pm-beta']);
    expect(merged.tasks[0]).toMatchObject({ id: 't1', status: 'review' });
    expect(merged.tasks[0].review?.id).toBe('t1-r');
    expect(merged.events[0]).toMatchObject({ task: 't1', review: 'review', text: 'reviewing' });
    expect(projectName(merged.pms[0])).toBe('Alpha App');
    expect(projectDisplayName(merged.pms[0])).toBe('Alpha App');
    expect(projectCounts(merged.pms[1], merged.tasks).waiting).toBe(1);
    expect(lastEventAt(merged.events, 'pm-alpha')).toBe(1_700_000_000_000);
    expect(archivedDay('2026-11-29 10:00')).toBe('11-29');
    expect(age(120_000, 'zh')).toBe('2 分钟');

    // Remote tasks/events with empty `pm` stay `pm: ''` (never `'mbp/'`), events do not gain phantom `key: 'mbp/'`,
    // and topology layout never spawns a ghost `'mbp/'` PM group.
    const remoteEmptyPm = mergeMachineStates(null, {
      mbp: {
        home: '/Users/dev',
        pms: [],
        tasks: [{ id: 't1', pm: '', title: 'Unassigned remote task', status: 'in_progress' }],
        events: [
          { at: '2026-11-29 10:00:00', text: 'Global remote event' },
          { at: '2026-11-29 10:01:00', key: '', pm: '', text: 'Empty key event' },
          { at: '2026-11-29 10:02:00', key: 'ev-1', pm: 'pm-x', text: 'Keyed PM event' },
        ],
      },
    });
    expect(remoteEmptyPm.tasks[0].id).toBe('mbp/t1');
    expect(remoteEmptyPm.tasks[0].pm).toBe('');
    expect(remoteEmptyPm.events[0].pm).toBe('');
    expect('key' in remoteEmptyPm.events[0]).toBe(false);
    expect(remoteEmptyPm.events[1].pm).toBe('');
    expect(remoteEmptyPm.events[1].key).toBe('');
    expect(remoteEmptyPm.events[2].pm).toBe('mbp/pm-x');
    expect(remoteEmptyPm.events[2].key).toBe('mbp/ev-1');
    const ghostCheckGraph = layoutTopologyGraph(remoteEmptyPm, [], 980, 640);
    expect(ghostCheckGraph.pmNodes.some((n) => n.name === 'mbp/')).toBe(false);
    expect(ghostCheckGraph.pmNodes.map((n) => n.name)).toEqual(['']);

    // Steps & review rollback when status returns to in_progress without live review
    expect(inferStepAnchor('独立代码审查')).toBe('review');
    expect(inferStepAnchor('合进 main')).toBe('merge');
    expect(parsePlanItems('[x] 实现; [>] 审查; [ ] 合入 main').map((i) => [i.anchor, i.state])).toEqual([
      ['work', 'done'],
      ['review', 'doing'],
      ['merge', 'todo'],
    ]);
    const rolledBack = parseTaskSteps({
      id: 't-rb',
      pm: 'pm-a',
      title: 'Fix review comments',
      status: 'in_progress',
      plan: '[x] 实现核心功能; [>] 独立代码审查; [ ] 合入 main',
    });
    expect(rolledBack.steps[0].state).toBe('doing');
    expect(rolledBack.steps[1].state).toBe('todo');
    expect(
      isPostGateTask({
        id: 't-pg',
        pm: 'pm-a',
        title: 'Post',
        status: 'in_progress',
        landed: true,
        plan: '[x] 实现; [x] 合入 main; [>] 装到本机',
      }),
    ).toBe(true);

    const deps = parseTaskDeps(
      { id: 't2', pm: 'pm-a', title: 'Next', status: 'proposed', depends_on: ['t1'] },
      [{ id: 't1', pm: 'pm-a', title: 'Base', status: 'merged' }],
    );
    expect(deps?.allMet).toBe(true);
    expect(deps?.ready).toBe(true);

    // Normalize helpers & UI shortcut formatting
    expect(parsePaneAddress('hc:dev/t4')).toBe('dev/t4');
    expect(splitMachineAddress('hc:dev/t4')).toEqual({ machine: 'dev', pane: 't4' });
    expect(termStatusWord({ state: 'working' })).toBe('working');
    expect(normalizeHcTerminal({ id: 'hc:t1', status: 'idle', alive: true })?.address).toBe('t1');
    expect(normalizeHcList({ terminals: [{ id: 't1' }, null] })).toHaveLength(1);
    expect(CONTRACT_VERSION).toBe(1);
    expect(normalizeWorktreesPath('/wt')).toBe('/wt');
    expect(normalizePmRecord({ name: 'pm-a', worktrees: null, helpers: 'bad' })?.helpers).toEqual([]);
    expect(normalizeStatePayload({ pms: [], tasks: null }).tasks).toEqual([]);
    expect(stateClockOffsetMs(null)).toBe(0);
    expect(
      parseRemoteStatesEnvelope(
        JSON.stringify({ contract_version: 1, at: 5000, states: { box: { pms: [], tasks: [], events: [] } } }),
        { nowMs: 6000, maxAgeMs: 60_000 },
      ),
    ).toHaveProperty('box');
    expect(formatShortcut('cmd-shift-e', 'macos')).toBe('⇧⌘E');
  });

  it('keeps tokens.generated.css strictly in sync with palettes, tonalSurfaces, STATUS_META, and scales', () => {
    const check = checkTokensCss();
    expect(check.ok).toBe(true);
    expect(check.reason).toBeNull();

    const css = generateTokensCss();
    const themeCss = fs.readFileSync(path.resolve(process.cwd(), 'src/styles/theme.css'), 'utf8');
    expect(themeCss.startsWith("@import './tokens.generated.css';")).toBe(true);

    // Verify scale & theme-invariant tokens
    expect(css).toContain(`--radius-card: ${RADIUS.card}px;`);
    expect(css).toContain('--radius-sheet: 20px;');
    expect(css).toContain('--on-emphasis: #ffffff;');
    expect(css).toContain('--qr-bg: #ffffff;');
    expect(css).toContain('--lightbox-backdrop: #0a0b0e;');
    expect(css).toContain(`--space-lg: ${SPACE.lg}px;`);
    expect(css).toContain(`--font-size-base: ${FONT_SIZE.base}px;`);
    expect(css).toContain(`--line-height-normal: ${LINE_HEIGHT.normal}px;`);
    expect(css).toContain(`--motion-normal: ${MOTION.normalMs}ms;`);
    expect(css).toContain(`--duration-craft: ${MOTION.normalMs}ms;`);

    // Verify all 4 themes emit base palette + elevation/scrim + tonalSurfaces + STATUS_META variables
    for (const theme of THEME_NAMES) {
      const palette = THEME_PALETTES[theme];
      const tonal = tonalSurfaces(palette);
      expect(css).toContain(`[data-theme="${theme}"]`);
      expect(css).toContain(`--canvas: ${palette.canvas};`);
      expect(css).toContain(`--accent: ${palette.accent};`);
      expect(css).toContain('--scrim:');
      expect(css).toContain('--shadow-sheet:');
      expect(css).toContain(`--tonal-pod: ${tonal.pod};`);
      expect(css).toContain(`--tonal-group-bg: ${tonal.tonalGroupBg};`);
      expect(css).toContain(`--status-blocked-fg: ${resolveStatusColor('blocked', palette)};`);
    }
  });

  it('verifies vendored src/shared manifest consistency, CRLF tolerance, and drift detection', () => {
    const offlineReport = checkSharedSync({ offline: true });
    expect(offlineReport.ok).toBe(true);
    expect(offlineReport.matched_count).toBe(MANAGED_FILES.length);
    expect(offlineReport.extra).toEqual([]);

    // Copy src/shared into an isolated temp repo root to test Windows CRLF tolerance & tamper detection
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-shared-check-'));
    try {
      const srcShared = path.resolve(process.cwd(), 'src/shared');
      const dstShared = path.join(tmpRoot, 'src/shared');
      fs.cpSync(srcShared, dstShared, { recursive: true });

      // 1. Converting LF -> CRLF (Windows core.autocrlf) must still pass --check!
      const surfacesPath = path.join(dstShared, 'tokens/surfaces.js');
      const original = fs.readFileSync(surfacesPath, 'utf8');
      fs.writeFileSync(surfacesPath, original.replace(/\n/g, '\r\n'), 'utf8');
      expect(checkSharedSync({ repoRoot: tmpRoot, offline: true }).ok).toBe(true);

      // 2. Editing a vendored file body must immediately fail --check
      fs.writeFileSync(surfacesPath, `${original}\n// tampered\n`, 'utf8');
      const tampered = checkSharedSync({ repoRoot: tmpRoot, offline: true });
      expect(tampered.ok).toBe(false);
      expect(tampered.local_drifted.some((d: { path: string }) => d.path === 'src/shared/tokens/surfaces.js')).toBe(
        true,
      );

      // 3. Restoring file and dropping an unmanaged extra file must fail --check
      fs.writeFileSync(surfacesPath, original, 'utf8');
      const strayPath = path.join(dstShared, 'stray.js');
      fs.writeFileSync(strayPath, 'export const x = 1;\n', 'utf8');
      const withExtra = checkSharedSync({ repoRoot: tmpRoot, offline: true });
      expect(withExtra.ok).toBe(false);
      expect(withExtra.extra).toContain('src/shared/stray.js');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
