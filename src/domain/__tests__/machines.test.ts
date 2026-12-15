import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cleanMachineRename,
  EMPTY_MACHINE_ADD_FORM,
  MACHINE_STRINGS,
  machineAddInput,
  machineErrorText,
  machineNeedsLogin,
  machineStateLabel,
  machineTestSummary,
  mt,
} from '../machines';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('machine add form', () => {
  it('turns the form into hc machine add input, with hc install on by default', () => {
    const res = machineAddInput({ ...EMPTY_MACHINE_ADD_FORM, target: ' dev@example.test ' }, 'en');
    expect(res.input).toEqual({
      target: 'dev@example.test',
      name: null,
      install: true,
      temporary: false,
      via: null,
      session: null,
    });
  });

  it('asks for a target, a name with --via, and refuses option-like values', () => {
    expect(machineAddInput(EMPTY_MACHINE_ADD_FORM, 'en').error).toBe(mt('en', 'needTarget'));
    expect(machineAddInput({ ...EMPTY_MACHINE_ADD_FORM, via: 'ssh -p 2222 box' }, 'zh').error).toBe(
      mt('zh', 'viaNeedsName'),
    );
    expect(machineAddInput({ ...EMPTY_MACHINE_ADD_FORM, via: 'ssh -p 2222 box', name: 'box' }, 'en').input).toMatchObject(
      { target: '', via: 'ssh -p 2222 box', name: 'box' },
    );
    expect(machineAddInput({ ...EMPTY_MACHINE_ADD_FORM, target: '-oProxyCommand=x' }, 'en').error).toBe(
      mt('en', 'noDash'),
    );
  });

  it('only renames to a different, valid name', () => {
    expect(cleanMachineRename('dev', ' dev2 ')).toBe('dev2');
    expect(cleanMachineRename('dev', 'dev')).toBeNull();
    expect(cleanMachineRename('dev', '')).toBeNull();
    expect(cleanMachineRename('dev', '-x')).toBeNull();
    expect(cleanMachineRename('dev', 'a b')).toBeNull();
  });
});

describe('machine status and errors', () => {
  it('labels states, unknown ones as unreachable', () => {
    expect(machineStateLabel('connected', 'en')).toBe('Connected');
    expect(machineStateLabel('needs_login', 'zh')).toBe('需登录');
    expect(machineStateLabel('weird', 'en')).toBe('Unreachable');
  });

  it('leads with a plain sentence, then hc message and hint', () => {
    expect(
      machineErrorText({ kind: 'unreachable', message: 'cannot reach vps', hint: 'check ssh vps' }, 'en'),
    ).toBe('Cannot reach it over ssh. · cannot reach vps · check ssh vps');
    expect(machineErrorText({ kind: 'something_new', message: 'x' }, 'zh')).toBe('操作失败。 · x');
    expect(machineErrorText(null, 'en')).toBe('');
  });

  it('offers a login when the state or the last error asks for one', () => {
    expect(machineNeedsLogin('needs_login')).toBe(true);
    expect(machineNeedsLogin('connected', { kind: 'login_needed', message: '' })).toBe(true);
    expect(machineNeedsLogin('connected', { kind: 'timeout', message: '' })).toBe(false);
  });

  it('summarises a test', () => {
    const base = { machine: 'dev', state: 'connected', why: null, version: '0.1.22', error: null };
    expect(
      machineTestSummary({ ...base, reachable: true, latencyMs: 670, git: 'git version 2.33.0', pmlib: 'pm.py' }, 'en'),
    ).toBe('Reachable · 670 ms · Git 2.33.0 · pmlib pm.py');
    expect(machineTestSummary({ ...base, reachable: true, latencyMs: 80, git: null, pmlib: null }, 'zh')).toBe(
      '可连通 · 80 ms · 缺少 Git · 缺少 pmlib',
    );
  });

  it('has the same strings in English and Chinese, and no old hc remote command', () => {
    expect(Object.keys(MACHINE_STRINGS.zh).sort()).toEqual(Object.keys(MACHINE_STRINGS.en).sort());
    for (const lang of ['en', 'zh'] as const) {
      expect(mt(lang, 'emptyHint')).toContain('hc machine add');
      expect(mt(lang, 'emptyHint')).not.toMatch(/hc remote\b/);
    }
  });
});
