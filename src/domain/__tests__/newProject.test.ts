import { describe, expect, it } from 'vitest';
import type {
  HcMachine,
  PmRecord,
  PmStatePayload,
  ProviderCatalog,
  QuickSessionRecord,
  TaskRecord,
} from '../../bridge/types';
import { mergeMachineStates, resolveMachineProviderCatalog } from '../board';
import {
  addProjectFolder,
  buildNewProjectMachineOptions,
  buildStartProjectArgs,
  COORDINATOR_AGENT_OPTIONS,
  disambiguateFolderAlias,
  getAgentModelPresetsForMachine,
  getCoordinatorAgentOptionsForMachine,
  mergeDraftFolderPaths,
  needsRemoteSpaceAttach,
  parseStartProjectStdout,
  removeProjectFolder,
  resolveCreatedProjectTarget,
  validateNewProjectName,
} from '../newProject';

describe('newProject domain helpers', () => {
  it('normalizes and disambiguates 0..N equal folder entries', () => {
    let folders = addProjectFolder([], '~/project/repos/dudu/');
    expect(folders).toEqual([{ path: '~/project/repos/dudu', alias: 'dudu' }]);

    // Deduplicates identical path
    folders = addProjectFolder(folders, '~/project/repos/dudu');
    expect(folders).toHaveLength(1);

    // Disambiguates colliding basename using parent directory
    folders = addProjectFolder(folders, '~/work/other/dudu');
    expect(folders).toEqual([
      { path: '~/project/repos/dudu', alias: 'dudu' },
      { path: '~/work/other/dudu', alias: 'other-dudu' },
    ]);

    // Third collision falls back to numeric suffix
    expect(disambiguateFolderAlias('/tmp/other/dudu', ['dudu', 'other-dudu'])).toBe('dudu-2');

    // Merges pending draft without duplicates
    expect(mergeDraftFolderPaths(folders, ' ~/project/repos/pmlib/ ')).toEqual([
      '~/project/repos/dudu',
      '~/work/other/dudu',
      '~/project/repos/pmlib',
    ]);

    folders = removeProjectFolder(folders, '~/project/repos/dudu');
    expect(folders).toEqual([{ path: '~/work/other/dudu', alias: 'other-dudu' }]);
  });

  it('validates project name per machine (empty, control chars, max len, active duplicate)', () => {
    const pms: PmRecord[] = [
      { name: 'pm-dudu', project: 'dudu', repo: '/r/dudu' },
      { name: 'pm-old', project: 'old', repo: '/r/old', archived: '2026-11-01' },
      { name: 'dev/pm-api', project: 'api', repo: '/r/api', machine: 'dev' },
    ];

    expect(validateNewProjectName('', 'zh', { pms, machine: '' }).ok).toBe(false);
    expect(validateNewProjectName('bad\nname', 'en', { pms, machine: '' }).ok).toBe(false);
    expect(validateNewProjectName('x'.repeat(81), 'en', { pms, machine: '' }).ok).toBe(false);

    // Duplicate on same machine is rejected
    expect(validateNewProjectName('dudu', 'zh', { pms, machine: '' }).ok).toBe(false);
    // Same name on a different machine is allowed
    expect(validateNewProjectName('dudu', 'zh', { pms, machine: 'dev' }).ok).toBe(true);
    // Same name as an archived project is allowed
    expect(validateNewProjectName('old', 'zh', { pms, machine: '' }).ok).toBe(true);
    // Falls back to folder basename if input is blank
    expect(
      validateNewProjectName('', 'en', { pms, machine: '', fallbackFromFolder: 'fresh-app' }),
    ).toEqual({ ok: true, name: 'fresh-app', error: '' });
  });

  it('builds pm start argv for 0-folder local agy and multi-folder remote projects', () => {
    expect(buildStartProjectArgs({ name: 'drive', folders: ['C:\\'], kind: 'claude' }))
      .toContain('C:\\');
    expect(needsRemoteSpaceAttach('')).toBe(false);
    expect(needsRemoteSpaceAttach('dev')).toBe(true);

    expect(
      buildStartProjectArgs({
        name: 'Sprint Plan',
        folders: [],
        kind: 'agy',
        machine: '',
      }),
    ).toEqual(['start', '--name', 'Sprint Plan', '--kind', 'agy', '--json']);

    expect(
      buildStartProjectArgs({
        name: 'Dudu Stack',
        folders: ['~/project/repos/dudu/', '~/project/repos/pmlib'],
        kind: 'agy',
        model: 'gemini-4-neon-high',
        machine: 'dev',
      }),
    ).toEqual([
      'start',
      '--folder',
      '~/project/repos/dudu',
      '--folder',
      '~/project/repos/pmlib',
      '--name',
      'Dudu Stack',
      '--kind',
      'agy',
      '--model',
      'gemini-4-neon-high',
      '--no-app-space',
      '--json',
    ]);
  });

  it('discovers per-machine available models and builds sorted machine options', () => {
    const machines: HcMachine[] = [
      { name: 'mbp', target: 'ssh:mbp', id: '1', host: 'mbp', version: '0.1', state: 'unreachable', why: 'timeout' },
      { name: 'dev', target: 'ssh:dev', id: '2', host: 'dev', version: '0.1', state: 'connected' },
    ];
    const pms: PmRecord[] = [
      { name: 'pm-a', project: 'a', repo: '/a', kind: 'agy', model: 'gemini-4-neon-high' },
      { name: 'dev/pm-b', project: 'b', repo: '/b', machine: 'dev', kind: 'agy', model: 'claude-opus-5-5-medium' },
    ];
    const tasks: TaskRecord[] = [
      { id: 't1', pm: 'pm-a', title: 'T1', status: 'in_progress', worker: { kind: 'agy', model: 'gemini-4-carbon-high' } },
    ];
    const quickSessions: QuickSessionRecord[] = [];

    const opts = buildNewProjectMachineOptions({
      machines,
      pms,
      quickSessions,
      hostLabel: 'Mac Studio',
      hostConnected: true,
    });
    expect(opts.map((m) => [m.value, m.label, m.connected])).toEqual([
      ['', 'Mac Studio', true],
      ['dev', 'dev', true],
      ['mbp', 'mbp', false],
    ]);

    const localAgyModels = getAgentModelPresetsForMachine({
      kind: 'agy',
      machine: '',
      pms,
      tasks,
      quickSessions,
    });
    expect(localAgyModels.map((m) => m.value)).toEqual([
      '',
      'gemini-4-neon-high',
      'gemini-4-carbon-high',
    ]);

    const devAgyModels = getAgentModelPresetsForMachine({
      kind: 'agy',
      machine: 'dev',
      pms,
      tasks,
      quickSessions,
    });
    expect(devAgyModels.map((m) => m.value)).toEqual(['', 'claude-opus-5-5-medium']);

    const flaggedKindModels = getAgentModelPresetsForMachine({
      kind: 'agy',
      machine: '',
      pms: [
        {
          name: 'pm-synth',
          repo: '/tmp/synth',
          kind: 'agy --flag --model synthetic-a',
          model: 'synthetic-a',
        },
      ],
      tasks: [
        {
          id: 't-synth',
          pm: 'pm-synth',
          title: 'Synthetic agy task',
          status: 'in_progress',
          worker: { kind: '/usr/local/bin/agy --flag', model: 'synthetic-b' },
        },
        {
          id: 't-unknown',
          pm: 'pm-synth',
          title: 'Unknown cli task',
          status: 'in_progress',
          worker: { kind: 'unknown-cli --model agy', model: 'should-not-match' },
        },
      ],
      quickSessions: [],
    });
    expect(flaggedKindModels.map((m) => m.value)).toEqual(['', 'synthetic-a', 'synthetic-b']);
  });

  it('parses start stdout JSON (with or without leading warning lines) and qualifies target PM key', () => {
    const parsed = parseStartProjectStdout(
      'Warning: slow startup\n{"ok":true,"slug":"sprint-plan","name":"pm-sprint-plan","display_name":"Sprint Plan"}\n',
    );
    expect(parsed?.name).toBe('pm-sprint-plan');

    expect(
      resolveCreatedProjectTarget({
        parsed,
        machine: 'dev',
        fallbackName: 'Sprint Plan',
        folders: [],
      }),
    ).toEqual({
      pmKey: 'dev/pm-sprint-plan',
      slug: 'sprint-plan',
      displayName: 'Sprint Plan',
    });

    expect(
      resolveCreatedProjectTarget({
        parsed,
        machine: '',
        fallbackName: 'Sprint Plan',
        folders: [],
      }),
    ).toEqual({
      pmKey: 'pm-sprint-plan',
      slug: 'sprint-plan',
      displayName: 'Sprint Plan',
    });
  });

  it('applies provider_catalog label precedence (agents[].label > labels[kind] > default) and appends custom agents', () => {
    const catalog: ProviderCatalog = {
      labels: {
        claude: 'Claude Enterprise',
        agy: 'Antigravity Label',
        codex: 'Codex CLI',
        'my-proxy': 'Corp Proxy',
      },
      agents: [
        { kind: 'claude' },
        {
          kind: 'agy',
          label: 'AGY Studio',
          models: ['gemini-4-neon-high', { value: 'gemini-4-carbon-high', label: 'Carbon High' }],
        },
        {
          kind: 'kimi',
          label: 'Kimi Code',
          primary: true,
          models: ['kimi-k2', { value: 'kimi-k2-thinking', label: 'K2 Thinking' }],
        },
        { kind: 'my-proxy' },
        { kind: 'bare-bot' },
      ],
    };

    const options = getCoordinatorAgentOptionsForMachine({
      machine: '',
      providerCatalog: catalog,
    });

    expect(options.map((o) => [o.kind, o.label])).toEqual([
      ['claude', 'Claude Enterprise'],
      ['agy', 'AGY Studio'],
      ['codex', 'Codex CLI'],
      ['pi', 'pi'],
      ['gemini', 'Gemini'],
      ['opencode', 'OpenCode'],
      ['kimi', 'Kimi Code'],
      ['my-proxy', 'Corp Proxy'],
      ['bare-bot', 'bare-bot'],
    ]);

    const kimi = options.find((o) => o.kind === 'kimi')!;
    expect(kimi.primary).toBe(true);
    expect(kimi.accentColor).toMatch(/^var\(--ansi[1-6]\)$/);
    expect(kimi.models.map((m) => [m.value, m.label])).toEqual([
      ['', 'Default'],
      ['kimi-k2', 'kimi-k2'],
      ['kimi-k2-thinking', 'K2 Thinking'],
    ]);
  });

  it('merges and deduplicates agents[].models, matching profiles with model, and runtime machine models', () => {
    const catalog: ProviderCatalog = {
      agents: [
        {
          kind: 'agy',
          label: 'AGY Studio',
          models: ['gemini-4-neon-high', { value: 'gemini-4-carbon-high', label: 'Carbon High' }],
        },
        {
          kind: 'kimi',
          label: 'Kimi Code',
          models: ['kimi-k2'],
        },
      ],
      profiles: [
        { name: 'neon', label: 'Neon Dup', kind: 'agy', model: 'gemini-4-neon-high', effort: 'high' },
        { name: 'flash', label: 'Flash 极速', kind: 'agy', model: 'gemini-4-flash', effort: 'low' },
        { name: 'fast', kind: 'agy', model: 'gemini-4-mini' },
        { name: 'no-model', label: 'Ignored Empty', kind: 'agy' },
        { name: 'codex-prof', label: 'Codex Fast', kind: 'codex', model: 'gpt-5-mini' },
        { name: 'kimi-pro', label: 'Kimi Pro', kind: 'kimi', model: 'kimi-k2-pro' },
      ],
    };

    const agyPresets = getAgentModelPresetsForMachine({
      kind: 'agy',
      machine: '',
      providerCatalog: catalog,
      pms: [
        { name: 'pm-local', repo: '/a', kind: 'agy', model: 'gemini-4-runtime' },
        { name: 'dev/pm-remote', repo: '/b', machine: 'dev', kind: 'agy', model: 'remote-only-model' },
      ],
      tasks: [
        { id: 't1', pm: 'pm-local', title: 'T1', status: 'in_progress', worker: { kind: 'agy', model: 'gemini-4-flash' } },
      ],
      quickSessions: [],
    });

    expect(agyPresets.map((p) => p.value)).toEqual([
      '',
      'gemini-4-neon-high',
      'gemini-4-carbon-high',
      'gemini-4-flash',
      'gemini-4-mini',
      'gemini-4-runtime',
    ]);
    expect(agyPresets.find((p) => p.value === 'gemini-4-carbon-high')?.label).toBe('Carbon High');
    expect(agyPresets.find((p) => p.value === 'gemini-4-flash')?.label).toBe('Flash 极速 · gemini-4-flash');
    expect(agyPresets.find((p) => p.value === 'gemini-4-mini')?.label).toBe('fast · gemini-4-mini');

    const kimiPresets = getAgentModelPresetsForMachine({
      kind: 'kimi',
      machine: '',
      providerCatalog: catalog,
      pms: [{ name: 'pm-k', repo: '/k', kind: 'kimi', model: 'kimi-k2-runtime' }],
      tasks: [],
      quickSessions: [],
    });
    expect(kimiPresets.map((p) => p.value)).toEqual(['', 'kimi-k2', 'kimi-k2-pro', 'kimi-k2-runtime']);
    expect(kimiPresets.find((p) => p.value === 'kimi-k2-pro')?.label).toBe('Kimi Pro · kimi-k2-pro');
  });

  it('isolates provider_catalog per machine in mergeMachineStates and degrades cleanly for legacy backends', () => {
    const localState: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      provider_catalog: {
        labels: { agy: 'Studio AGY' },
        agents: [{ kind: 'studio-bot', label: 'Studio Bot', models: ['sb-1'] }],
        profiles: [{ name: 'sb-deep', label: 'SB Deep', kind: 'studio-bot', model: 'sb-2' }],
      },
      pms: [],
      tasks: [],
      events: [],
    };
    const devState: PmStatePayload = {
      home: '/home/dev/.dudu',
      lang: 'en',
      provider_catalog: {
        labels: { agy: 'Dev AGY' },
        agents: [{ kind: 'dev-bot', label: 'Dev Bot', models: ['db-1'] }],
        profiles: [{ name: 'dev-fast', kind: 'agy', model: 'dev-agy-fast' }],
      },
      pms: [],
      tasks: [],
      events: [],
    };
    const legacyState: PmStatePayload = {
      home: '/home/legacy/.dudu',
      lang: 'en',
      pms: [],
      tasks: [],
      events: [],
    };

    const merged = mergeMachineStates(localState, { dev: devState, legacy: legacyState });

    expect(resolveMachineProviderCatalog(merged, '')?.labels?.agy).toBe('Studio AGY');
    expect(resolveMachineProviderCatalog(merged, 'dev')?.labels?.agy).toBe('Dev AGY');
    expect(resolveMachineProviderCatalog(merged, 'legacy')).toBeUndefined();

    const localOpts = getCoordinatorAgentOptionsForMachine({ machine: '', state: merged });
    const devOpts = getCoordinatorAgentOptionsForMachine({ machine: 'dev', state: merged });
    const legacyOpts = getCoordinatorAgentOptionsForMachine({ machine: 'legacy', state: merged });

    expect(localOpts.find((o) => o.kind === 'agy')?.label).toBe('Studio AGY');
    expect(localOpts.some((o) => o.kind === 'studio-bot')).toBe(true);
    expect(localOpts.some((o) => o.kind === 'dev-bot')).toBe(false);

    expect(devOpts.find((o) => o.kind === 'agy')?.label).toBe('Dev AGY');
    expect(devOpts.some((o) => o.kind === 'dev-bot')).toBe(true);
    expect(devOpts.some((o) => o.kind === 'studio-bot')).toBe(false);

    expect(legacyOpts.map((o) => [o.kind, o.label])).toEqual(
      COORDINATOR_AGENT_OPTIONS.map((o) => [o.kind, o.label]),
    );

    const devAgyPresets = getAgentModelPresetsForMachine({
      kind: 'agy',
      machine: 'dev',
      pms: merged.pms,
      tasks: merged.tasks,
      quickSessions: merged.quick_sessions,
      state: merged,
    });
    expect(devAgyPresets.map((p) => p.value)).toEqual(['', 'dev-agy-fast']);

    const legacyAgyPresets = getAgentModelPresetsForMachine({
      kind: 'agy',
      machine: 'legacy',
      pms: merged.pms,
      tasks: merged.tasks,
      quickSessions: merged.quick_sessions,
      state: merged,
    });
    expect(legacyAgyPresets.map((p) => p.value)).toEqual(['']);
  });

  it('always passes real kind and model IDs in buildStartProjectArgs (never display labels)', () => {
    const catalog: ProviderCatalog = {
      agents: [
        { kind: 'agy', label: 'AGY Display Name', models: [{ value: 'gemini-4-neon', label: 'Neon Display' }] },
        { kind: 'kimi-code', label: 'Kimi Display Name' },
      ],
      profiles: [{ name: 'k-pro', label: 'Kimi Pro Display', kind: 'kimi-code', model: 'kimi-k2-pro' }],
    };

    const opts = getCoordinatorAgentOptionsForMachine({ machine: '', providerCatalog: catalog });
    const agyOpt = opts.find((o) => o.kind === 'agy')!;
    const kimiOpt = opts.find((o) => o.kind === 'kimi-code')!;
    const kimiPreset = kimiOpt.models.find((m) => m.value === 'kimi-k2-pro')!;

    expect(agyOpt.label).toBe('AGY Display Name');
    expect(kimiOpt.label).toBe('Kimi Display Name');
    expect(kimiPreset.label).toBe('Kimi Pro Display · kimi-k2-pro');

    expect(
      buildStartProjectArgs({
        name: 'Demo',
        folders: [],
        kind: agyOpt.kind,
        model: agyOpt.models[1].value,
        machine: '',
      }),
    ).toEqual(['start', '--name', 'Demo', '--kind', 'agy', '--model', 'gemini-4-neon', '--json']);

    expect(
      buildStartProjectArgs({
        name: 'Kimi App',
        folders: ['/repo/kimi'],
        kind: kimiOpt.kind,
        model: kimiPreset.value,
        machine: 'dev',
      }),
    ).toEqual([
      'start',
      '--folder',
      '/repo/kimi',
      '--name',
      'Kimi App',
      '--kind',
      'kimi-code',
      '--model',
      'kimi-k2-pro',
      '--no-app-space',
      '--json',
    ]);
  });
});
