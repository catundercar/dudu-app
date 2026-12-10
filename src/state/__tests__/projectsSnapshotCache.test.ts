// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PmStatePayload } from '../../bridge/types';
import {
  projectsSnapshotScope,
  readProjectsSnapshot,
  writeProjectsSnapshot,
} from '../projectsSnapshotCache';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.has(key) ? map.get(key)! : null; },
    key(index: number) { return [...map.keys()][index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, String(value)); },
  };
}

beforeEach(() => vi.stubGlobal('localStorage', createMemoryStorage()));
afterEach(() => vi.unstubAllGlobals());

const state = (names: string[]): PmStatePayload => ({
  home: '/work/home',
  lang: 'zh',
  pms: names.map((name) => ({
    name,
    repo: `/work/${name}`,
    archived_tasks: [{ id: 'old', title: 'old' } as never],
  })),
  tasks: [{ id: 't1', pm: names[0] ?? '', title: 'task', status: 'in_progress' } as never],
  events: [{ at: '2026-01-01 00:00', type: 'pm', text: 'hello' } as never],
});

it('scopes by host id and gateway URL', () => {
  expect(projectsSnapshotScope('local')).toBe('local');
  expect(projectsSnapshotScope('h1', 'https://gw.example/')).toBe('h1|https://gw.example');
  expect(projectsSnapshotScope('')).toBe('');
});

it('round-trips project rows and machines while dropping tasks, events and archived previews', () => {
  const scope = projectsSnapshotScope('h1', 'https://gw.example');
  writeProjectsSnapshot(scope, {
    local: state(['alpha']),
    remote: { dev: state(['beta']) },
    machines: [{ name: 'dev', id: 'dev', host: 'dev.example', target: '', version: '1', state: 'connected', why: 'x' }],
  });
  const snap = readProjectsSnapshot(scope);
  expect(snap?.local.pms.map((p) => p.name)).toEqual(['alpha']);
  expect(snap?.local.pms[0]).not.toHaveProperty('archived_tasks');
  expect(snap?.local.tasks).toEqual([]);
  expect(snap?.local.events).toEqual([]);
  expect(snap?.remote.dev.pms.map((p) => p.name)).toEqual(['beta']);
  expect(snap?.machines).toEqual([
    { name: 'dev', id: 'dev', host: 'dev.example', target: '', version: '1', state: 'connected' },
  ]);
});

it('keeps hosts and gateways isolated', () => {
  writeProjectsSnapshot(projectsSnapshotScope('h1', 'https://a.example'), {
    local: state(['alpha']), remote: {}, machines: [],
  });
  expect(readProjectsSnapshot(projectsSnapshotScope('h2', 'https://a.example'))).toBeNull();
  expect(readProjectsSnapshot(projectsSnapshotScope('h1', 'https://b.example'))).toBeNull();
  expect(readProjectsSnapshot(projectsSnapshotScope('h1', 'https://a.example'))?.local.pms).toHaveLength(1);
});

it('ignores corrupt or mismatched records and keeps only the most recent hosts', () => {
  localStorage.setItem('dudu.projectsSnapshot.v1:h1', '{not json');
  expect(readProjectsSnapshot('h1')).toBeNull();
  localStorage.setItem('dudu.projectsSnapshot.v1:h1', JSON.stringify({ scope: 'other', local: state([]) }));
  expect(readProjectsSnapshot('h1')).toBeNull();

  for (let i = 0; i < 10; i += 1) {
    writeProjectsSnapshot(`host-${i}`, { local: state([`p${i}`]), remote: {}, machines: [] });
  }
  expect(readProjectsSnapshot('host-0')).toBeNull();
  expect(readProjectsSnapshot('host-1')).toBeNull();
  expect(readProjectsSnapshot('host-9')?.local.pms[0].name).toBe('p9');
});

it('skips rewriting an unchanged list', () => {
  const first = writeProjectsSnapshot('local', { local: state(['alpha']), remote: {}, machines: [] });
  localStorage.removeItem('dudu.projectsSnapshot.v1:local');
  writeProjectsSnapshot('local', { local: state(['alpha']), remote: {}, machines: [] }, first);
  expect(readProjectsSnapshot('local')).toBeNull();
});
