import { describe, expect, it } from 'vitest';
import type { HcTerminal, TaskRecord } from '../../bridge/types';
import {
  agentDisplayName,
  appendDiffPage,
  buildTaskTree,
  createChangeState,
  diffLineNumWidth,
  engineLabel,
  enterChangeFileDiff,
  enterChangeFiles,
  foldReviews,
  formatAgentModelEffort,
  formatDepRef,
  formatTaskLogEntry,
  groupDiffHunks,
  groupProjectThreads,
  inlineAgentBadgeParts,
  normalizeSessionKind,
  openChangeView,
  parseChangeOutput,
  parseSessionTurns,
  parseTaskDeps,
  parseTaskSteps,
  parseUnifiedDiff,
  pmSessionModel,
  sortChildTasks,
  stepBackChangeView,
  threadAgentLayout,
  threadAgents,
  threadFolderBadge,
  threadListDeps,
  toggleAllDiffHunks,
  toggleDiffHunk,
} from '../index';

describe('threads folding, topological sorting, steps, logs & changeDiff', () => {
  it('limits dependency labels to waiting rows and retains dependencies for thread details', () => {
    const dependency = { id: 'first', number: 1, pm: 'sample', title: 'First', status: 'in_progress' };
    for (const status of ['proposed', 'blocked', 'in_progress', 'review']) {
      const task = { id: 'second', pm: 'sample', title: 'Second', status, depends_on: ['first'] };
      const row = buildTaskTree([dependency, task]).roots.find(item => item.id === task.id)!;
      expect(threadListDeps(row)).toBe(['proposed', 'blocked'].includes(status) ? row.deps : null);
      expect(row.deps?.items[0].number).toBe(1);
      expect(task.depends_on).toEqual(['first']);
    }
  });

  it('folds review child tasks into parent threads per Herdr rules', () => {
    const tasks: TaskRecord[] = [
      { id: 'feat-a', pm: 'pm-x', number: 1, title: 'Feature A', status: 'in_progress' },
      { id: 'feat-a-review', pm: 'pm-x', review_of: 'feat-a', title: 'Review A', status: 'in_progress' },
      { id: 'feat-b', pm: 'pm-x', number: 2, title: 'Feature B', status: 'in_progress' },
      { id: 'feat-b-review', pm: 'pm-x', review_of: 'feat-b', title: 'Review B', status: 'blocked', answered: false },
      { id: 'feat-c', pm: 'pm-x', number: 3, title: 'Feature C', status: 'in_progress' },
      { id: 'feat-c-review', pm: 'pm-x', review_of: 'feat-c', title: 'Review C', status: 'done' },
      { id: 'orphan-rev', pm: 'pm-x', review_of: 'missing-parent', title: 'Orphan', status: 'in_progress' },
    ];

    const folded = foldReviews(tasks);
    expect(folded.map((t) => t.id)).toEqual(['feat-a', 'feat-b', 'feat-c', 'orphan-rev']);
    expect(folded[0].status).toBe('review');
    expect(folded[0].review?.id).toBe('feat-a-review');
    expect(folded[1].status).toBe('blocked');
    expect(folded[2].status).toBe('in_progress');
    expect(folded[2].review?.id).toBe('feat-c-review');
  });

  it('groups project threads and topologically sorts depends_on siblings & cycle graphs safely', () => {
    const terminals: HcTerminal[] = [
      {
        address: 's1:0.1',
        state: 'live',
        labels: { task: 't-work' },
        argv: ['claude'],
        cwd: '/repo',
        created_ms: 1000,
        status: { state: 'working' },
      },
    ];
    const tasks: TaskRecord[] = [
      { id: 't-wait', number: 1, pm: 'pm-x', title: 'Blocked task', status: 'blocked' },
      { id: 't-work', number: 2, pm: 'pm-x', title: 'Working task', status: 'in_progress' },
      { id: 't-rev', number: 3, pm: 'pm-x', title: 'Review task', status: 'in_progress' },
      { id: 't-rev-r', pm: 'pm-x', review_of: 't-rev', title: 'Reviewer', status: 'in_progress' },
      { id: 't-pause', number: 4, pm: 'pm-x', title: 'Paused task', status: 'paused' },
      {
        id: 't-prop-dependent',
        number: 5,
        pm: 'pm-x',
        title: 'Deploy after schema',
        status: 'proposed',
        depends_on: ['t-prop-prereq'],
      },
      {
        id: 't-prop-prereq',
        number: 6,
        pm: 'pm-x',
        title: 'Create schema',
        status: 'proposed',
      },
      { id: 't-done', number: 7, pm: 'pm-x', title: 'Merged task', status: 'merged', commit: 'abcdef123456' },
    ];

    const grouped = groupProjectThreads(tasks, terminals, 'pm-x');
    expect(grouped.waiting.map((r) => r.id)).toEqual(['t-wait']);
    expect(grouped.review.map((r) => r.id)).toEqual(['t-rev']);
    expect(grouped.working.map((r) => r.id)).toEqual(['t-work']);
    expect(grouped.working[0].working).toBe(true);
    expect(grouped.paused.map((r) => r.id)).toEqual(['t-pause']);
    // Ready prerequisite comes ahead of dependent proposed task!
    expect(grouped.proposed.map((r) => r.id)).toEqual(['t-prop-prereq', 't-prop-dependent']);
    expect(grouped.finished[0].commit).toBe('abcdef1');

    // Cycle safety in sortChildTasks + parent container rollup in buildTaskTree
    const cyclic: TaskRecord[] = [
      { id: 'epic', number: 10, pm: 'pm-x', title: 'Epic container', status: 'proposed' },
      { id: 'c-b', number: 12, pm: 'pm-x', parent: 'epic', title: 'Child B', status: 'in_progress', depends_on: ['c-a'] },
      { id: 'c-a', number: 11, pm: 'pm-x', parent: 'epic', title: 'Child A', status: 'in_progress', depends_on: ['c-b'] },
      { id: 'c-done', number: 13, pm: 'pm-x', parent: 'epic', title: 'Child Done', status: 'done' },
    ];
    expect(sortChildTasks(cyclic.slice(1, 3), cyclic)).toHaveLength(2);

    const tree = buildTaskTree(cyclic, [], 'pm-x');
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0].id).toBe('epic');
    expect(tree.roots[0].container).toBe(true);
    expect(tree.roots[0].group).toBe('working');
    expect(tree.roots[0].summary).toMatchObject({ working: 2, done: 1 });
    expect(tree.roots[0].finishedChildren.map((c) => c.id)).toEqual(['c-done']);
  });

  it('parses two-layer task steps, dependencies, bilingual task logs, and session turns', () => {
    const task: TaskRecord = {
      id: 't-steps',
      pm: 'pm-x',
      title: 'Implement domain layer',
      status: 'review',
      rounds: 2,
      plan: [
        '[x] Implement domain layer @work',
        '[ ] Independent code review @review',
        '[ ] Merge into main @merge',
      ],
      subplan: ['[x] i18n module', '[>] conversation module'],
    };

    const inProgSteps = parseTaskSteps({ ...task, status: 'in_progress' }, 'en');
    expect(inProgSteps.steps[0].subProgress).toEqual({ done: 1, total: 2 });
    expect(inProgSteps.activeSubstep?.text).toBe('conversation module');

    const steps = parseTaskSteps(task, 'en');
    expect(steps.hasPlan).toBe(true);
    expect(steps.hasSubplan).toBe(true);
    expect(steps.steps[0].state).toBe('done');
    // Entering `review` closes any in-flight `doing` substeps on the completed `@work` step
    expect(steps.steps[0].subProgress).toEqual({ done: 2, total: 2 });
    expect(steps.steps[1].anchor).toBe('review');
    expect(steps.steps[1].state).toBe('doing');
    expect(steps.round).toBe(2);
    expect(steps.foldedLabel).toBe('R1');

    const deps = parseTaskDeps(
      { id: 't-dep', pm: 'pm-x', title: 'Dependent task', status: 'proposed', depends_on: ['done-1', 'open-2', 'missing-3'] },
      [
        { id: 'done-1', pm: 'pm-x', number: 1, title: 'Base types', status: 'merged' },
        { id: 'open-2', pm: 'pm-x', number: 2, title: 'Rust bridge', status: 'in_progress' },
      ],
    );
    expect(deps).toMatchObject({
      metCount: 1,
      total: 3,
      progress: '1/3',
      allMet: false,
      broken: true,
    });

    // Bilingual log entry translation
    const zhLog = formatTaskLogEntry(
      { at: '2026-11-28 14:20:00', text: 'status=review, commit=a1b2c3d' },
      'zh',
      { today: '2026-11-28' },
    );
    expect(zhLog.commit).toBe('a1b2c3d');
    expect(zhLog.text).toBe('状态改为审查中，提交 a1b2c3d');
    expect(zhLog.timeLabel).toBe('14:20');

    const enLog = formatTaskLogEntry('status=review, commit=a1b2c3d', 'en');
    expect(enLog.text).toBe('status=review, commit=a1b2c3d');

    // Session turns
    const session = parseSessionTurns(
      [
        { type: 'user', at: '2026-11-28 14:00:00', text: '<hc from="pm">Please run tests</hc><system-reminder>secret</system-reminder>' },
        { type: 'text', at: '2026-11-28 14:00:05', text: 'Running suite now.' },
        { type: 'tool', id: 'c1', name: 'Read', input: 'src/index.ts', output: 'ok' },
        { type: 'tool', id: 'c2', name: 'Bash', input: 'npm test', output: 'PASS' },
      ],
      { lang: 'en' },
    );
    expect(session).toHaveLength(2);
    expect(session[0]).toMatchObject({ role: 'user', from: 'PM', text: 'Please run tests' });
    if (session[1].role === 'assistant') {
      expect(session[1].parts).toHaveLength(2);
      expect(session[1].parts[1]).toMatchObject({
        kind: 'tools',
        label: 'Ran 1 command, Read 1 file',
      });
    }
  });

  it('parses unified diffs, change JSON payloads, hunk folding, and multi-level change navigation', () => {
    const sampleDiff = [
      'diff --git a/src/old.ts b/src/new.ts',
      'similarity index 88%',
      'rename from src/old.ts',
      'rename to src/new.ts',
      '--- a/src/old.ts',
      '+++ b/src/new.ts',
      '@@ -10,3 +10,4 @@ export function greet() {',
      '   const prefix = "hi";',
      '-  return prefix;',
      '+  const bang = "!";',
      '+  return prefix + bang;',
    ].join('\n');

    const files = parseUnifiedDiff(sampleDiff);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      path: 'src/new.ts',
      oldPath: 'src/old.ts',
      status: 'R',
      insertions: 2,
      deletions: 1,
    });
    const hunks = files[0].hunks!;
    expect(hunks).toHaveLength(1);
    expect(hunks[0].lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['ctx', 10, 10],
      ['del', 11, null],
      ['add', null, 11],
      ['add', null, 12],
    ]);
    expect(diffLineNumWidth(hunks[0].lines)).toBeGreaterThanOrEqual(26);

    // Hunk folding & collapse/expand all
    let folded = toggleDiffHunk({}, hunks[0].id);
    expect(folded[hunks[0].id]).toBe(true);
    folded = toggleAllDiffHunks(folded, hunks);
    expect(folded).toEqual({});
    folded = toggleAllDiffHunks(folded, hunks);
    expect(folded[hunks[0].id]).toBe(true);

    // Change output JSON & step-back state machine
    const summary = parseChangeOutput(
      JSON.stringify({
        state: 'ok',
        branch: 'task/split',
        base: 'main',
        commits: [{ hash: '1234567890abcdef', subject: 'Add split view', insertions: 20, deletions: 4 }],
        files: [{ path: 'src/splitPanel.ts', status: 'A', insertions: 20, deletions: 4 }],
      }),
    );
    expect(summary.commits[0].short).toBe('1234567');
    expect(summary.insertions).toBe(20);

    let st = openChangeView(createChangeState(), 't-1');
    expect(st.level).toBe('commits');
    st = enterChangeFiles(st, { scope: 'commit', commitHash: '1234567890abcdef' });
    expect(st.level).toBe('files');
    st = enterChangeFileDiff(st, summary.files[0]);
    expect(st.level).toBe('diff');

    const b1 = stepBackChangeView(st);
    expect(b1.state.level).toBe('files');
    const b2 = stepBackChangeView(b1.state);
    expect(b2.state.level).toBe('commits');
    const b3 = stepBackChangeView(b2.state);
    expect(b3.state.open).toBe(false);

    // Paginated diff appending
    const page1 = appendDiffPage(null, { lines: groupDiffHunks(sampleDiff).hunks[0].lines.slice(0, 2), offset: 0, has_more: true });
    const page2 = appendDiffPage(page1, { lines: groupDiffHunks(sampleDiff).hunks[0].lines.slice(2), offset: 2, has_more: false });
    expect(page2.lines).toHaveLength(4);
  });

  it('strictly excludes unowned pm="" orphan tasks and folds retired_parts under their open parent (matching Herdr)', () => {
    const tasks: TaskRecord[] = [
      { id: 'orphan-y', number: 1, pm: '', title: 'y', status: 'blocked' },
      { id: 'alpha-1', number: 2, pm: '', title: 'First Alpha', status: 'in_progress' },
      { id: 'dudu-epic', number: 10, pm: 'pm-dudu', title: 'Dudu Epic', status: 'in_progress' },
      { id: 'dudu-sub-open', number: 11, pm: 'pm-dudu', parent: 'dudu-epic', title: 'Open sub', status: 'in_progress' },
    ];
    const retiredParts: TaskRecord[] = [
      { id: 'dudu-sub-done', number: 9, pm: 'pm-dudu', parent: 'dudu-epic', title: 'Done sub', status: 'done' },
      { id: 'other-retired', number: 99, pm: 'pm-other', parent: 'other-epic', title: 'Other done', status: 'done' },
    ];

    const grouped = groupProjectThreads(tasks, [], 'pm-dudu');
    expect(grouped.waiting).toHaveLength(0);
    expect(grouped.working.map((r) => r.id)).toEqual(['dudu-epic', 'dudu-sub-open']);

    const tree = buildTaskTree(tasks, [], 'pm-dudu', { retiredParts });
    expect(tree.roots.map((r) => r.id)).toEqual(['dudu-epic']);
    expect(tree.roots[0].children.map((c) => c.id)).toEqual(['dudu-sub-open']);
    expect(tree.roots[0].finishedChildren.map((c) => c.id)).toEqual(['dudu-sub-done']);
    expect(tree.finished).toHaveLength(0);
  });

  it('resolves thread agents, single-worker inline vs multi-agent sub-rows, folder badges, and short dep refs', () => {
    const terms: HcTerminal[] = [
      {
        address: 't1w1',
        state: 'live',
        labels: { task: 'feat-single' },
        argv: ['agy'],
        cwd: '/repo/dudu-app',
        created_ms: 1000,
        status: { state: 'working', app: 'agy' },
      },
      {
        address: 't1w2',
        state: 'live',
        labels: { task: 'feat-multi' },
        argv: ['claude'],
        cwd: '/repo/dudu-app',
        created_ms: 1000,
        status: { state: 'idle', app: 'claude' },
      },
      {
        address: 't1r2',
        state: 'live',
        labels: { task: 'feat-multi-rev' },
        argv: ['agy'],
        cwd: '/repo/dudu-app',
        created_ms: 1001,
        status: { state: 'working', app: 'agy' },
      },
    ];

    const singleTask: TaskRecord = {
      id: 'feat-single',
      number: 447,
      pm: 'pm-dudu',
      title: 'Align threads craft',
      status: 'in_progress',
      pane: 'hc:t1w1',
      worker: { kind: 'agy', model: 'neon', effort: 'medium' },
      folder_alias: 'dudu-app',
    };
    const singleAgents = threadAgents(singleTask, { terminals: terms, lang: 'en' });
    const singleLayout = threadAgentLayout(singleAgents);
    expect(singleLayout.inlineWorker).not.toBeNull();
    expect(singleLayout.subAgents).toHaveLength(0);
    expect(singleLayout.inlineWorker?.modelBadge).toBe('Neon·med');
    expect(inlineAgentBadgeParts(singleLayout.inlineWorker, 480)).toEqual({
      name: singleLayout.inlineWorker?.displayName,
      action: singleLayout.inlineWorker?.actionLabel,
      model: 'Neon·med',
    });
    expect(inlineAgentBadgeParts(singleLayout.inlineWorker, 250)).toEqual({
      name: '',
      action: '',
      model: '',
    });

    // Multi-agent (worker + folded reviewer) -> expands to sub-agents, no inline worker
    const multiFolded = foldReviews([
      {
        id: 'feat-multi',
        number: 448,
        pm: 'pm-dudu',
        title: 'Multi agent task',
        status: 'in_progress',
        pane: 'hc:t1w2',
        worker: { kind: 'claude', model: 'claude-opus-4-6', effort: 'high' },
      },
      {
        id: 'feat-multi-rev',
        pm: 'pm-dudu',
        review_of: 'feat-multi',
        title: 'Review multi',
        status: 'in_progress',
        pane: 'hc:t1r2',
        worker: { kind: 'agy', model: 'neon', effort: 'medium' },
      },
    ])[0];
    const multiAgents = threadAgents(multiFolded, { terminals: terms, lang: 'zh' });
    const multiLayout = threadAgentLayout(multiAgents);
    expect(multiLayout.inlineWorker).toBeNull();
    expect(multiLayout.subAgents).toHaveLength(2);
    // Distinct deterministic nicknames under the same task
    expect(multiLayout.subAgents[0].displayName).not.toBe(multiLayout.subAgents[1].displayName);
    expect(multiLayout.subAgents[1].actionLabel).toBe('审查');

    const used = new Set<string>();
    const n1 = agentDisplayName('seed-a', used);
    const n2 = agentDisplayName('seed-a', used);
    expect(n1).not.toBe(n2);

    // Multi-folder badge shown only when >= 2 folders (or alias differs from sole folder)
    expect(threadFolderBadge({ folder_alias: 'dudu-app' }, [{ alias: 'dudu' }, { alias: 'dudu-app' }])).toBe(
      'dudu-app',
    );
    expect(threadFolderBadge({ folder_alias: 'dudu-app' }, [{ alias: 'dudu-app' }])).toBe('');
    expect(threadFolderBadge({ folder_alias: 'dudu-app' }, [{ alias: 'dudu' }])).toBe('dudu-app');

    // Short dep ref
    expect(formatDepRef({ id: 'long-task-slug-id', number: 338 })).toBe('#338');
    expect(formatDepRef({ id: 'long-task-slug-id' }, () => 402)).toBe('#402');
  });

  it('normalizes session kinds with flags and executable paths across pmSessionModel, engineLabel, and threadAgents while failing closed on unknown commands', () => {
    expect(normalizeSessionKind('')).toBe('');
    expect(normalizeSessionKind('   ')).toBe('');
    expect(normalizeSessionKind('agy --flag --model synthetic-a')).toBe('agy');
    expect(normalizeSessionKind('/usr/local/bin/agy --flag')).toBe('agy');
    expect(normalizeSessionKind("'/opt/My Tools/antigravity' --flag")).toBe('agy');
    expect(normalizeSessionKind('claude --flag --model synthetic-b')).toBe('claude');
    expect(normalizeSessionKind('"/opt/bin/claude-code" --flag')).toBe('claude');
    expect(normalizeSessionKind('C:\\Tools\\claude.exe --flag')).toBe('claude');
    expect(normalizeSessionKind('codex --flag --model synthetic-c')).toBe('codex');
    expect(normalizeSessionKind('C:\\Users\\dev\\npm\\codex.cmd --flag')).toBe('codex');
    expect(normalizeSessionKind('/usr/local/bin/pi --flag')).toBe('pi');

    // Fail-closed: unknown/malformed inputs never become a supported kind or empty string
    expect(normalizeSessionKind('unknown-cli --model agy')).toBe('unknown-cli');
    expect(normalizeSessionKind('/bin/zsh -i')).toBe('zsh');
    expect(normalizeSessionKind("/usr/bin/bash -lc 'agy --flag'")).toBe('bash');
    expect(normalizeSessionKind('--model agy')).toBe('--model');
    expect(normalizeSessionKind('/usr/local/bin/')).toBe('/usr/local/bin/');
    expect(normalizeSessionKind('""')).toBe('""');

    const pmModel = pmSessionModel(
      { name: 'pm-demo', repo: '/tmp/demo', kind: '/usr/local/bin/agy --flag --model synthetic-a' },
      {
        address: 't-pm',
        state: 'live',
        cwd: '/tmp/demo',
        argv: ['agy'],
        created_ms: 1000,
        foreground: { name: 'agy', argv: ['/usr/local/bin/agy', '--model', 'synthetic-live'] },
      } as HcTerminal,
    );
    expect(pmModel).toEqual({ kind: 'agy', model: 'synthetic-live' });

    expect(
      engineLabel({
        worker: { kind: '/usr/local/bin/claude --flag', model: 'claude-sonnet-4', effort: 'medium' },
      }),
    ).toBe('Sonnet 4·medium');
    expect(
      engineLabel({
        worker: { kind: 'agy --flag --model synthetic-a', effort: 'high' },
      }),
    ).toBe('Agy·high');
    expect(
      formatAgentModelEffort({ kind: 'codex --flag --model synthetic-c', effort: 'low' }),
    ).toEqual({ model: 'Codex', effort: 'low', label: 'Codex·low' });

    const flaggedTask = foldReviews([
      {
        id: 'feat-flagged-kind',
        number: 501,
        pm: 'pm-dudu',
        title: 'Flagged worker kind',
        status: 'in_progress',
        pane: 'hc:t501',
        worker: { kind: 'agy --flag --model synthetic-a' },
      },
    ])[0];
    const agents = threadAgents(flaggedTask, {
      terminals: [
        {
          address: 't501',
          state: 'live',
          cwd: '/tmp/demo',
          argv: ['agy'],
          labels: { task: 'feat-flagged-kind' },
          status: { state: 'working', app: 'agy' },
          created_ms: 1000,
        } as HcTerminal,
      ],
      lang: 'en',
    });
    expect(agents.all[0].kind).toBe('agy');
    expect(agents.all[0].programKey).toBe('agy');
    expect(agents.all[0].modelBadge).toBe('Agy');
  });
});
