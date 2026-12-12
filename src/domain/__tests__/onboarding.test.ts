import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GatewayStatusPayload, PmRecord, SetupStatusPayload } from '../../bridge/types';
import {
  agentCardState,
  bindChoiceOf,
  boldRuns,
  EMPTY_ONBOARDING_RECORD,
  existingProjectFolders,
  formatCountdown,
  formatLastActive,
  newlyPairedDevices,
  ONBOARDING_STORAGE_KEY,
  ONBOARDING_STRINGS,
  ot,
  parseOnboardingRecord,
  pendingSkillAgentIds,
  phoneAddress,
  phoneReachable,
  readOnboardingRecord,
  readyAgentIds,
  shouldAutoOpenOnboarding,
  tildePath,
  uniqueProjectName,
  withStepCompleted,
  writeOnboardingRecord,
} from '../onboarding';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

const gw = (over: Partial<GatewayStatusPayload>): GatewayStatusPayload =>
  ({
    running: true,
    enabled: true,
    bindHost: '127.0.0.1',
    port: 7341,
    hostName: 'demo-mac',
    interfaces: [
      { name: 'en0', ip: '192.0.2.20', kind: 'lan' },
      { name: 'utun4', ip: '100.64.0.20', kind: 'tailscale' },
    ],
    devices: [],
    ...over,
  }) as unknown as GatewayStatusPayload;

describe('onboarding record', () => {
  it('round-trips through localStorage under dudu.onboarding.v2', () => {
    const rec = withStepCompleted(withStepCompleted(EMPTY_ONBOARDING_RECORD, 'agents'), 'agents');
    writeOnboardingRecord(rec);
    expect(JSON.parse(localStorage.getItem(ONBOARDING_STORAGE_KEY) ?? '{}').completedSteps).toEqual(['agents']);
    expect(readOnboardingRecord()).toEqual(rec);
  });

  it('ignores corrupt or foreign values', () => {
    expect(parseOnboardingRecord('not json')).toEqual(EMPTY_ONBOARDING_RECORD);
    expect(parseOnboardingRecord('{"completedSteps":["bogus","phone"],"skippedAt":"x"}').completedSteps).toEqual([
      'phone',
    ]);
    expect(readOnboardingRecord()).toEqual(EMPTY_ONBOARDING_RECORD);
  });
});

describe('shouldAutoOpenOnboarding', () => {
  const base = { desktopHost: true, projectsLoaded: true, projectCount: 0, record: EMPTY_ONBOARDING_RECORD };

  it('opens for a new desktop user with no projects', () => {
    expect(shouldAutoOpenOnboarding(base)).toBe(true);
  });

  it('never takes over an existing user, a phone/remote, or before projects load', () => {
    expect(shouldAutoOpenOnboarding({ ...base, projectCount: 2 })).toBe(false);
    expect(shouldAutoOpenOnboarding({ ...base, desktopHost: false })).toBe(false);
    expect(shouldAutoOpenOnboarding({ ...base, projectsLoaded: false })).toBe(false);
  });

  it('stays closed once setup was skipped or finished', () => {
    expect(shouldAutoOpenOnboarding({ ...base, record: { ...EMPTY_ONBOARDING_RECORD, skippedAt: 1 } })).toBe(false);
    expect(shouldAutoOpenOnboarding({ ...base, record: { ...EMPTY_ONBOARDING_RECORD, completedAt: 1 } })).toBe(false);
  });
});

describe('agent state', () => {
  const facts = (over: Record<string, unknown>) => ({
    label: 'x',
    home: '~/.x',
    detected: true,
    skill_present: false,
    script_matches: true,
    ...over,
  });

  it('maps probe facts to missing / login / ready', () => {
    expect(agentCardState(undefined)).toBe('missing');
    expect(agentCardState(facts({ cli_path: null }))).toBe('missing');
    expect(agentCardState(facts({ cli_path: '/bin/claude', signed_in: false }))).toBe('login');
    expect(agentCardState(facts({ cli_path: '/bin/claude', signed_in: null }))).toBe('ready');
    // A host without the CLI probe falls back to the home folder.
    expect(agentCardState(facts({}))).toBe('ready');
  });

  it('lists ready agents and the ones still missing the skill', () => {
    const status = {
      agents: {
        claude: facts({ cli_path: '/bin/claude', signed_in: true, skill_present: true }),
        codex: facts({ cli_path: '/bin/codex', signed_in: true }),
        agy: facts({ cli_path: null }),
        pi: facts({ cli_path: '/bin/pi' }),
      },
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    } as unknown as SetupStatusPayload;
    expect(readyAgentIds(status)).toEqual(['claude', 'codex']);
    expect(pendingSkillAgentIds(status)).toEqual(['codex']);
  });
});

describe('projects', () => {
  it('collects existing local project folders to exclude from discovery', () => {
    const pms = [
      { name: 'a', repo: '/w/a' },
      { name: 'b', repo: '/w/b', machine: 'remote-box' },
      { name: 'c', repo: '', folders: [{ path: '/w/c1' }, { path: '/w/c2' }] },
    ] as unknown as PmRecord[];
    expect(existingProjectFolders(pms)).toEqual(expect.arrayContaining(['/w/a', '/w/c1', '/w/c2']));
    expect(existingProjectFolders(pms)).not.toContain('/w/b');
  });

  it('picks a free project name', () => {
    expect(uniqueProjectName('web', new Set(['web', 'web-2']))).toBe('web-3');
    expect(uniqueProjectName('api', new Set())).toBe('api');
  });

  it('formats last activity against one fixed clock', () => {
    const now = 1_800_000_000_000;
    const h = 3_600_000;
    expect(formatLastActive(now - 2 * h, now, 'zh')).toBe('2 小时前');
    expect(formatLastActive(now - 26 * h, now, 'zh')).toBe('昨天');
    expect(formatLastActive(now - 3 * 24 * h, now, 'en')).toBe('3d ago');
    expect(formatLastActive(null, now, 'en')).toBe('');
  });

  it('shortens home paths', () => {
    expect(tildePath('/home/demo/code/x', '/home/demo')).toBe('~/code/x');
    expect(tildePath('/opt/x', '/home/demo')).toBe('/opt/x');
  });
});

describe('phone network', () => {
  it('treats loopback and a stopped gateway as unreachable from a phone', () => {
    expect(bindChoiceOf(gw({}))).toBe('loop');
    expect(phoneReachable(gw({}))).toBe(false);
    expect(phoneReachable(gw({ bindHost: '192.0.2.20', enabled: false }))).toBe(false);
  });

  it('recognises LAN, Tailscale and all-interfaces binds', () => {
    expect(bindChoiceOf(gw({ bindHost: '192.0.2.20' }))).toBe('lan');
    expect(bindChoiceOf(gw({ bindHost: '100.64.0.20' }))).toBe('ts');
    expect(bindChoiceOf(gw({ bindHost: '0.0.0.0' }))).toBe('all');
    expect(phoneAddress(gw({ bindHost: '0.0.0.0' }))).toBe('http://192.0.2.20:7341');
    expect(phoneReachable(gw({ bindHost: '100.64.0.20' }))).toBe(true);
  });

  it('formats the pairing countdown and spots new devices', () => {
    expect(formatCountdown(299_400)).toBe('4:59');
    expect(formatCountdown(-5)).toBe('0:00');
    expect(newlyPairedDevices(['a'], [{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'b' }]);
  });
});

describe('strings', () => {
  it('has the same keys in English and Chinese', () => {
    expect(Object.keys(ONBOARDING_STRINGS.zh).sort()).toEqual(Object.keys(ONBOARDING_STRINGS.en).sort());
  });

  it('speaks of dudu, never of a PM, to the user', () => {
    for (const lang of ['en', 'zh'] as const) {
      for (const key of Object.keys(ONBOARDING_STRINGS[lang])) {
        expect(ot(lang, key, 2, 'x', 'y'), `${lang}.${key}`).not.toMatch(/\bPM\b|项目经理/);
      }
    }
  });

  it('splits **bold** runs', () => {
    expect(boldRuns('tap **Accept** now')).toEqual([
      { text: 'tap ', bold: false },
      { text: 'Accept', bold: true },
      { text: ' now', bold: false },
    ]);
  });
});
