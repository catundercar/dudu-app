import { describe, expect, it } from 'vitest';
import type { PmStatePayload } from '../../bridge/types';
import {
  advisorResponseToPmState,
  applySlashCompletion,
  buildAdviseConfigArgv,
  buildAdviseConfigShowArgv,
  buildAdvisePromptMessage,
  detectSlashTrigger,
  filterSlashCommands,
  formatProfileSummaryLabel,
  isProjectExplicitlyDisabled,
  isUnsupportedAdviseConfig,
  mergeMachineStates,
  normalizeAdvisorConfig,
  normalizePmAdvisorState,
  parseAdviseConfigResponse,
  parseSlashSubmission,
  recomputePmAdvisorWithGlobal,
  resolveMachineAdvisorConfig,
  resolveMachineProfiles,
  SLASH_COMMANDS,
} from '../index';

describe('Advisor domain helpers & state merge', () => {
  it('normalizes global advisor config and per-project advisor state', () => {
    expect(normalizeAdvisorConfig(null)).toEqual({ profile: '', max_calls: 2 });
    expect(normalizeAdvisorConfig({ profile: 'off', max_calls: 0 })).toEqual({
      profile: '',
      max_calls: 2,
    });
    expect(normalizeAdvisorConfig({ profile: 'carbon', max_calls: 4 })).toEqual({
      profile: 'carbon',
      max_calls: 4,
    });

    const inherited = normalizePmAdvisorState(undefined, { profile: 'opus', max_calls: 3 });
    expect(inherited).toEqual({
      profile: 'opus',
      max_calls: 3,
      source: 'global',
      override: null,
    });

    const disabledProject = normalizePmAdvisorState(
      {
        profile: '',
        max_calls: 3,
        source: 'none',
        override: { profile: '', max_calls: null },
      },
      { profile: 'opus', max_calls: 3 },
    );
    expect(disabledProject.source).toBe('none');
    expect(disabledProject.override).toEqual({ profile: '', max_calls: null });
    expect(isProjectExplicitlyDisabled(disabledProject)).toBe(true);
  });

  it('preserves per-machine advisor, profiles, and pm.advisor across mergeMachineStates', () => {
    const local: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      advisor: { profile: 'opus', max_calls: 2 },
      profiles: [
        { name: 'opus', kind: 'claude', model: 'opus', effort: 'high' },
        { name: 'carbon', kind: 'agy', model: 'gemini-4-carbon', effort: 'high' },
      ],
      pms: [
        {
          name: 'pm-dudu',
          slug: 'dudu',
          repo: '/Users/user/project/repos/dudu',
          advisor: {
            profile: 'carbon',
            max_calls: 3,
            source: 'project',
            override: { profile: 'carbon', max_calls: 3 },
          },
        },
      ],
      tasks: [],
      events: [],
    };

    const remoteDev: PmStatePayload = {
      home: '/home/user/.dudu',
      lang: 'en',
      advisor: { profile: 'neon', max_calls: 4 },
      profiles: [{ name: 'neon', kind: 'agy', model: 'gemini-4-neon', effort: 'high' }],
      pms: [
        {
          name: 'pm-api',
          slug: 'api',
          repo: '/home/user/api',
          advisor: {
            profile: 'neon',
            max_calls: 4,
            source: 'global',
            override: null,
          },
        },
      ],
      tasks: [],
      events: [],
    };

    const merged = mergeMachineStates(local, { dev: remoteDev });

    expect(resolveMachineAdvisorConfig(merged, '')).toEqual({ profile: 'opus', max_calls: 2 });
    expect(resolveMachineAdvisorConfig(merged, 'dev')).toEqual({ profile: 'neon', max_calls: 4 });
    expect(resolveMachineProfiles(merged, '').map((p) => p.name)).toEqual(['opus', 'carbon']);
    expect(resolveMachineProfiles(merged, 'dev').map((p) => p.name)).toEqual(['neon']);

    const localPm = merged.pms.find((p) => p.name === 'pm-dudu');
    const remotePm = merged.pms.find((p) => p.name === 'dev/pm-api');
    expect(localPm?.advisor?.profile).toBe('carbon');
    expect(localPm?.advisor?.source).toBe('project');
    expect(remotePm?.advisor?.profile).toBe('neon');
    expect(remotePm?.advisor?.source).toBe('global');

    expect(
      formatProfileSummaryLabel({
        name: 'carbon',
        kind: 'agy',
        model: 'gemini-4-carbon',
        effort: 'high',
      }),
    ).toBe('carbon — agy · gemini-4-carbon (high)');
  });

  it('builds pm.py advise config argv for global, project, disable, clear, and remote prefixes', () => {
    expect(
      buildAdviseConfigArgv({
        scope: 'global',
        profile: 'opus',
        maxCalls: 3,
      }),
    ).toEqual(['advise', 'config', '--profile', 'opus', '--max-calls', '3', '--json']);

    expect(
      buildAdviseConfigArgv({
        scope: 'project',
        projectSlug: 'dev/dudu',
        machine: 'dev',
        profile: 'carbon',
        maxCalls: 4,
      }),
    ).toEqual([
      'advise',
      'config',
      '--project',
      'dudu',
      '--profile',
      'carbon',
      '--max-calls',
      '4',
      '--json',
    ]);

    expect(
      buildAdviseConfigArgv({
        scope: 'project',
        projectSlug: 'dudu',
        profile: '',
      }),
    ).toEqual(['advise', 'config', '--project', 'dudu', '--profile', 'off', '--json']);

    // `--clear` must never be combined with `--profile` or `--max-calls`
    expect(
      buildAdviseConfigArgv({
        scope: 'project',
        projectSlug: 'dudu',
        clear: true,
        profile: 'carbon',
        maxCalls: 5,
      }),
    ).toEqual(['advise', 'config', '--project', 'dudu', '--clear', '--json']);

    expect(buildAdviseConfigShowArgv({ projectSlug: 'dev/api', machine: 'dev' })).toEqual([
      'advise',
      'config',
      '--project',
      'api',
      '--show',
      '--json',
    ]);
  });

  it('parses advise config --json responses and detects unsupported legacy pmlib', () => {
    const raw = JSON.stringify({
      global: { profile: 'opus', max_calls: 2 },
      project: { profile: 'carbon', max_calls: 3 },
      effective: { profile: 'carbon', max_calls: 3, source: 'project' },
      available_profiles: [{ name: 'carbon', kind: 'agy', model: 'gemini-4-carbon', effort: 'high' }],
    });
    const parsed = parseAdviseConfigResponse(raw);
    expect(parsed).not.toBeNull();
    expect(advisorResponseToPmState(parsed!)).toEqual({
      profile: 'carbon',
      max_calls: 3,
      source: 'project',
      override: { profile: 'carbon', max_calls: 3 },
    });

    expect(
      isUnsupportedAdviseConfig({
        code: 2,
        stdout: '',
        stderr: "pm.py: error: invalid choice: 'advise'",
      }),
    ).toBe(true);
    expect(isUnsupportedAdviseConfig({ code: 0, stdout: '{}', stderr: '' })).toBe(false);

    const enMsg = buildAdvisePromptMessage('Compare mutex vs channel', 'en', { profile: 'carbon' });
    expect(enMsg.startsWith('[Advisor Consultation]')).toBe(true);
    expect(enMsg.startsWith('/')).toBe(false);
    expect(enMsg).toContain('pm.py advise --pm --ask "..."');
    expect(enMsg).toContain('configured advisor: carbon');
    expect(enMsg).toContain('Compare mutex vs channel');

    const zhMsg = buildAdvisePromptMessage('评估锁方案', 'zh');
    expect(zhMsg.startsWith('[顾问咨询]')).toBe(true);
    expect(zhMsg.startsWith('/')).toBe(false);
    expect(zhMsg).toContain('pm.py advise --pm --ask "..."');
    expect(zhMsg).toContain('评估锁方案');

    // Global update preserves existing project override instead of clobbering it
    expect(
      recomputePmAdvisorWithGlobal(
        { profile: 'carbon', max_calls: 3 },
        { profile: 'opus', max_calls: 4 },
      ),
    ).toEqual({
      profile: 'carbon',
      max_calls: 3,
      source: 'project',
      override: { profile: 'carbon', max_calls: 3 },
    });
    expect(
      recomputePmAdvisorWithGlobal(
        { profile: 'carbon', max_calls: null },
        { profile: 'opus', max_calls: 4 },
      ),
    ).toEqual({
      profile: 'carbon',
      max_calls: 4,
      source: 'project',
      override: { profile: 'carbon', max_calls: null },
    });
    expect(
      recomputePmAdvisorWithGlobal(null, { profile: 'opus', max_calls: 4 }),
    ).toEqual({
      profile: 'opus',
      max_calls: 4,
      source: 'global',
      override: null,
    });
  });
});

describe('Slash commands registry & parser', () => {
  it('detects leading `/` triggers and ignores filesystem paths or mid-sentence slashes', () => {
    expect(detectSlashTrigger('/', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(detectSlashTrigger('  /adv', 6)).toEqual({ start: 2, end: 6, query: 'adv' });
    expect(detectSlashTrigger('/advisor', 8, { dismissedAt: 0 })).toBeNull();

    // After space, slash command token ends so popup closes
    expect(detectSlashTrigger('/advise hello', 13)).toBeNull();
    // Filesystem paths must NOT trigger slash popup
    expect(detectSlashTrigger('/Users/user/repo', 17)).toBeNull();
    expect(detectSlashTrigger('/Users/user', 6)).toBeNull();
    // Mid-sentence or multiline must NOT trigger
    expect(detectSlashTrigger('check /advisor', 14)).toBeNull();
    expect(detectSlashTrigger('line1\n/advisor', 14)).toBeNull();
  });

  it('filters commands, applies completion, and parses slash submissions', () => {
    expect(filterSlashCommands('').map((c) => c.name)).toEqual(['advisor', 'advise']);
    expect(filterSlashCommands('advis').map((c) => c.name)).toEqual(['advisor', 'advise']);
    expect(filterSlashCommands('adviso').map((c) => c.name)).toEqual(['advisor']);
    expect(filterSlashCommands('advise').map((c) => c.name)).toEqual(['advise']);
    expect(filterSlashCommands('config').map((c) => c.name)).toEqual(['advisor']);
    expect(filterSlashCommands('zzz')).toEqual([]);

    const adviseDef = SLASH_COMMANDS.find((c) => c.name === 'advise')!;
    const advisorDef = SLASH_COMMANDS.find((c) => c.name === 'advisor')!;

    expect(applySlashCompletion('/adv', { start: 0, end: 4, query: 'adv' }, adviseDef)).toEqual({
      text: '/advise ',
      cursorIndex: 8,
    });
    expect(applySlashCompletion('/adv', { start: 0, end: 4, query: 'adv' }, advisorDef)).toEqual({
      text: '',
      cursorIndex: 0,
    });

    expect(parseSlashSubmission('/advisor')).toEqual({ kind: 'advisor', rawArgs: '' });
    expect(parseSlashSubmission('  /ADVISOR  ')).toEqual({ kind: 'advisor', rawArgs: '' });
    expect(parseSlashSubmission('/advise')).toEqual({ kind: 'advise', question: '' });
    expect(parseSlashSubmission('/advise   Check concurrency invariants  ')).toEqual({
      kind: 'advise',
      question: 'Check concurrency invariants',
    });
    expect(parseSlashSubmission('/ask question')).toEqual({ kind: 'advise', question: 'question' });
    expect(parseSlashSubmission('/config-advisor')).toEqual({ kind: 'advisor', rawArgs: '' });
    expect(parseSlashSubmission('/咨询 多行\n问题')).toEqual({ kind: 'advise', question: '多行\n问题' });
    expect(parseSlashSubmission('/ASK-ADVISOR-pending')).toBeNull();
    expect(parseSlashSubmission('/Users/user/foo.ts')).toBeNull();
    expect(parseSlashSubmission('hello world')).toBeNull();
  });
});
