// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import type { PmStatePayload } from '../bridge/types';
import { App } from '../App';
import { readProjectsSnapshot, writeProjectsSnapshot } from '../state/projectsSnapshotCache';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal('localStorage', createMemoryStorage());
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof globalThis.ResizeObserver;
  }
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const state = (pms: { name: string; display_name: string }[]): PmStatePayload => ({
  home: '/work/home',
  lang: 'zh',
  pms: pms.map((p) => ({ ...p, repo: `/work/${p.name}` })),
  tasks: [],
  events: [],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const sidebarText = () => container.querySelector('[data-testid="sidebar-projects-loading"]');
const emptyText = () => container.querySelector('[data-testid="sidebar-projects-empty"]');

it('shows a loading placeholder, not the empty-state guide, until the first fetch confirms zero projects', async () => {
  const local = deferred<PmStatePayload>();
  vi.spyOn(tauriBridge, 'pmState').mockReturnValue(local.promise);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

  await act(async () => root.render(<App />));
  expect(sidebarText()).not.toBeNull();
  expect(emptyText()).toBeNull();
  expect(container.textContent).not.toContain('还没有项目');

  await act(async () => local.resolve(state([])));
  expect(sidebarText()).toBeNull();
  expect(emptyText()?.textContent).toContain('还没有项目');
});

it('keeps the placeholder when the first fetch fails instead of claiming there are no projects', async () => {
  vi.spyOn(tauriBridge, 'pmState').mockRejectedValue(new Error('gateway unreachable'));
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

  await act(async () => root.render(<App />));
  expect(emptyText()).toBeNull();
  expect(sidebarText()).not.toBeNull();
});

it('paints the cached list for this host on cold start, then replaces it with the fetched list', async () => {
  writeProjectsSnapshot('local', {
    local: state([{ name: 'alpha', display_name: 'Cached Alpha' }]),
    remote: {},
    machines: [],
  });
  const local = deferred<PmStatePayload>();
  vi.spyOn(tauriBridge, 'pmState').mockReturnValue(local.promise);
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

  await act(async () => root.render(<App />));
  expect(container.textContent).toContain('Cached Alpha');
  expect(sidebarText()).toBeNull();
  expect(emptyText()).toBeNull();

  await act(async () => local.resolve(state([{ name: 'beta', display_name: 'Fresh Beta' }])));
  expect(container.textContent).toContain('Fresh Beta');
  expect(container.textContent).not.toContain('Cached Alpha');
  expect(readProjectsSnapshot('local')?.local.pms.map((p) => p.name)).toEqual(['beta']);
});

it('does not show another host\'s cached projects', async () => {
  writeProjectsSnapshot('other-host|https://gw.example', {
    local: state([{ name: 'alpha', display_name: 'Other Host Alpha' }]),
    remote: {},
    machines: [],
  });
  vi.spyOn(tauriBridge, 'pmState').mockReturnValue(new Promise(() => {}));
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});

  await act(async () => root.render(<App />));
  expect(container.textContent).not.toContain('Other Host Alpha');
  expect(sidebarText()).not.toBeNull();
});
