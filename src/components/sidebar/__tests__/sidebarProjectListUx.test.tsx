// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { HcMachine, HcTerminal, PmStatePayload } from '../../../bridge/types';
import {
  allPmRows,
  compareProjectRowsStable,
  formatAttentionTooltip,
  formatMachineTag,
  groupProjectRows,
  groupProjectRowsByMachine,
  hasRemoteProjectMachines,
  LOCAL_PROJECT_MACHINE_KEY,
  mergeMachineStates,
  pmLiveStatus,
  PROJECT_GROUP_MODE_STORAGE_KEY,
  PROJECT_MACHINE_COLLAPSED_STORAGE_KEY,
  projectRowGroup,
  readCollapsedMachineGroups,
  readProjectListGroupMode,
  readSidePanelTabs,
  splitArchived,
  t,
  writeCollapsedMachineGroups,
  writeProjectListGroupMode,
} from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { projectsSnapshotScope } from '../../../state/projectsSnapshotCache';
import { readProjectTags, saveProjectTags } from '../../../domain/projectTags';
import { MobileHomeView } from '../../mobile/MobileHomeView';
import { Sidebar } from '../Sidebar';

async function flushMicrotasks(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('sidebar & mobile project list UX — stable order, grouping, attention, host tags', () => {
  describe('domain: deterministic stable sorting & status grouping', () => {
    it('keeps project order completely stable across working/done/idle flips, token changes, and heartbeats', () => {
      const makeState = (opts: {
        aStatus: string;
        bStatus: string;
        cStatus: string;
        aTokens: number;
        bUpdated: string;
      }): PmStatePayload => ({
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          {
            name: 'pm-project-c',
            project: 'project-c',
            slug: 'project-c',
            repo: '/repos/project-c',
            terminal: 't3',
            status: opts.cStatus,
            context_tokens: 10_000,
            updated: '2026-12-05 00:01:00',
          },
          {
            name: 'pm-project-a',
            project: 'project-a',
            slug: 'project-a',
            repo: '/repos/project-a',
            terminal: 't1',
            status: opts.aStatus,
            context_tokens: opts.aTokens,
            updated: '2026-12-05 00:02:00',
          },
          {
            name: 'pm-project-b',
            project: 'project-b',
            slug: 'project-b',
            repo: '/repos/project-b',
            terminal: 't2',
            status: opts.bStatus,
            context_tokens: 95_000,
            updated: opts.bUpdated,
          },
        ],
        tasks: [],
        events: [],
      });

      const makeTerms = (aState: string, bState: string, cState: string): HcTerminal[] => [
        { address: 't1', labels: { pm: 'project-a' }, argv: ['claude'], cwd: '/repos/project-a', state: 'live', status: { state: aState }, created_ms: 1000 },
        { address: 't2', labels: { pm: 'project-b' }, argv: ['claude'], cwd: '/repos/project-b', state: 'live', status: { state: bState }, created_ms: 2000 },
        { address: 't3', labels: { pm: 'project-c' }, argv: ['claude'], cwd: '/repos/project-c', state: 'live', status: { state: cState }, created_ms: 3000 },
      ];

      const snap1 = allPmRows(
        makeState({ aStatus: 'idle', bStatus: 'done', cStatus: 'working', aTokens: 20_000, bUpdated: '2026-12-05 00:01:00' }),
        makeTerms('idle', 'done', 'working'),
      );
      const snap2 = allPmRows(
        makeState({ aStatus: 'working', bStatus: 'idle', cStatus: 'done', aTokens: 215_000, bUpdated: '2026-12-05 00:09:00' }),
        makeTerms('working', 'idle', 'done'),
      );
      const snap3 = allPmRows(
        makeState({ aStatus: 'done', bStatus: 'working', cStatus: 'idle', aTokens: 5_000, bUpdated: '2026-12-05 00:15:00' }),
        makeTerms('done', 'working', 'idle'),
      );

      expect(snap1.map((r) => r.key)).toEqual(['pm-project-a', 'pm-project-b', 'pm-project-c']);
      expect(snap2.map((r) => r.key)).toEqual(['pm-project-a', 'pm-project-b', 'pm-project-c']);
      expect(snap3.map((r) => r.key)).toEqual(['pm-project-a', 'pm-project-b', 'pm-project-c']);

      expect(groupProjectRows(snap1).online.map((r) => r.key)).toEqual(['pm-project-a', 'pm-project-b', 'pm-project-c']);
      expect(groupProjectRows(snap2).online.map((r) => r.key)).toEqual(['pm-project-a', 'pm-project-b', 'pm-project-c']);
      expect(groupProjectRows(snap3).online.map((r) => r.key)).toEqual(['pm-project-a', 'pm-project-b', 'pm-project-c']);
    });

    it('uses natural numeric + case-insensitive canonical tie-breaking across machines', () => {
      const rows = [
        { key: 'remote-a/pm-proj-10', label: 'proj-10', machine: 'remote-a' },
        { key: 'pm-proj-2', label: 'proj-2', machine: '' },
        { key: 'remote-a/pm-proj-2', label: 'proj-2', machine: 'remote-a' },
        { key: 'pm-alpha', label: 'Alpha', machine: '' },
      ];
      rows.sort(compareProjectRowsStable);
      expect(rows.map((r) => r.key)).toEqual([
        'pm-alpha',
        'pm-proj-2',
        'remote-a/pm-proj-2',
        'remote-a/pm-proj-10',
      ]);
    });
  });

  describe('domain: per-project attention aggregation & deduplication', () => {
    it('aggregates only genuine PM blocked, unanswered blocked tasks, and live blocked active agents without counting review tasks', () => {
      const local: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          {
            name: 'pm-project-a',
            project: 'project-a',
            slug: 'project-a',
            repo: '/repos/project-a',
            terminal: 't1',
            status: 'done',
            waiting: 0,
            working: 2,
            helpers: [{ name: 'triage-h', terminal: 't1h', status: 'running' }],
          },
          {
            name: 'pm-project-b',
            project: 'project-b',
            slug: 'project-b',
            repo: '/repos/project-b',
            terminal: 't2',
            status: 'blocked',
            waiting: 1,
          },
          {
            name: 'pm-project-c',
            project: 'project-c',
            slug: 'project-c',
            repo: '/repos/project-c',
            terminal: 't3',
            status: 'done',
            waiting: 0,
          },
          {
            name: 'pm-project-d',
            project: 'project-d',
            slug: 'project-d',
            repo: '/repos/project-d',
            terminal: '',
            status: 'offline',
            waiting: 1,
          },
          {
            name: 'pm-project-e',
            project: 'project-e',
            slug: 'project-e',
            repo: '/repos/project-e',
            terminal: '',
            status: 'offline',
            waiting: 0,
          },
        ],
        tasks: [
          // project-a: two in_progress tasks whose live terminals are blocked + 1 closed task (ignored)
          { id: 'a-1', pm: 'pm-project-a', title: 'Worker blocked 1', status: 'in_progress', pane: 'hc:t1a' },
          { id: 'a-2', pm: 'pm-project-a', title: 'Worker blocked 2', status: 'in_progress', pane: 'hc:t1b' },
          { id: 'a-done', pm: 'pm-project-a', title: 'Old done task', status: 'done', pane: 'hc:t1old' },
          // project-b: task is BOTH blocked in ledger AND its live terminal is blocked -> must count as 1, not 2!
          { id: 'b-1', pm: 'pm-project-b', title: 'Blocked ledger + live', status: 'blocked', pane: 'hc:t2a' },
          // project-c: worker->PM review tasks (no blocked terminal) MUST NOT trigger attention!
          { id: 'c-1', pm: 'pm-project-c', title: 'Awaiting PM review', status: 'review', pane: 'hc:t3a' },
          { id: 'c-2', pm: 'pm-project-c', title: 'Auto reviewing now', status: 'in_progress', pane: 'hc:t3b' },
          { id: 'c-2-rev', pm: 'pm-project-c', title: 'Review child', status: 'in_progress', review_of: 'c-2', pane: 'hc:t3r' },
          // project-d: offline PM with 1 blocked task -> must count as 1 (no phantom pmBlocked)
          { id: 'd-1', pm: 'pm-project-d', title: 'Offline PM waiting task', status: 'blocked' },
        ],
        events: [],
      };

      const terminals: HcTerminal[] = [
        { address: 't1', labels: { pm: 'project-a' }, argv: ['claude'], cwd: '/repos/project-a', state: 'live', status: { state: 'done' }, created_ms: 1 },
        { address: 't1a', labels: { task: 'a-1' }, argv: ['agy'], cwd: '/repos/project-a', state: 'live', status: { state: 'blocked', kind: 'permission' }, created_ms: 2 },
        { address: 't1b', labels: { task: 'a-2' }, argv: ['agy'], cwd: '/repos/project-a', state: 'live', status: { state: 'blocked', kind: 'question' }, created_ms: 3 },
        { address: 't1h', labels: {}, parent: 't1', argv: ['agy'], cwd: '/repos/project-a', state: 'live', status: { state: 'blocked' }, created_ms: 4 },
        { address: 't1old', labels: { task: 'a-done' }, argv: ['agy'], cwd: '/repos/project-a', state: 'live', status: { state: 'blocked' }, created_ms: 5 },
        { address: 't2', labels: { pm: 'project-b' }, argv: ['claude'], cwd: '/repos/project-b', state: 'live', status: { state: 'blocked', kind: 'auth' }, created_ms: 6 },
        { address: 't2a', labels: { task: 'b-1' }, argv: ['agy'], cwd: '/repos/project-b', state: 'live', status: { state: 'blocked' }, created_ms: 7 },
        { address: 't3', labels: { pm: 'project-c' }, argv: ['claude'], cwd: '/repos/project-c', state: 'live', status: { state: 'done' }, created_ms: 8 },
        { address: 't3a', labels: { task: 'c-1' }, argv: ['agy'], cwd: '/repos/project-c', state: 'live', status: { state: 'done' }, created_ms: 9 },
        { address: 't3r', labels: { task: 'c-2-rev' }, argv: ['codex'], cwd: '/repos/project-c', state: 'live', status: { state: 'working' }, created_ms: 10 },
      ];

      const merged = mergeMachineStates(local, {});
      const rows = allPmRows(merged, terminals);
      const byKey = new Map(rows.map((r) => [r.key, r]));

      // project-a: 2 blocked live task terminals + 1 blocked helper = 3 (closed task ignored)
      expect(byKey.get('pm-project-a')?.attention).toEqual({
        total: 3,
        pmBlocked: false,
        blockedTasks: 0,
        blockedAgents: 3,
        firstThreadId: 'a-1',
      });
      expect(formatAttentionTooltip(byKey.get('pm-project-a')?.attention, 'zh')).toBe('3 个运行中代理等你');

      // project-b: PM blocked (1) + task b-1 (1, deduplicated with terminal t2a) = 2
      expect(byKey.get('pm-project-b')?.attention).toEqual({
        total: 2,
        pmBlocked: true,
        blockedTasks: 1,
        blockedAgents: 0,
        firstThreadId: 'b-1',
      });

      // project-c: review tasks are internal worker->PM handoff -> total MUST be 0 (stays online!)
      expect(byKey.get('pm-project-c')?.review).toBe(2);
      expect(byKey.get('pm-project-c')?.attention).toEqual({
        total: 0,
        pmBlocked: false,
        blockedTasks: 0,
        blockedAgents: 0,
        firstThreadId: null,
      });

      // project-d: offline PM + 1 blocked task = 1 (not 2!)
      expect(byKey.get('pm-project-d')?.attention).toEqual({
        total: 1,
        pmBlocked: false,
        blockedTasks: 1,
        blockedAgents: 0,
        firstThreadId: 'd-1',
      });

      const groups = groupProjectRows(splitArchived(rows).active);
      expect(groups.attention.map((r) => r.key)).toEqual([
        'pm-project-a',
        'pm-project-b',
        'pm-project-d',
      ]);
      expect(groups.online.map((r) => r.key)).toEqual(['pm-project-c']);
      expect(groups.inactive.map((r) => r.key)).toEqual(['pm-project-e']);
    });

    it('never triggers 等你 for review tasks (live done/idle or closed/offline), ended helpers, finished reviewers, or retired/archived zombie terminals', () => {
      const state: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          {
            name: 'pm-project-r',
            project: 'project-r',
            slug: 'project-r',
            repo: '/repos/project-r',
            terminal: 't1',
            status: 'done',
            waiting: 0,
            counts: { working: 1, waiting: 0, review: 6, proposed: 0, merged_today: 0 },
            helpers: [
              // Ended helper whose zombie terminal is still blocked in hc
              { name: 'old-helper', terminal: 't1-ended-h', status: 'blocked', ended: '2026-12-04 05:04:21' },
              // Stale non-ended helper record whose terminal is already gone from live snapshot
              { name: 'gone-helper', terminal: 't1-gone-h', status: 'blocked', live_state: 'blocked', offline: false },
            ],
            archived_tasks: [
              { id: 'r-arch', title: 'Archived task', status: 'merged', archived_at: '2026-12-03' },
            ],
          },
          {
            name: 'pm-project-r-blocked-rev',
            project: 'project-r-blocked-rev',
            slug: 'project-r-blocked-rev',
            repo: '/repos/project-r-blocked-rev',
            terminal: 't2',
            status: 'done',
            waiting: 0,
          },
        ],
        tasks: [
          // Multiple review tasks (closed/offline and live done) — none waiting on human user
          { id: 'r-1', pm: 'pm-project-r', title: 'Review task 1', status: 'review', pane: 'hc:t9', offline: true, closed: true },
          { id: 'r-2', pm: 'pm-project-r', title: 'Review task 2', status: 'review', pane: 'hc:t10' },
          // Open task whose folded review child ALREADY finished (`done`), with lingering blocked reviewer terminal
          { id: 'r-3', pm: 'pm-project-r', title: 'Addressing review', status: 'in_progress', pane: 'hc:t11' },
          { id: 'r-3-rev', pm: 'pm-project-r', title: 'Finished review', status: 'done', review_of: 'r-3', pane: 'hc:t11-rev' },
          // Review task whose LIVE reviewer terminal IS genuinely blocked on a confirmation prompt
          { id: 'rb-1', pm: 'pm-project-r-blocked-rev', title: 'Review with blocked reviewer', status: 'in_progress', pane: 'hc:t20' },
          { id: 'rb-1-rev', pm: 'pm-project-r-blocked-rev', title: 'Blocked reviewer', status: 'in_progress', review_of: 'rb-1', pane: 'hc:t20-rev' },
        ],
        retired_parts: [
          { id: 'r-ret', pm: 'pm-project-r', title: 'Retired task', status: 'done', pane: 'hc:t1-ret' },
        ],
        events: [],
      };
      const terms: HcTerminal[] = [
        { address: 't1', labels: { pm: 'project-r' }, argv: ['claude'], cwd: '/repos/project-r', state: 'live', status: { state: 'done' }, created_ms: 1 },
        { address: 't10', labels: { task: 'r-2' }, argv: ['agy'], cwd: '/repos/project-r', state: 'live', status: { state: 'done' }, created_ms: 2 },
        { address: 't11', labels: { task: 'r-3' }, argv: ['agy'], cwd: '/repos/project-r', state: 'live', status: { state: 'working' }, created_ms: 3 },
        // Zombie blocked terminals that MUST be ignored:
        { address: 't11-rev', labels: { task: 'r-3-rev' }, parent: 't1', argv: ['codex'], cwd: '/repos/project-r', state: 'live', status: { state: 'blocked' }, created_ms: 4 },
        { address: 't1-ended-h', labels: {}, parent: 't1', argv: ['agy'], cwd: '/repos/project-r', state: 'live', status: { state: 'blocked' }, created_ms: 5 },
        { address: 't1-ret', labels: { task: 'r-ret' }, parent: 't1', argv: ['agy'], cwd: '/repos/project-r', state: 'live', status: { state: 'blocked' }, created_ms: 6 },
        { address: 't1-arch', labels: { task: 'r-arch' }, parent: 't1', argv: ['agy'], cwd: '/repos/project-r', state: 'live', status: { state: 'blocked' }, created_ms: 7 },
        // Project with genuinely blocked live reviewer:
        { address: 't2', labels: { pm: 'project-r-blocked-rev' }, argv: ['claude'], cwd: '/repos/project-r-blocked-rev', state: 'live', status: { state: 'done' }, created_ms: 8 },
        { address: 't20', labels: { task: 'rb-1' }, argv: ['agy'], cwd: '/repos/project-r-blocked-rev', state: 'live', status: { state: 'done' }, created_ms: 9 },
        { address: 't20-rev', labels: { task: 'rb-1-rev' }, parent: 't2', argv: ['codex'], cwd: '/repos/project-r-blocked-rev', state: 'live', status: { state: 'blocked', kind: 'permission' }, created_ms: 10 },
      ];

      const rows = allPmRows(mergeMachineStates(state, {}), terms);
      const byKey = new Map(rows.map((r) => [r.key, r]));

      expect(byKey.get('pm-project-r')?.review).toBe(6);
      expect(byKey.get('pm-project-r')?.attention).toEqual({
        total: 0,
        pmBlocked: false,
        blockedTasks: 0,
        blockedAgents: 0,
        firstThreadId: null,
      });

      // Live blocked reviewer DOES surface as blockedAgents=1 (matching Agents list)
      expect(byKey.get('pm-project-r-blocked-rev')?.attention).toEqual({
        total: 1,
        pmBlocked: false,
        blockedTasks: 0,
        blockedAgents: 1,
        firstThreadId: 'rb-1',
      });

      const groups = groupProjectRows(rows);
      expect(groups.attention.map((r) => r.key)).toEqual(['pm-project-r-blocked-rev']);
      expect(groups.online.map((r) => r.key)).toEqual(['pm-project-r']);
    });

    it('strictly classifies offline, stopped, exited, and unknown projects into inactive even with stale ledger working counts', () => {
      const state: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          // Offline PM with stale ledger working=3 (must NOT leak into online!)
          { name: 'pm-project-off-stale', project: 'project-off-stale', slug: 'project-off-stale', repo: '/repos/off-stale', terminal: '', status: 'offline', working: 3, waiting: 0 },
          // Stopped PM (must resolve to offline even when terminals snapshot is empty!)
          { name: 'pm-project-stopped', project: 'project-stopped', slug: 'project-stopped', repo: '/repos/stopped', terminal: '', status: 'stopped', working: 1, waiting: 0 },
          // PM whose recorded terminal explicitly exited (`state: 'finished'`) despite stale ledger status='idle'
          { name: 'pm-project-finished', project: 'project-finished', slug: 'project-finished', repo: '/repos/finished', terminal: 't-dead', status: 'idle', working: 2, waiting: 0 },
          // Online idle PM (live terminal) — genuinely belongs in online
          { name: 'pm-project-live-idle', project: 'project-live-idle', slug: 'project-live-idle', repo: '/repos/live-idle', terminal: 't-live', status: 'idle', working: 0, waiting: 0 },
        ],
        tasks: [
          { id: 'stale-1', pm: 'pm-project-off-stale', title: 'Stale in_progress', status: 'in_progress' },
        ],
        events: [],
      };
      const terms: HcTerminal[] = [
        { address: 't-dead', labels: { pm: 'project-finished' }, argv: ['claude'], cwd: '/repos/finished', state: 'finished', status: { state: 'idle' }, created_ms: 1 },
        { address: 't-live', labels: { pm: 'project-live-idle' }, argv: ['claude'], cwd: '/repos/live-idle', state: 'live', status: { state: 'idle' }, created_ms: 2 },
      ];

      // Even with empty terminals list, status='stopped' must resolve to offline, never idle
      expect(pmLiveStatus(state.pms[1], [])).toBe('offline');

      const rows = allPmRows(mergeMachineStates(state, {}), terms);
      const byKey = new Map(rows.map((r) => [r.key, r]));

      expect(byKey.get('pm-project-off-stale')?.status).toBe('offline');
      expect(byKey.get('pm-project-stopped')?.status).toBe('offline');
      expect(byKey.get('pm-project-finished')?.status).toBe('offline');
      expect(byKey.get('pm-project-live-idle')?.status).toBe('idle');

      // Also verify unknown status with stale working/activeAgents stays inactive
      expect(
        projectRowGroup({
          ...byKey.get('pm-project-off-stale')!,
          status: 'unknown',
          working: 4,
          activeAgents: 1,
        }),
      ).toBe('inactive');

      const groups = groupProjectRows(rows);
      expect(groups.attention).toHaveLength(0);
      expect(groups.online.map((r) => r.key)).toEqual(['pm-project-live-idle']);
      expect(groups.inactive.map((r) => r.key)).toEqual([
        'pm-project-finished',
        'pm-project-off-stale',
        'pm-project-stopped',
      ]);
    });

    it('aggregates cross-machine --on workers and unregistered PM child terminals in blocked state', () => {
      const local: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          {
            name: 'pm-project-local',
            project: 'project-local',
            slug: 'project-local',
            repo: '/repos/project-local',
            terminal: 't1',
            status: 'done',
            waiting: 0,
          },
        ],
        tasks: [
          {
            id: 'local-cross-1',
            pm: 'pm-project-local',
            title: 'Dispatched via --on remote-a',
            status: 'in_progress',
            pane: 'hc:remote-a/t7',
          },
        ],
        events: [],
      };

      const terminals: HcTerminal[] = [
        // Local PM + cross-machine worker dispatched via --on remote-a
        { address: 't1', labels: { pm: 'project-local' }, argv: ['claude'], cwd: '/repos/project-local', state: 'live', status: { state: 'done' }, created_ms: 1 },
        { address: 'remote-a/t7', labels: { task: 'local-cross-1' }, argv: ['agy'], cwd: '/srv/project-local', state: 'live', status: { state: 'blocked', kind: 'permission' }, created_ms: 2 },
        // Unregistered remote PM whose remote ledger hasn't arrived yet + blocked child terminal via parent
        { address: 'remote-b/t10', labels: { pm: 'unreg-remote' }, argv: ['claude'], cwd: '/srv/unreg', state: 'live', status: { state: 'idle' }, created_ms: 3 },
        { address: 'remote-b/t11', labels: {}, parent: 'remote-b/t10', argv: ['agy'], cwd: '/srv/unreg', state: 'live', status: { state: 'blocked', kind: 'question' }, created_ms: 4 },
      ];

      const rows = allPmRows(mergeMachineStates(local, {}), terminals);
      const byKey = new Map(rows.map((r) => [r.key, r]));

      expect(byKey.get('pm-project-local')?.attention).toMatchObject({
        total: 1,
        pmBlocked: false,
        blockedAgents: 1,
        firstThreadId: 'local-cross-1',
      });
      expect(byKey.get('terminal:remote-b/t10')?.attention).toMatchObject({
        total: 1,
        pmBlocked: false,
        blockedAgents: 1,
      });

      const groups = groupProjectRows(rows);
      expect(groups.attention.map((r) => r.key)).toEqual([
        'pm-project-local',
        'terminal:remote-b/t10',
      ]);
    });

    it('excludes paused tasks and >24h rolled-out task terminals while still counting genuine non-task blocked child terminals/helpers', () => {
      const state: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          {
            name: 'pm-project-stale',
            project: 'project-stale',
            slug: 'project-stale',
            repo: '/repos/project-stale',
            terminal: 't-pm-1',
            status: 'working',
            waiting: 0,
            helpers: [
              // Running helper attached to a paused task via for_task — must NOT trigger attention
              { name: 'paused-pm-helper', terminal: 't-paused-pm-h', for_task: 'task-paused-1', status: 'running' },
            ],
          },
          {
            name: 'pm-project-adhoc',
            project: 'project-adhoc',
            slug: 'project-adhoc',
            repo: '/repos/project-adhoc',
            terminal: 't-pm-2',
            status: 'done',
            waiting: 0,
          },
        ],
        tasks: [
          // Paused task with blocked live terminal carrying labels.task
          {
            id: 'task-paused-1',
            pm: 'pm-project-stale',
            title: 'Paused feature task',
            status: 'paused',
            pane: 'hc:t-paused-1',
            helpers: [{ name: 'paused-task-helper', terminal: 't-paused-tk-h', status: 'running' }],
          },
          // Paused task whose terminal has no labels.task (matched only by pane address)
          {
            id: 'task-paused-2',
            pm: 'pm-project-stale',
            title: 'Paused task without label',
            status: 'paused',
            pane: 'hc:t-paused-2',
          },
          // Open task whose folded reviewer is paused with a lingering blocked terminal
          {
            id: 'task-open-1',
            pm: 'pm-project-stale',
            title: 'Active task with paused reviewer',
            status: 'in_progress',
            pane: 'hc:t-open-1',
          },
          {
            id: 'task-open-1-rev',
            pm: 'pm-project-stale',
            title: 'Paused reviewer',
            status: 'paused',
            review_of: 'task-open-1',
            pane: 'hc:t-open-1-rev',
          },
          // Active task on companion project whose non-task subagent is genuinely blocked
          {
            id: 'task-live-2',
            pm: 'pm-project-adhoc',
            title: 'Active worker with blocked subagent',
            status: 'in_progress',
            pane: 'hc:t-worker-2',
          },
        ],
        events: [],
      };

      const terminals: HcTerminal[] = [
        // project-stale: PM actively working, zero genuine attention signals
        { address: 't-pm-1', labels: { pm: 'project-stale' }, argv: ['claude'], cwd: '/repos/project-stale', state: 'live', status: { state: 'working' }, created_ms: 1 },
        // Paused task terminals (must NOT count)
        { address: 't-paused-1', labels: { task: 'task-paused-1' }, parent: 't-pm-1', argv: ['agy'], cwd: '/repos/project-stale', state: 'live', status: { state: 'blocked', kind: 'permission' }, created_ms: 2 },
        { address: 't-paused-2', labels: {}, parent: 't-pm-1', argv: ['agy'], cwd: '/repos/project-stale', state: 'live', status: { state: 'blocked' }, created_ms: 3 },
        { address: 't-paused-pm-h', labels: { helper: 'paused-pm-helper', 'helper.task': 'task-paused-1' }, parent: 't-pm-1', argv: ['agy'], cwd: '/repos/project-stale', state: 'live', status: { state: 'blocked' }, created_ms: 4 },
        { address: 't-paused-tk-h', labels: { helper: 'paused-task-helper', 'helper.task': 'task-paused-1' }, parent: 't-paused-1', argv: ['agy'], cwd: '/repos/project-stale', state: 'live', status: { state: 'blocked' }, created_ms: 5 },
        // Active worker (working) + its paused reviewer (blocked -> must NOT count)
        { address: 't-open-1', labels: { task: 'task-open-1' }, parent: 't-pm-1', argv: ['agy'], cwd: '/repos/project-stale', state: 'live', status: { state: 'working' }, created_ms: 6 },
        { address: 't-open-1-rev', labels: { task: 'task-open-1-rev' }, parent: 't-pm-1', argv: ['codex'], cwd: '/repos/project-stale', state: 'live', status: { state: 'blocked' }, created_ms: 7 },
        // >24h done/merged/abandoned task terminal already rolled out of state.tasks (still carries labels.task + parent=PM)
        { address: 't-stale-done-24h', labels: { task: 'task-rolled-out-done' }, parent: 't-pm-1', argv: ['agy'], cwd: '/repos/project-stale', state: 'live', status: { state: 'blocked', kind: 'question' }, created_ms: 8 },
        // Unlabeled grandchild under the rolled-out task terminal (must NOT leak via parent chain)
        { address: 't-stale-grandchild', labels: {}, parent: 't-stale-done-24h', argv: ['agy'], cwd: '/repos/project-stale', state: 'live', status: { state: 'blocked' }, created_ms: 9 },

        // project-adhoc: 1 rolled-out stale task terminal (ignored) + 3 real non-task blocked children/helpers (counted!)
        { address: 't-pm-2', labels: { pm: 'project-adhoc' }, argv: ['claude'], cwd: '/repos/project-adhoc', state: 'live', status: { state: 'done' }, created_ms: 10 },
        { address: 't-worker-2', labels: { task: 'task-live-2' }, parent: 't-pm-2', argv: ['agy'], cwd: '/repos/project-adhoc', state: 'live', status: { state: 'working' }, created_ms: 11 },
        // Rolled-out stale task terminal on project-adhoc -> ignored
        { address: 't-stale-merged-24h', labels: { task: 'task-rolled-out-merged' }, parent: 't-pm-2', argv: ['agy'], cwd: '/repos/project-adhoc', state: 'live', status: { state: 'blocked' }, created_ms: 12 },
        // Real non-task blocked child parented under PM (no labels.task) -> counted (+1)
        { address: 't-adhoc-child', labels: {}, parent: 't-pm-2', argv: ['agy'], cwd: '/repos/project-adhoc', state: 'live', status: { state: 'blocked', kind: 'permission' }, created_ms: 13 },
        // Real non-task blocked helper parented under PM (no labels.task) -> counted (+1)
        { address: 't-adhoc-helper', labels: { helper: 'probe-1', 'helper.of': 'pm-project-adhoc' }, parent: 't-pm-2', argv: ['codex'], cwd: '/repos/project-adhoc', state: 'live', status: { state: 'blocked', kind: 'question' }, created_ms: 14 },
        // Real non-task blocked subagent parented under active open worker (no labels.task) -> counted (+1)
        { address: 't-worker-sub', labels: {}, parent: 't-worker-2', argv: ['agy'], cwd: '/repos/project-adhoc', state: 'live', status: { state: 'blocked' }, created_ms: 15 },
      ];

      const rows = allPmRows(mergeMachineStates(state, {}), terminals);
      const byKey = new Map(rows.map((r) => [r.key, r]));

      expect(byKey.get('pm-project-stale')?.status).toBe('working');
      expect(byKey.get('pm-project-stale')?.attention).toEqual({
        total: 0,
        pmBlocked: false,
        blockedTasks: 0,
        blockedAgents: 0,
        firstThreadId: null,
      });

      expect(byKey.get('pm-project-adhoc')?.attention).toEqual({
        total: 3,
        pmBlocked: false,
        blockedTasks: 0,
        blockedAgents: 3,
        firstThreadId: null,
      });

      const groups = groupProjectRows(rows);
      expect(groups.attention.map((r) => r.key)).toEqual(['pm-project-adhoc']);
      expect(groups.online.map((r) => r.key)).toEqual(['pm-project-stale']);
    });
  });

  describe('domain: compact host tag formatting', () => {
    it('prefers machine hostname/target aliases over raw IPv4 and shortens IP-only hosts without collisions', () => {
      const machines: HcMachine[] = [
        { name: '10.20.30.40', target: 'dev@10.20.30.40', id: 'm1', host: 'host-a.local', version: '0.4', state: 'connected' },
        { name: '10.20.30.50', target: 'dev@remote-b.ts.net', id: 'm2', host: '10.20.30.50', version: '0.4', state: 'connected' },
        { name: '10.20.30.88', target: 'dev@10.20.30.88', id: 'm3', host: '10.20.30.88', version: '0.4', state: 'connected' },
        { name: 'remote-a', target: 'dev@remote-a', id: 'm4', host: 'remote-a.local', version: '0.4', state: 'connected' },
      ];

      expect(formatMachineTag('10.20.30.40', machines)).toEqual({
        label: 'host-a',
        full: 'host-a (10.20.30.40)',
      });
      expect(formatMachineTag('10.20.30.50', machines)).toEqual({
        label: 'remote-b',
        full: 'remote-b (10.20.30.50)',
      });
      expect(formatMachineTag('10.20.30.88', machines)).toEqual({
        label: '.88',
        full: '10.20.30.88',
      });
      expect(formatMachineTag('remote-a', machines)).toEqual({
        label: 'remote-a',
        full: 'remote-a (remote-a.local)',
      });

      // When two IP-only machines share the same last octet, show third.fourth octet
      expect(formatMachineTag('10.20.30.88', machines, ['10.20.30.88', '10.20.31.88'])).toEqual({
        label: '30.88',
        full: '10.20.30.88',
      });
    });
  });

  describe('UI: Desktop Sidebar and Mobile Home integration', () => {
    let container: HTMLDivElement;
    let root: Root;

    const machines: HcMachine[] = [
      { name: '10.20.30.40', target: 'dev@10.20.30.40', id: 'm1', host: 'host-a.local', version: '0.4', state: 'connected' },
      { name: 'remote-a', target: 'dev@remote-a', id: 'm2', host: 'remote-a', version: '0.4', state: 'connected' },
    ];

    const localState: PmStatePayload = {
      home: '/tmp/ledger',
      lang: 'zh',
      pms: [
        { name: 'pm-project-delta', project: 'project-delta', slug: 'project-delta', repo: '/repos/project-delta', terminal: 't1', status: 'done' },
        { name: 'pm-project-beta', project: 'project-beta', slug: 'project-beta', repo: '/repos/project-beta', terminal: 't2', status: 'idle' },
        { name: 'pm-project-sleep', project: 'project-sleep', slug: 'project-sleep', repo: '/repos/project-sleep', terminal: '', status: 'offline' },
      ],
      tasks: [],
      events: [],
    };

    const remoteStates: Record<string, PmStatePayload> = {
      '10.20.30.40': {
        home: '/home/dev/.dudu',
        lang: 'zh',
        pms: [
          { name: 'pm-project-alpha', project: 'project-alpha', slug: 'project-alpha', repo: '/srv/project-alpha', terminal: 't201', status: 'done', waiting: 0, working: 2 },
        ],
        tasks: [
          { id: 'alpha-1', number: 1, pm: 'pm-project-alpha', title: 'Worker 1 needs confirm', status: 'in_progress', pane: 'hc:t501' },
          { id: 'alpha-2', number: 2, pm: 'pm-project-alpha', title: 'Worker 2 needs confirm', status: 'in_progress', pane: 'hc:t502' },
        ],
        events: [],
      },
    };

    const makeTerms = (betaState = 'idle', deltaState = 'done'): HcTerminal[] => [
      { address: 't1', labels: { pm: 'project-delta' }, argv: ['claude'], cwd: '/repos/project-delta', state: 'live', status: { state: deltaState }, created_ms: 10 },
      { address: 't2', labels: { pm: 'project-beta' }, argv: ['claude'], cwd: '/repos/project-beta', state: 'live', status: { state: betaState }, created_ms: 20 },
      { address: '10.20.30.40/t201', labels: { pm: 'project-alpha' }, argv: ['claude'], cwd: '/srv/project-alpha', state: 'live', status: { state: 'done' }, created_ms: 30 },
      { address: '10.20.30.40/t501', labels: { task: 'alpha-1' }, argv: ['agy'], cwd: '/srv/project-alpha', state: 'live', status: { state: 'blocked' }, created_ms: 40 },
      { address: '10.20.30.40/t502', labels: { task: 'alpha-2' }, argv: ['agy'], cwd: '/srv/project-alpha', state: 'live', status: { state: 'blocked' }, created_ms: 50 },
    ];

    beforeEach(() => {
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      const storage = new Map<string, string>();
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storage.set(key, value);
        },
        removeItem: (key: string) => {
          storage.delete(key);
        },
      });
      container = document.createElement('div');
      document.body.appendChild(container);
    });

    afterEach(async () => {
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
      container.remove();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it('renders desktop Sidebar with status groups, compact host alias, aggregated 等你 pill, collapsible offline fold, and zero flicker on working/idle flips', async () => {
      let hcListener: ((payload: { method: string; params?: Record<string, unknown> | null }) => void) | null = null;
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(localState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(remoteStates);
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: makeTerms('idle', 'done'), machines });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
        hcListener = cb as typeof hcListener;
        return () => {
          hcListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <Sidebar />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // 1. Attention group surfaces project-alpha with aggregated 等你 2 + compact host alias host-a (NOT raw IP)
      const attnGroup = container.querySelector('[data-testid="sidebar-project-group-attention"]');
      expect(attnGroup).toBeTruthy();
      expect(
        attnGroup?.querySelector('[data-testid="sidebar-pm-attention-10.20.30.40/pm-project-alpha"]')?.textContent,
      ).toBe('等你 2');
      expect(
        attnGroup?.querySelector('[data-testid="sidebar-machine-tag-10.20.30.40/pm-project-alpha"]')?.textContent,
      ).toBe('host-a');

      // 2. Online group keeps deterministic canonical order: project-beta before project-delta
      const onlineGroup = '[data-testid="sidebar-project-group-online"]';
      const onlineOrder = () =>
        Array.from(container.querySelectorAll(`${onlineGroup} .dudu-pm-row`)).map((el) =>
          el.getAttribute('data-testid'),
        );
      const betaStatus = () =>
        container.querySelector('[data-testid="sidebar-pm-row-pm-project-beta"]')?.getAttribute('title')?.split('\n')[1];
      expect(betaStatus()).toBe(t('zh', 'idle'));
      expect(onlineOrder()).toEqual([
        'sidebar-pm-row-pm-project-beta',
        'sidebar-pm-row-pm-project-delta',
      ]);

      // 3. Offline group is collapsed by default when attention/online exist, and expands on click
      expect(container.querySelector('[data-testid="sidebar-pm-row-pm-project-sleep"]')).toBeNull();
      const inactiveToggle = container.querySelector(
        '[data-testid="sidebar-inactive-toggle"]',
      ) as HTMLButtonElement;
      expect(inactiveToggle).toBeTruthy();
      expect(inactiveToggle.textContent).toContain('休眠 / 离线 1');
      await act(async () => {
        inactiveToggle.click();
      });
      expect(container.querySelector('[data-testid="sidebar-pm-row-pm-project-sleep"]')).toBeTruthy();

      // 4. Live hc heartbeat flipping beta idle -> working and delta done -> idle MUST NOT reorder rows!
      await act(async () => {
        hcListener?.({
          method: 'snapshot',
          params: { terminals: makeTerms('working', 'idle'), machines },
        });
      });
      expect(betaStatus()).toBe(t('zh', 'working'));
      expect(onlineOrder()).toEqual([
        'sidebar-pm-row-pm-project-beta',
        'sidebar-pm-row-pm-project-delta',
      ]);

      await act(async () => {
        hcListener?.({
          method: 'snapshot',
          params: { terminals: makeTerms('done', 'working'), machines },
        });
      });
      expect(betaStatus()).toBe(t('zh', 'done'));
      expect(onlineOrder()).toEqual([
        'sidebar-pm-row-pm-project-beta',
        'sidebar-pm-row-pm-project-delta',
      ]);

      // 5. The badge opens the blocked thread on the correct machine.
      const attnBtn = container.querySelector(
        '[data-testid="sidebar-pm-attention-10.20.30.40/pm-project-alpha"]',
      ) as HTMLButtonElement;
      await act(async () => {
        attnBtn.click();
      });
      expect(
        container
          .querySelector('[data-testid="sidebar-pm-row-10.20.30.40/pm-project-alpha"]')
          ?.getAttribute('data-selected'),
      ).toBe('true');
      const panel = readSidePanelTabs('10.20.30.40/pm-project-alpha');
      expect(panel?.showingIndex).toBe(false);
      expect(panel?.tabs?.find((tab) => tab.key === panel.activeTabKey)).toMatchObject({
        kind: 'thread',
        id: '10.20.30.40/alpha-1',
      });
    });

    it('renders MobileHomeView with grouped sections, aggregated 等你 pill, compact host alias, and wait filter parity', async () => {
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(localState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(remoteStates);
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: makeTerms('idle', 'done'), machines });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      const onSelectProject = vi.fn();
      const onJumpToTriageQuestion = vi.fn();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <MobileHomeView
              hosts={[{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }]}
              activeHost={{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }}
              connectionStatus="connected"
              onOpenHostSwitcher={() => {}}
              onSelectProject={onSelectProject}
              onJumpToTriageQuestion={onJumpToTriageQuestion}
            />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // Attention group shows project-alpha with compact alias host-a & aggregated 等你 2 pill
      const mAttnGroup = container.querySelector('[data-testid="mobile-project-group-attention"]');
      expect(mAttnGroup).toBeTruthy();
      const mAttnBtn = mAttnGroup?.querySelector(
        '[data-testid="mobile-project-attention-10.20.30.40/pm-project-alpha"]',
      ) as HTMLButtonElement;
      expect(mAttnBtn?.textContent).toBe('等你 2');
      expect(
        mAttnGroup?.querySelector('[data-testid="mobile-machine-badge-10.20.30.40/pm-project-alpha"]')?.textContent,
      ).toBe('host-a');

      // Tapping the mobile 等你 badge jumps straight to the blocked worker thread sheet
      await act(async () => {
        mAttnBtn.click();
      });
      expect(onJumpToTriageQuestion).toHaveBeenCalledWith(
        '10.20.30.40/pm-project-alpha',
        '10.20.30.40/alpha-1',
        { openThreadSheet: true },
      );
      expect(onSelectProject).not.toHaveBeenCalled();

      // Online group preserves stable order: project-beta before project-delta
      const mOnlineGroup = container.querySelector('[data-testid="mobile-project-group-online"]');
      const mobileOnlineKeys = Array.from(
        mOnlineGroup?.querySelectorAll('[data-testid^="mobile-project-card-"]') ?? [],
      ).map((el) => el.getAttribute('data-testid'));
      expect(mobileOnlineKeys).toEqual([
        'mobile-project-card-pm-project-beta',
        'mobile-project-card-pm-project-delta',
      ]);

      // Inactive group collapsed by default, expands on tap
      expect(container.querySelector('[data-testid="mobile-project-card-pm-project-sleep"]')).toBeNull();
      const mobileInactiveToggle = container.querySelector(
        '[data-testid="mobile-inactive-toggle"]',
      ) as HTMLButtonElement;
      await act(async () => {
        mobileInactiveToggle.click();
      });
      expect(container.querySelector('[data-testid="mobile-project-card-pm-project-sleep"]')).toBeTruthy();

      // Wait filter pill includes project-alpha (from blocked live workers) and omits online/inactive projects
      const waitFilter = container.querySelector('[data-testid="inbox-filter-wait"]') as HTMLButtonElement;
      expect(waitFilter.textContent).toContain('1');
      await act(async () => {
        waitFilter.click();
      });
      expect(container.querySelector('[data-testid="mobile-project-card-10.20.30.40/pm-project-alpha"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="mobile-project-card-pm-project-beta"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-project-group-online"]')).toBeNull();
    });

    it('auto-expands the inactive group when only offline projects exist and allows manual collapse on desktop and mobile', async () => {
      const onlyOffline: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          { name: 'pm-project-sleep', project: 'project-sleep', slug: 'project-sleep', repo: '/repos/project-sleep', terminal: '', status: 'offline' },
        ],
        tasks: [],
        events: [],
      };
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(onlyOffline);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <Sidebar />
            <MobileHomeView
              hosts={[{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }]}
              activeHost={{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }}
              connectionStatus="connected"
              onOpenHostSwitcher={() => {}}
              onSelectProject={() => {}}
              onJumpToTriageQuestion={() => {}}
            />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // Empty attention/online groups are omitted; offline group auto-expands initially on both desktop and mobile
      expect(container.querySelector('[data-testid="sidebar-project-group-attention"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-project-group-online"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-pm-row-pm-project-sleep"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="mobile-project-card-pm-project-sleep"]')).toBeTruthy();

      // User can manually collapse and re-expand the all-offline group on desktop
      const desktopToggle = container.querySelector('[data-testid="sidebar-inactive-toggle"]') as HTMLButtonElement;
      await act(async () => {
        desktopToggle.click();
      });
      expect(container.querySelector('[data-testid="sidebar-pm-row-pm-project-sleep"]')).toBeNull();
      await act(async () => {
        desktopToggle.click();
      });
      expect(container.querySelector('[data-testid="sidebar-pm-row-pm-project-sleep"]')).toBeTruthy();

      // User can manually collapse and re-expand the all-offline group on mobile
      const mobileToggle = container.querySelector('[data-testid="mobile-inactive-toggle"]') as HTMLButtonElement;
      await act(async () => {
        mobileToggle.click();
      });
      expect(container.querySelector('[data-testid="mobile-project-card-pm-project-sleep"]')).toBeNull();
      await act(async () => {
        mobileToggle.click();
      });
      expect(container.querySelector('[data-testid="mobile-project-card-pm-project-sleep"]')).toBeTruthy();
    });

    it('keeps review-only projects out of 等你 and keeps offline/stopped projects with stale working counts out of 在线 on both desktop and mobile', async () => {
      const regressionState: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          // Only has worker->PM review tasks (no blocked PM/task/agent): MUST stay in online, NEVER 等你!
          {
            name: 'pm-project-review-only',
            project: 'project-review-only',
            slug: 'project-review-only',
            repo: '/repos/project-review-only',
            terminal: 't10',
            status: 'done',
            waiting: 0,
            counts: { working: 0, waiting: 0, review: 4, proposed: 0, merged_today: 0 },
          },
          // Offline PM with stale working=2 ledger tasks: MUST stay in inactive, NEVER online!
          {
            name: 'pm-project-offline-stale',
            project: 'project-offline-stale',
            slug: 'project-offline-stale',
            repo: '/repos/project-offline-stale',
            terminal: '',
            status: 'offline',
            working: 2,
            waiting: 0,
          },
          // Stopped PM with no terminal: MUST stay in inactive, NEVER online!
          {
            name: 'pm-project-stopped',
            project: 'project-stopped',
            slug: 'project-stopped',
            repo: '/repos/project-stopped',
            terminal: '',
            status: 'stopped',
            working: 1,
            waiting: 0,
          },
          // Real PM blocked on CLI prompt: MUST appear in attention and jump to project conversation
          {
            name: 'pm-project-pm-blocked',
            project: 'project-pm-blocked',
            slug: 'project-pm-blocked',
            repo: '/repos/project-pm-blocked',
            terminal: 't20',
            status: 'blocked',
            waiting: 0,
          },
        ],
        tasks: [
          { id: 'rev-1', pm: 'pm-project-review-only', title: 'PR ready for PM', status: 'review', pane: 'hc:t11' },
          { id: 'rev-2', pm: 'pm-project-review-only', title: 'Parked feature branch', status: 'review', pane: 'hc:t12', offline: true, closed: true },
          { id: 'stale-w1', pm: 'pm-project-offline-stale', title: 'Stale task', status: 'in_progress' },
        ],
        events: [],
      };
      const regressionTerms: HcTerminal[] = [
        { address: 't10', labels: { pm: 'project-review-only' }, argv: ['claude'], cwd: '/repos/project-review-only', state: 'live', status: { state: 'done' }, created_ms: 1 },
        { address: 't11', labels: { task: 'rev-1' }, argv: ['agy'], cwd: '/repos/project-review-only', state: 'live', status: { state: 'done' }, created_ms: 2 },
        { address: 't20', labels: { pm: 'project-pm-blocked' }, argv: ['claude'], cwd: '/repos/project-pm-blocked', state: 'live', status: { state: 'blocked', kind: 'permission' }, created_ms: 3 },
      ];

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(regressionState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: regressionTerms, machines: [] });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      const onSelectProject = vi.fn();
      const onJumpToTriageQuestion = vi.fn();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <Sidebar />
            <MobileHomeView
              hosts={[{ id: 'host-a', name: 'host-a', url: 'http://127.0.0.1:7341', online: true }]}
              activeHost={{ id: 'host-a', name: 'host-a', url: 'http://127.0.0.1:7341', online: true }}
              connectionStatus="connected"
              onOpenHostSwitcher={() => {}}
              onSelectProject={onSelectProject}
              onJumpToTriageQuestion={onJumpToTriageQuestion}
            />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // Desktop: only pm-project-pm-blocked in attention; review-only in online; offline & stopped in inactive (collapsed)
      const dAttn = container.querySelector('[data-testid="sidebar-project-group-attention"]');
      const dOnline = container.querySelector('[data-testid="sidebar-project-group-online"]');
      expect(dAttn?.querySelector('[data-testid="sidebar-pm-row-pm-project-pm-blocked"]')).toBeTruthy();
      expect(dAttn?.querySelector('[data-testid="sidebar-pm-attention-pm-project-pm-blocked"]')?.textContent).toBe('等你');
      expect(dAttn?.querySelector('[data-testid="sidebar-pm-row-pm-project-review-only"]')).toBeNull();
      expect(dOnline?.querySelector('[data-testid="sidebar-pm-row-pm-project-review-only"]')).toBeTruthy();
      expect(dOnline?.querySelector('[data-testid="sidebar-pm-attention-pm-project-review-only"]')).toBeNull();
      expect(dOnline?.querySelector('[data-testid="sidebar-pm-row-pm-project-offline-stale"]')).toBeNull();
      expect(dOnline?.querySelector('[data-testid="sidebar-pm-row-pm-project-stopped"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-inactive-toggle"]')?.textContent).toContain('休眠 / 离线 2');

      // Mobile: identical strict grouping and wait filter count = 1 (not counting review-only!)
      const mAttn = container.querySelector('[data-testid="mobile-project-group-attention"]');
      const mOnline = container.querySelector('[data-testid="mobile-project-group-online"]');
      expect(mAttn?.querySelector('[data-testid="mobile-project-card-pm-project-pm-blocked"]')).toBeTruthy();
      expect(mAttn?.querySelector('[data-testid="mobile-project-card-pm-project-review-only"]')).toBeNull();
      expect(mOnline?.querySelector('[data-testid="mobile-project-card-pm-project-review-only"]')).toBeTruthy();
      expect(mOnline?.querySelector('[data-testid="mobile-project-card-pm-project-offline-stale"]')).toBeNull();
      expect(mOnline?.querySelector('[data-testid="mobile-project-card-pm-project-stopped"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-inactive-toggle"]')?.textContent).toContain('休眠 / 离线 2');
      expect(container.querySelector('[data-testid="inbox-filter-wait"]')?.textContent).toContain('1');

      // Tapping mobile 等你 on PM-blocked jumps to project conversation (NOT thread sheet)
      const pmBlockedMobileBtn = mAttn?.querySelector(
        '[data-testid="mobile-project-attention-pm-project-pm-blocked"]',
      ) as HTMLButtonElement;
      await act(async () => {
        pmBlockedMobileBtn.click();
      });
      expect(onSelectProject).toHaveBeenCalledWith('pm-project-pm-blocked');
      expect(onJumpToTriageQuestion).not.toHaveBeenCalled();
    });

    it('never shows 等你 for paused tasks or >24h rolled-out task terminals while keeping real non-task blocked helpers in attention on both desktop and mobile', async () => {
      const staleState: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'zh',
        pms: [
          {
            name: 'pm-project-stale-ui',
            project: 'project-stale-ui',
            slug: 'project-stale-ui',
            repo: '/repos/project-stale-ui',
            terminal: 't-pm-stale',
            status: 'working',
            waiting: 0,
          },
          {
            name: 'pm-project-helper-ui',
            project: 'project-helper-ui',
            slug: 'project-helper-ui',
            repo: '/repos/project-helper-ui',
            terminal: 't-pm-helper',
            status: 'done',
            waiting: 0,
          },
        ],
        tasks: [
          {
            id: 'task-paused-ui',
            pm: 'pm-project-stale-ui',
            title: 'Paused synthetic task',
            status: 'paused',
            pane: 'hc:t-paused-ui',
          },
        ],
        events: [],
      };
      const staleTerms: HcTerminal[] = [
        { address: 't-pm-stale', labels: { pm: 'project-stale-ui' }, argv: ['claude'], cwd: '/repos/project-stale-ui', state: 'live', status: { state: 'working' }, created_ms: 1 },
        { address: 't-paused-ui', labels: { task: 'task-paused-ui' }, parent: 't-pm-stale', argv: ['agy'], cwd: '/repos/project-stale-ui', state: 'live', status: { state: 'blocked' }, created_ms: 2 },
        { address: 't-expired-ui', labels: { task: 'task-done-over-24h' }, parent: 't-pm-stale', argv: ['agy'], cwd: '/repos/project-stale-ui', state: 'live', status: { state: 'blocked' }, created_ms: 3 },
        { address: 't-pm-helper', labels: { pm: 'project-helper-ui' }, argv: ['claude'], cwd: '/repos/project-helper-ui', state: 'live', status: { state: 'done' }, created_ms: 4 },
        { address: 't-real-helper-ui', labels: { helper: 'check-env', 'helper.of': 'pm-project-helper-ui' }, parent: 't-pm-helper', argv: ['agy'], cwd: '/repos/project-helper-ui', state: 'live', status: { state: 'blocked' }, created_ms: 5 },
      ];

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(staleState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: staleTerms, machines: [] });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <Sidebar />
            <MobileHomeView
              hosts={[{ id: 'host-a', name: 'host-a', url: 'http://127.0.0.1:7341', online: true }]}
              activeHost={{ id: 'host-a', name: 'host-a', url: 'http://127.0.0.1:7341', online: true }}
              connectionStatus="connected"
              onOpenHostSwitcher={() => {}}
              onSelectProject={() => {}}
              onJumpToTriageQuestion={() => {}}
            />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // Desktop: stale project stays in online with NO 等你 pill; helper project appears in attention with 等你
      const dAttn = container.querySelector('[data-testid="sidebar-project-group-attention"]');
      const dOnline = container.querySelector('[data-testid="sidebar-project-group-online"]');
      expect(dOnline?.querySelector('[data-testid="sidebar-pm-row-pm-project-stale-ui"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="sidebar-pm-attention-pm-project-stale-ui"]')).toBeNull();
      expect(dAttn?.querySelector('[data-testid="sidebar-pm-row-pm-project-helper-ui"]')).toBeTruthy();
      expect(dAttn?.querySelector('[data-testid="sidebar-pm-attention-pm-project-helper-ui"]')?.textContent).toBe('等你');

      // Mobile: identical parity & wait filter count = 1
      const mAttn = container.querySelector('[data-testid="mobile-project-group-attention"]');
      const mOnline = container.querySelector('[data-testid="mobile-project-group-online"]');
      expect(mOnline?.querySelector('[data-testid="mobile-project-card-pm-project-stale-ui"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="mobile-project-attention-pm-project-stale-ui"]')).toBeNull();
      expect(mAttn?.querySelector('[data-testid="mobile-project-card-pm-project-helper-ui"]')).toBeTruthy();
      expect(mAttn?.querySelector('[data-testid="mobile-project-attention-pm-project-helper-ui"]')?.textContent).toBe('等你');
      expect(container.querySelector('[data-testid="inbox-filter-wait"]')?.textContent).toContain('1');
    });

    it('switches between status and machine grouping on Desktop Sidebar & MobileHomeView, persists to localStorage, supports collapse, and hides redundant inline machine tags', async () => {
      let hcListener: ((payload: { method: string; params?: Record<string, unknown> | null }) => void) | null = null;
      const multiRemoteStates: Record<string, PmStatePayload> = {
        ...remoteStates,
        'remote-a': {
          home: '/home/dev/.dudu',
          lang: 'zh',
          pms: [
            { name: 'pm-project-zeta', project: 'project-zeta', slug: 'project-zeta', repo: '/srv/project-zeta', terminal: 't301', status: 'done' },
            { name: 'pm-project-archived', project: 'project-archived', slug: 'project-archived', repo: '/srv/project-archived', terminal: '', status: 'offline', archived: '2026-12-01' },
          ],
          tasks: [],
          events: [],
        },
      };
      const multiTerms = (betaState = 'idle', deltaState = 'done'): HcTerminal[] => [
        ...makeTerms(betaState, deltaState),
        { address: 'remote-a/t301', labels: { pm: 'project-zeta' }, argv: ['claude'], cwd: '/srv/project-zeta', state: 'live', status: { state: 'idle' }, created_ms: 60 },
      ];

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(localState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue(multiRemoteStates);
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: multiTerms('idle', 'done'), machines });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockImplementation(async (cb) => {
        hcListener = cb as typeof hcListener;
        return () => {
          hcListener = null;
        };
      });
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      const renderBoth = () => (
        <AppProvider>
          <Sidebar />
          <MobileHomeView
            hosts={[{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }]}
            activeHost={{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }}
            connectionStatus="connected"
            onOpenHostSwitcher={() => {}}
            onSelectProject={() => {}}
            onJumpToTriageQuestion={() => {}}
          />
        </AppProvider>
      );

      await act(async () => {
        root = createRoot(container);
        root.render(renderBoth());
      });
      await flushMicrotasks();

      // Default mode is status; toggle is visible on both desktop and mobile
      const desktopMachineBtn = container.querySelector('[data-testid="sidebar-group-mode-machine"]') as HTMLButtonElement;
      const mobileMachineBtn = container.querySelector('[data-testid="mobile-group-mode-machine"]') as HTMLButtonElement;
      expect(desktopMachineBtn).toBeTruthy();
      expect(mobileMachineBtn).toBeTruthy();
      expect(desktopMachineBtn.getAttribute('aria-checked')).toBe('false');
      // Inline machine tag visible in status mode
      expect(container.querySelector('[data-testid="sidebar-machine-tag-10.20.30.40/pm-project-alpha"]')?.textContent).toBe('host-a');
      expect(container.querySelector('[data-testid="mobile-machine-badge-10.20.30.40/pm-project-alpha"]')?.textContent).toBe('host-a');

      // Switch to machine grouping via desktop toggle
      await act(async () => {
        desktopMachineBtn.click();
      });
      expect(localStorage.getItem(PROJECT_GROUP_MODE_STORAGE_KEY)).toBe('machine');
      expect(desktopMachineBtn.getAttribute('aria-checked')).toBe('true');
      expect(mobileMachineBtn.getAttribute('aria-checked')).toBe('true');

      // Status groups are replaced by machine groups ordered: Local -> host-a (10.20.30.40) -> remote-a
      expect(container.querySelector('[data-testid="sidebar-project-group-online"]')).toBeNull();
      const desktopGroupIds = Array.from(
        container.querySelectorAll('[data-testid^="sidebar-project-machine-group-"]'),
      ).map((el) => el.getAttribute('data-testid'));
      expect(desktopGroupIds).toEqual([
        'sidebar-project-machine-group-local',
        'sidebar-project-machine-group-10.20.30.40',
        'sidebar-project-machine-group-remote-a',
      ]);

      // Group header shows localized Local label + count, and formatted alias host-a + count
      const localToggle = container.querySelector('[data-testid="sidebar-machine-group-toggle-local"]') as HTMLButtonElement;
      const hostAToggle = container.querySelector('[data-testid="sidebar-machine-group-toggle-10.20.30.40"]') as HTMLButtonElement;
      expect(localToggle.textContent).toContain('本机');
      expect(localToggle.textContent).toContain('3');
      expect(hostAToggle.textContent).toContain('host-a');
      expect(hostAToggle.textContent).toContain('1');

      // Inside Local group: online rows (beta, delta) precede inactive row (sleep)
      const localRows = () =>
        Array.from(
          container.querySelectorAll('[data-testid="sidebar-project-machine-group-local"] .dudu-pm-row'),
        ).map((el) => el.getAttribute('data-testid'));
      expect(localRows()).toEqual([
        'sidebar-pm-row-pm-project-beta',
        'sidebar-pm-row-pm-project-delta',
        'sidebar-pm-row-pm-project-sleep',
      ]);

      // Live working/idle flips do NOT reorder rows inside the machine group
      await act(async () => {
        hcListener?.({
          method: 'snapshot',
          params: { terminals: multiTerms('working', 'idle'), machines },
        });
      });
      expect(localRows()).toEqual([
        'sidebar-pm-row-pm-project-beta',
        'sidebar-pm-row-pm-project-delta',
        'sidebar-pm-row-pm-project-sleep',
      ]);

      // Redundant inline machine tags are hidden on both desktop and mobile in machine mode
      expect(container.querySelector('[data-testid="sidebar-machine-tag-10.20.30.40/pm-project-alpha"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-machine-tag-remote-a/pm-project-zeta"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-machine-badge-10.20.30.40/pm-project-alpha"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-machine-badge-remote-a/pm-project-zeta"]')).toBeNull();

      // Mobile machine groups mirror desktop order
      const mobileGroupIds = Array.from(
        container.querySelectorAll('[data-testid^="mobile-project-machine-group-"]'),
      ).map((el) => el.getAttribute('data-testid'));
      expect(mobileGroupIds).toEqual([
        'mobile-project-machine-group-local',
        'mobile-project-machine-group-10.20.30.40',
        'mobile-project-machine-group-remote-a',
      ]);

      // Collapsing host-a hides its rows, persists to localStorage, and shows collapsed attention indicator
      await act(async () => {
        hostAToggle.click();
      });
      expect(hostAToggle.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[data-testid="sidebar-pm-row-10.20.30.40/pm-project-alpha"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-machine-group-attention-10.20.30.40"]')?.textContent).toBe('1');
      expect(container.querySelector('[data-testid="mobile-project-card-10.20.30.40/pm-project-alpha"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-machine-group-attention-10.20.30.40"]')?.textContent).toBe('1');
      expect(JSON.parse(localStorage.getItem(PROJECT_MACHINE_COLLAPSED_STORAGE_KEY) || '[]')).toEqual(['10.20.30.40']);

      // Remount restores persisted machine mode + collapsed group state
      await act(async () => {
        root.unmount();
      });
      await act(async () => {
        root = createRoot(container);
        root.render(renderBoth());
      });
      await flushMicrotasks();
      expect(
        container.querySelector('[data-testid="sidebar-group-mode-machine"]')?.getAttribute('aria-checked'),
      ).toBe('true');
      expect(
        container.querySelector('[data-testid="sidebar-machine-group-toggle-10.20.30.40"]')?.getAttribute('aria-expanded'),
      ).toBe('false');
      expect(container.querySelector('[data-testid="sidebar-pm-row-10.20.30.40/pm-project-alpha"]')).toBeNull();

      // Switch back to status mode via mobile button; inline machine tags return
      const mobileStatusBtn = container.querySelector('[data-testid="mobile-group-mode-status"]') as HTMLButtonElement;
      await act(async () => {
        mobileStatusBtn.click();
      });
      expect(localStorage.getItem(PROJECT_GROUP_MODE_STORAGE_KEY)).toBe('status');
      expect(container.querySelector('[data-testid="sidebar-machine-tag-10.20.30.40/pm-project-alpha"]')?.textContent).toBe('host-a');
      expect(container.querySelector('[data-testid="mobile-machine-badge-10.20.30.40/pm-project-alpha"]')?.textContent).toBe('host-a');
    });

    it('keeps tags separate across gateways and machines, including after removing a tag', () => {
      saveProjectTags('a', 'pm-x', [' Release ', '', 'release', '研发']);
      saveProjectTags('a', 'ssh/pm-x', ['客户']);
      saveProjectTags('b', 'pm-x', ['Bug']);
      expect(readProjectTags('a').get('pm-x')).toEqual(['Release', '研发']);
      saveProjectTags('a', 'pm-x', []);
      expect(readProjectTags('a').has('pm-x')).toBe(false);
      expect(readProjectTags('a').get('ssh/pm-x')).toEqual(['客户']);
      expect(readProjectTags('b').get('pm-x')).toEqual(['Bug']);
    });

    it('clears the editor and filter when the same host ID is pointed at a different gateway', async () => {
      const id = 'host_gw.example_a_b';
      let baseUrl = 'https://gw.example/a/b';
      let epoch = 0;
      const listeners = new Set<(hostId: string, epoch: number) => void>();
      vi.spyOn(tauriBridge, 'getActiveHostId').mockReturnValue(id);
      vi.spyOn(tauriBridge, 'getActiveHostEpoch').mockImplementation(() => epoch);
      vi.spyOn(tauriBridge, 'listRemoteHosts').mockImplementation(() => [
        { id, name: id, baseUrl, token: 'test', pairedAt: '' },
      ]);
      vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation(cb => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      });
      const connection = vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockReturnValue(() => {});
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(localState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();
      saveProjectTags(projectsSnapshotScope(id, baseUrl), 'pm-project-beta', ['Alpha']);
      saveProjectTags(projectsSnapshotScope(id, 'https://gw.example/a_b'), 'pm-project-beta', ['Beta']);
      await act(async () => {
        root = createRoot(container);
        root.render(<AppProvider><Sidebar /></AppProvider>);
      });
      await flushMicrotasks();
      const edit = () => container.querySelector<HTMLButtonElement>('[data-testid="sidebar-edit-tags-pm-project-beta"]')!;
      const filter = () => container.querySelector<HTMLSelectElement>('[data-testid="sidebar-tag-filter"]')!;
      expect(edit().textContent).toBe('Alpha');
      await act(async () => {
        filter().value = 'tag:alpha';
        filter().dispatchEvent(new Event('change', { bubbles: true }));
        edit().click();
      });
      expect(document.querySelector('[data-testid="project-tags-editor"]')).toBeTruthy();
      await act(async () => {
        baseUrl = 'https://gw.example/a_b';
        epoch++;
        for (const listener of listeners) listener(id, epoch);
        connection.mock.lastCall![0]('connected');
      });
      await flushMicrotasks();
      expect(document.querySelector('[data-testid="project-tags-editor"]')).toBeNull();
      expect(filter().value).toBe('all');
      expect(edit().textContent).toBe('Beta');
    });

    it('edits, filters and groups project tags on both surfaces, including single-host and untagged rows', async () => {
      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(localState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
        terminals: makeTerms().filter(term => !term.address.includes('/')), machines: [],
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();
      const onSelectProject = vi.fn();
      const onRegisterBackHandler = vi.fn();
      const mount = async () => {
        await act(async () => {
          root = createRoot(container);
          root.render(
            <AppProvider>
              <Sidebar />
              <MobileHomeView hosts={[]} activeHost={null} connectionStatus="connected"
                onOpenHostSwitcher={() => {}} onSelectProject={onSelectProject}
                onRegisterBackHandler={onRegisterBackHandler}
                onJumpToTriageQuestion={() => {}} />
            </AppProvider>,
          );
        });
        await flushMicrotasks();
      };
      const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const click = (id: string) => act(async () => byId(id)!.click());
      const filter = (surface: string, value: string) => act(async () => {
        const select = byId(`${surface}-tag-filter`) as HTMLSelectElement;
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await mount();
      await click('sidebar-edit-tags-pm-project-beta');
      await act(async () => {
        const input = byId('project-tags-editor')!.querySelector('input')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input, '  Web，发行,web, ,',
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const write = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
        throw new Error('Storage full');
      });
      await click('save-project-tags');
      expect(byId('project-tags-editor')?.querySelector('[role="alert"]')).toBeTruthy();
      write.mockRestore();
      await click('save-project-tags');
      expect(byId('mobile-edit-tags-pm-project-beta')?.textContent).toBe('Web+1');
      expect(byId('sidebar-group-mode-machine')).toBeNull();
      await click('mobile-edit-tags-pm-project-beta');
      await click('mobile-edit-tags-pm-project-delta');
      expect(byId('project-tags-editor')?.querySelector('[aria-label="移除标签 Web"]')).toBeNull();
      await act(async () => {
        expect(onRegisterBackHandler.mock.lastCall![0]()).toBe(true);
      });
      expect(byId('project-tags-editor')).toBeNull();
      await click('mobile-group-mode-tag');
      expect(localStorage.getItem(PROJECT_GROUP_MODE_STORAGE_KEY)).toBe('tag');
      await act(async () => root.unmount());
      await mount();
      for (const surface of ['mobile', 'sidebar']) {
        for (const tag of ['web', '发行']) {
          expect(byId(`${surface}-tag-group-${tag}`)?.textContent).toContain('project-beta');
        }
        expect(byId(`${surface}-tag-group-`)?.textContent).toContain('未标记');
        expect(byId(`${surface}-tag-group-`)?.textContent).toContain('project-sleep');
        expect(byId(`${surface}-tag-group-`)?.textContent).not.toContain('project-beta');
      }
      await filter('mobile', 'tag:web');
      expect(byId('mobile-project-card-pm-project-delta')).toBeNull();
      await click('inbox-filter-wait');
      expect(byId('mobile-project-card-pm-project-beta')).toBeNull();
      await click('inbox-filter-all');
      await filter('sidebar', 'tag:');
      expect(byId('sidebar-pm-row-pm-project-beta')).toBeNull();
      expect(byId('sidebar-pm-row-pm-project-delta')).toBeTruthy();
      await click('mobile-edit-tags-pm-project-beta');
      expect(onSelectProject).not.toHaveBeenCalled();
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="移除标签 Web"]')!.click());
      await click('save-project-tags');
      expect(byId('mobile-tag-group-web')).toBeNull();
      expect((byId('mobile-tag-filter') as HTMLSelectElement).value).toBe('all');
      expect(byId('mobile-tag-group-发行')?.textContent).toContain('project-beta');
      await click('sidebar-group-mode-status');
      await filter('sidebar', 'all');
      expect(byId('sidebar-project-group-online')?.textContent).toContain('project-beta');
    });

    it('hides group-by-machine toggle on single-machine setups and falls back to status grouping without clearing stored preference', async () => {
      localStorage.setItem(PROJECT_GROUP_MODE_STORAGE_KEY, 'machine');

      vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(localState);
      vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
      vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
        terminals: makeTerms('idle', 'done').filter((term) => !term.address.includes('/')),
        machines: [],
      });
      vi.spyOn(tauriBridge, 'pmSetupStatus').mockResolvedValue({
        agents: {},
        summary: { detected: ['claude'], installed: ['claude'], ready: ['claude'], outdated: [] },
      });
      vi.spyOn(tauriBridge, 'onHcEvent').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onLedgerChanged').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'onTrayNavigate').mockResolvedValue(() => {});
      vi.spyOn(tauriBridge, 'updateTraySummary').mockResolvedValue();

      await act(async () => {
        root = createRoot(container);
        root.render(
          <AppProvider>
            <Sidebar />
            <MobileHomeView
              hosts={[{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }]}
              activeHost={{ id: 'host-local', name: 'host-local', url: 'http://127.0.0.1:7341', online: true }}
              connectionStatus="connected"
              onOpenHostSwitcher={() => {}}
              onSelectProject={() => {}}
              onJumpToTriageQuestion={() => {}}
            />
          </AppProvider>,
        );
      });
      await flushMicrotasks();

      // Restrained: no group-mode toggle shown when only local machine exists
      expect(container.querySelector('[data-testid="sidebar-project-group-mode-toggle"]')).toBeNull();
      expect(container.querySelector('[data-testid="mobile-project-group-mode-toggle"]')).toBeNull();
      // Falls back to status groups cleanly
      expect(container.querySelector('[data-testid="sidebar-project-group-online"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="mobile-project-group-online"]')).toBeTruthy();
      // Stored preference stays intact for when a remote machine reconnects
      expect(localStorage.getItem(PROJECT_GROUP_MODE_STORAGE_KEY)).toBe('machine');
    });
  });

  describe('domain: machine grouping & persistence helpers', () => {
    it('groups projects by machine with Local first, status priority inside each group, and omits archived/empty groups', () => {
      const machines: HcMachine[] = [
        { name: '10.20.30.40', target: 'dev@10.20.30.40', id: 'm1', host: 'build-box.local', version: '0.4', state: 'connected' },
        { name: 'remote-a', target: 'dev@remote-a', id: 'm2', host: 'remote-a', version: '0.4', state: 'connected' },
      ];
      const local: PmStatePayload = {
        home: '/tmp/ledger',
        lang: 'en',
        pms: [
          { name: 'pm-z-offline', project: 'z-offline', repo: '/r/z', terminal: '', status: 'offline' },
          { name: 'pm-b-online', project: 'b-online', repo: '/r/b', terminal: 't1', status: 'done' },
          { name: 'pm-a-blocked', project: 'a-blocked', repo: '/r/a', terminal: 't2', status: 'blocked' },
          { name: 'pm-archived', project: 'archived', repo: '/r/arch', terminal: '', status: 'offline', archived: '2026-12-01' },
        ],
        tasks: [],
        events: [],
      };
      const remotes: Record<string, PmStatePayload> = {
        '10.20.30.40': {
          home: '/home/dev/.dudu',
          lang: 'en',
          pms: [
            { name: 'pm-r-offline', project: 'r-offline', repo: '/srv/ro', terminal: '', status: 'offline' },
            { name: 'pm-r-online', project: 'r-online', repo: '/srv/rn', terminal: 't10', status: 'idle' },
            { name: 'pm-r-attn', project: 'r-attn', repo: '/srv/ra', terminal: 't11', status: 'done', waiting: 1 },
          ],
          tasks: [
            { id: 'rt-1', number: 1, pm: 'pm-r-attn', title: 'Confirm deploy', status: 'blocked' },
          ],
          events: [],
        },
        'remote-a': {
          home: '/home/dev/.dudu',
          lang: 'en',
          pms: [
            { name: 'pm-remote-only', project: 'remote-only', repo: '/srv/only', terminal: 't20', status: 'working' },
          ],
          tasks: [],
          events: [],
        },
      };
      const terms: HcTerminal[] = [
        { address: 't1', labels: { pm: 'b-online' }, argv: ['claude'], cwd: '/r/b', state: 'live', status: { state: 'done' }, created_ms: 1 },
        { address: 't2', labels: { pm: 'a-blocked' }, argv: ['claude'], cwd: '/r/a', state: 'live', status: { state: 'blocked' }, created_ms: 2 },
        { address: '10.20.30.40/t10', labels: { pm: 'r-online' }, argv: ['claude'], cwd: '/srv/rn', state: 'live', status: { state: 'idle' }, created_ms: 3 },
        { address: '10.20.30.40/t11', labels: { pm: 'r-attn' }, argv: ['claude'], cwd: '/srv/ra', state: 'live', status: { state: 'done' }, created_ms: 4 },
        { address: 'remote-a/t20', labels: { pm: 'remote-only' }, argv: ['claude'], cwd: '/srv/only', state: 'live', status: { state: 'working' }, created_ms: 5 },
      ];

      const rows = allPmRows(mergeMachineStates(local, remotes), terms);
      const groups = groupProjectRowsByMachine(rows, { machines, lang: 'en' });

      expect(groups.map((g) => ({ key: g.key, label: g.label, isLocal: g.isLocal }))).toEqual([
        { key: LOCAL_PROJECT_MACHINE_KEY, label: 'Local', isLocal: true },
        { key: '10.20.30.40', label: 'build-box', isLocal: false },
        { key: 'remote-a', label: 'remote-a', isLocal: false },
      ]);

      // Status priority inside Local group: attention -> online -> inactive (archived omitted)
      expect(groups[0].rows.map((r) => r.key)).toEqual([
        'pm-a-blocked',
        'pm-b-online',
        'pm-z-offline',
      ]);
      expect(groups[0].attentionCount).toBe(1);
      expect(groups[0].onlineCount).toBe(1);
      expect(groups[0].inactiveCount).toBe(1);

      // Status priority inside build-box group: attention -> online -> inactive
      expect(groups[1].rows.map((r) => r.key)).toEqual([
        '10.20.30.40/pm-r-attn',
        '10.20.30.40/pm-r-online',
        '10.20.30.40/pm-r-offline',
      ]);
      expect(groups[1].fullLabel).toBe('build-box (10.20.30.40)');

      // Settled count reduces attentionCount accurately
      const settledGroups = groupProjectRowsByMachine(rows, {
        machines,
        lang: 'zh',
        settledCounts: { '10.20.30.40/pm-r-attn': 1 },
      });
      expect(settledGroups[0].label).toBe('本机');
      expect(settledGroups[1].attentionCount).toBe(0);
      expect(settledGroups[1].onlineCount).toBe(2);
    });

    it('persists group mode and collapsed machine keys safely and detects single vs multi-machine', () => {
      const backing = new Map<string, string>();
      const fakeStorage = {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => {
          backing.set(k, v);
        },
        removeItem: (k: string) => {
          backing.delete(k);
        },
        clear: () => backing.clear(),
        key: () => null,
        length: 0,
      } as unknown as Storage;

      expect(readProjectListGroupMode(fakeStorage)).toBe('status');
      writeProjectListGroupMode(fakeStorage, 'machine');
      expect(readProjectListGroupMode(fakeStorage)).toBe('machine');
      backing.set(PROJECT_GROUP_MODE_STORAGE_KEY, 'invalid-val');
      expect(readProjectListGroupMode(fakeStorage)).toBe('status');

      expect(readCollapsedMachineGroups(fakeStorage)).toEqual([]);
      writeCollapsedMachineGroups(fakeStorage, ['remote-a', 'remote-a', '  ', LOCAL_PROJECT_MACHINE_KEY]);
      expect(readCollapsedMachineGroups(fakeStorage)).toEqual(['remote-a', LOCAL_PROJECT_MACHINE_KEY]);
      backing.set(PROJECT_MACHINE_COLLAPSED_STORAGE_KEY, 'not-json');
      expect(readCollapsedMachineGroups(fakeStorage)).toEqual([]);

      const localOnlyRows = allPmRows(
        { home: '/tmp', lang: 'en', pms: [{ name: 'pm-a', project: 'a', repo: '/r/a', status: 'done' }], tasks: [], events: [] },
        [],
      );
      expect(hasRemoteProjectMachines(localOnlyRows, [])).toBe(false);
      expect(
        hasRemoteProjectMachines(localOnlyRows, [
          { name: 'remote-a', target: 'dev@remote-a', id: 'm1', host: 'remote-a', version: '0.4', state: 'connected' },
        ]),
      ).toBe(true);
    });
  });
});
