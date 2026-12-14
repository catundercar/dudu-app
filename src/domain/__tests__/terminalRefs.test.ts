import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HcTerminal, PmRecord, QuickSessionRecord, TaskRecord } from '../../bridge/types';
import {
  createTerminalRefResolver,
  findTerminalRefs,
  parseStandaloneTerminalRef,
  type ProjectHelperItem,
} from '../index';

function term(address: string, extra: Partial<HcTerminal> = {}): HcTerminal {
  return {
    address,
    labels: {},
    argv: ['claude'],
    cwd: '/tmp/demo',
    state: 'live',
    created_ms: 1,
    ...extra,
  };
}

function task(id: string, number: number, extra: Partial<TaskRecord> = {}): TaskRecord {
  return { id, number, pm: 'pm-demo', title: `Task ${number}`, status: 'in_progress', ...extra };
}

function helper(extra: Partial<ProjectHelperItem>): ProjectHelperItem {
  return {
    key: 'helper:pm:t70',
    name: 'researcher',
    displayName: 'researcher',
    roleLabel: 'Helper',
    actionLabel: '',
    status: 'working',
    active: true,
    terminalAddress: 't70',
    shortAddress: 'hc:t70',
    taskId: '',
    taskTitle: '',
    taskNumTag: '',
    threadAgentKey: '',
    kind: 'claude',
    modelBadge: '',
    started: '',
    ended: '',
    sortMs: 0,
    record: null,
    ...extra,
  };
}

describe('terminal refs', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  describe('findTerminalRefs', () => {
    it('finds bare and machine-qualified ids in plain text, including CJK neighbours', () => {
      const refs = findTerminalRefs('交给 hc:t3b6，然后看(hc:t3br) 和 hc:studio/t41.');
      expect(refs.map((r) => [r.raw, r.machine, r.pane])).toEqual([
        ['hc:t3b6', '', 't3b6'],
        ['hc:t3br', '', 't3br'],
        ['hc:studio/t41', 'studio', 't41'],
      ]);
      const text = 'x hc:t3b6 y';
      const [ref] = findTerminalRefs(text);
      expect(text.slice(ref.start, ref.end)).toBe('hc:t3b6');
    });

    it('ignores ids glued to URLs, paths, words or e-mail-like strings', () => {
      expect(findTerminalRefs('https://example.com/hc:t3b6')).toEqual([]);
      expect(findTerminalRefs('foo-hc:t1 a.hc:t2 x@hc:t3 abchc:t4')).toEqual([]);
      expect(findTerminalRefs('hc:/t1 hc: t2 hc:')).toEqual([]);
      expect(findTerminalRefs('no ids here')).toEqual([]);
    });

    it('detects a code span that is exactly one terminal id', () => {
      expect(parseStandaloneTerminalRef(' hc:t3b6 ')?.pane).toBe('t3b6');
      expect(parseStandaloneTerminalRef('hc:t3b6 restart')).toBeNull();
      expect(parseStandaloneTerminalRef('hc:t1 hc:t2')).toBeNull();
      expect(parseStandaloneTerminalRef('t3b6')).toBeNull();
    });
  });

  describe('createTerminalRefResolver', () => {
    it('maps a task terminal to "#<num> <title>" with the full title and id in the tooltip', () => {
      const resolve = createTerminalRefResolver({
        tasks: [task('fix-login', 882, { title: 'Fix login redirect loop on remote nodes', pane: 'hc:t3b6' })],
      });
      const target = resolve({ machine: '', pane: 't3b6' });
      expect(target).toMatchObject({
        kind: 'task',
        taskId: 'fix-login',
        numTag: '#882',
        label: '#882 Fix login redirect loop on remote nodes',
        title: '#882 Fix login redirect loop on remote nodes · hc:t3b6',
      });
    });

    it('prefers the live terminal task label, then open tasks, then the newest when a pane was reused', () => {
      const tasks = [
        task('old-done', 700, { pane: 'hc:t9', status: 'merged' }),
        task('current', 650, { pane: 'hc:t9' }),
        task('newer-done', 900, { terminal: 't9', status: 'done' }),
      ];
      expect(createTerminalRefResolver({ tasks })({ machine: '', pane: 't9' })).toMatchObject({
        taskId: 'current',
      });
      expect(
        createTerminalRefResolver({
          tasks,
          terminals: [term('t9', { labels: { task: 'newer-done' } })],
        })({ machine: '', pane: 't9' }),
      ).toMatchObject({ taskId: 'newer-done' });
    });

    it('resolves bare ids on the conversation machine for remote projects and keeps machines apart', () => {
      const tasks = [
        task('local-task', 1, { pane: 'hc:t5' }),
        task('remote-task', 2, { pane: 'hc:t5', machine: 'studio' }),
      ];
      const remote = createTerminalRefResolver({ machine: 'studio', tasks });
      expect(remote({ machine: '', pane: 't5' })).toMatchObject({ taskId: 'remote-task', address: 'studio/t5' });
      expect(remote({ machine: 'studio', pane: 't5' })).toMatchObject({ taskId: 'remote-task' });
      const local = createTerminalRefResolver({ tasks });
      expect(local({ machine: '', pane: 't5' })).toMatchObject({ taskId: 'local-task', address: 't5' });
    });

    it('falls back to other projects only after the current project', () => {
      const other = task('other-proj', 31, { pm: 'pm-other', pane: 'hc:t8' });
      const own = task('own-proj', 12, { pane: 'hc:t8' });
      expect(
        createTerminalRefResolver({ tasks: [own], allTasks: [other, own] })({ machine: '', pane: 't8' }),
      ).toMatchObject({ taskId: 'own-proj' });
      expect(
        createTerminalRefResolver({ tasks: [], allTasks: [other] })({ machine: '', pane: 't8' }),
      ).toMatchObject({ taskId: 'other-proj' });
    });

    it('maps PM, helper, quick session and named terminals to readable labels', () => {
      const pms: PmRecord[] = [
        { name: 'pm-demo', slug: 'demo', project: 'demo', repo: '/tmp/demo', status: 'idle', pane: 'hc:t2tr' },
      ];
      const quick = {
        id: 'q-1',
        title: 'Release notes draft',
        title_source: 'user',
        status: 'idle',
        profile: 'default',
        kind: 'claude',
        model: '',
        pane: 'hc:q7',
      } as unknown as QuickSessionRecord;
      const resolve = createTerminalRefResolver({
        pms,
        helpers: [helper({ taskNumTag: '#15' })],
        quickSessions: [quick],
        terminals: [term('t60', { name: 'build watcher' }), term('t61')],
        lang: 'zh',
      });
      expect(resolve({ machine: '', pane: 't2tr' })).toMatchObject({ kind: 'pm', pmKey: 'pm-demo', label: 'demo · PM' });
      expect(resolve({ machine: '', pane: 't70' })).toMatchObject({ kind: 'helper', label: 'researcher · #15' });
      expect(resolve({ machine: '', pane: 'q7' })).toMatchObject({ kind: 'quick', quickId: 'q-1', label: 'Release notes draft' });
      expect(resolve({ machine: '', pane: 't60' })).toMatchObject({
        kind: 'terminal',
        label: 'build watcher',
        title: '终端 build watcher · hc:t60',
      });
      // Live but nameless terminal, and unknown ids: nothing readable -> keep raw text
      expect(resolve({ machine: '', pane: 't61' })).toBeNull();
      expect(resolve({ machine: '', pane: 'tzzz' })).toBeNull();
    });

    it('keeps the PM terminal as the PM even when PM-run tasks recorded the PM pane', () => {
      const pms: PmRecord[] = [
        { name: 'pm-demo', slug: 'demo', project: 'demo', repo: '/tmp/demo', status: 'idle', pane: 'hc:t2tr' },
      ];
      const tasks = [
        task('proposal-a', 878, { title: 'PM proposal A', pane: 'hc:t2tr', status: 'proposed' }),
        task('proposal-b', 879, { title: 'PM proposal B', terminal: 't2tr', status: 'proposed' }),
        task('worker', 880, { pane: 'hc:t3b6' }),
      ];
      const resolve = createTerminalRefResolver({ pms, tasks });
      expect(resolve({ machine: '', pane: 't2tr' })).toMatchObject({ kind: 'pm', pmKey: 'pm-demo' });
      expect(resolve({ machine: '', pane: 't3b6' })).toMatchObject({ kind: 'task', taskId: 'worker' });
    });

    it('skips archived quick sessions', () => {
      const archived = {
        id: 'q-old',
        title: 'Old',
        status: 'archived',
        pane: 'hc:q1',
      } as unknown as QuickSessionRecord;
      expect(createTerminalRefResolver({ quickSessions: [archived] })({ machine: '', pane: 'q1' })).toBeNull();
    });
  });
});
