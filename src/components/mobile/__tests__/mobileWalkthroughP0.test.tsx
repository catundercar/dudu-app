import { DRAFTS_STORAGE_KEY } from '../../../domain/composer';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import { AppProvider } from '../../../state/AppContext';
import { MobilePairView, MobileShell, mobileHostAdapter, readMobileKeyboardMetrics, type MobilePairPrefill } from '../index';
import { MarkdownContent } from '../../shared/MarkdownContent';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const host = { id: 'host-a', name: 'host-a', url: 'https://host-a.example', online: true };
const project = { name: 'pm-project-a', slug: 'project-a', repo: '/work/project-a', status: 'idle' };
let root: Root;
let container: HTMLDivElement;

function control<T extends HTMLElement>(id: string) {
  const el = container.querySelector<T>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`Missing control: ${id}`);
  return el;
}

async function edit(id: string, value: string) {
  const el = control<HTMLInputElement | HTMLTextAreaElement>(id);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/ledger', pms: [project], tasks: [], events: [] });
  vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
  vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('applies each pairing prefill once and submits a new code with the edited address and device name', async () => {
  vi.spyOn(mobileHostAdapter, 'discoverLocalHosts').mockResolvedValue([]);
  vi.spyOn(mobileHostAdapter, 'getDetectedLocalIps').mockReturnValue([]);
  const pair = vi.spyOn(mobileHostAdapter, 'pairWithGateway').mockResolvedValue(host);
  const render = (prefill: MobilePairPrefill) => act(async () => root.render(
    <React.StrictMode>
      <MobilePairView hosts={[]} activeHostId={null} connectionStatus="offline" prefill={prefill}
        theme="paper" lang="en" onToggleLang={vi.fn()} onCycleTheme={vi.fn()} onPaired={vi.fn()}
        onSelectHost={vi.fn()} onRemoveHost={vi.fn()} />
    </React.StrictMode>,
  ));
  const first = { nonce: 1, url: host.url, code: '12345678', name: host.name };
  await render(first);
  await edit('pair-url-input', 'https://host-b.example');
  await edit('pair-device-input', 'device-b');
  await edit('pair-host-name-input', 'host-b');
  await render({ ...first });
  expect(control<HTMLInputElement>('pair-url-input').value).toBe('https://host-b.example');
  expect(control<HTMLInputElement>('pair-host-name-input').value).toBe('host-b');
  const next = { nonce: 2, code: '87654321', autoSubmit: true };
  await render(next);
  await render({ ...next });
  expect(pair).toHaveBeenCalledTimes(1);
  expect(pair).toHaveBeenCalledWith(expect.objectContaining({
    url: 'https://host-b.example', deviceName: 'device-b', code: next.code,
  }));
});

it('uses the fixed layout height when the inner and visual viewports resize independently', () => {
  vi.stubGlobal('innerHeight', 624);
  vi.stubGlobal('visualViewport', { height: 508, offsetTop: 220, pageTop: 220 });
  const clientHeight = vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(844);
  expect(readMobileKeyboardMetrics().fixedBottomInset).toBe(336);
  clientHeight.mockReturnValue(624);
  expect(readMobileKeyboardMetrics().fixedBottomInset).toBe(116);
  clientHeight.mockReturnValue(508);
  expect(readMobileKeyboardMetrics().fixedBottomInset).toBe(0);
});

const input = () => control<HTMLTextAreaElement>('mobile-composer-textarea');
const click = (id: string) => act(async () => control(id).click());
const open = () => click('mobile-project-card-pm-project-a');
const back = () => click('mobile-back-btn');

async function mountConversation() {
  let activeHost = host.id;
  let epoch = 0;
  const connections = new Set<Parameters<typeof tauriBridge.onConnectionStatusChange>[0]>();
  vi.spyOn(tauriBridge, 'onConnectionStatusChange').mockImplementation(fn => {
    connections.add(fn);
    return () => { connections.delete(fn); };
  });
  const hostChanges = new Set<(id: string, epoch: number) => void>();
  vi.spyOn(tauriBridge, 'onActiveHostChange').mockImplementation(fn => {
    hostChanges.add(fn);
    return () => { hostChanges.delete(fn); };
  });
  vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => activeHost);
  vi.spyOn(tauriBridge, 'getActiveHostEpoch').mockImplementation(() => epoch);
  vi.spyOn(mobileHostAdapter, 'listRemoteHosts').mockResolvedValue([host]);
  vi.spyOn(mobileHostAdapter, 'getConnectionStatus').mockResolvedValue('connected');
  await act(async () => root.render(<AppProvider><MobileShell /></AppProvider>));
  await open();
  return (id: string, nextEpoch = epoch + 1) => act(async () => {
    activeHost = id;
    epoch = nextEpoch;
    for (const notify of hostChanges) notify(id, epoch);
    for (const notify of connections) notify('connected');
  });
}

it('keeps one pending or failed send across home navigation, retries its ID and clears it on host change', async () => {
  let fail!: (reason: Error) => void;
  const send = vi.spyOn(tauriBridge, 'pmExec')
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockRejectedValue(new Error('delivery failed'));
  const switchHost = await mountConversation();
  await edit('mobile-composer-textarea', 'message-a');
  await click('mobile-send-btn');
  await edit('mobile-composer-textarea', 'next draft');
  await edit('mobile-composer-textarea', '');
  await back();
  await open();
  expect(input().value).toBe('');
  expect(control('mobile-conversation-scroll').textContent).toContain('message-a');
  await back();
  await act(async () => fail(new Error('delivery failed')));
  await open();
  expect(input().value).toBe('');
  const retries = () => container.querySelectorAll<HTMLButtonElement>('[data-testid^="mobile-retry-pending:"]');
  expect(retries()).toHaveLength(1);
  await edit('mobile-composer-textarea', 'another draft');
  await act(async () => retries()[0].click());
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(retries()).toHaveLength(1);
  expect(input().value).toBe('another draft');

  await back();
  await switchHost('host-b');
  await open();
  expect(control('mobile-conversation-scroll').textContent).not.toContain('message-a');
  expect(retries()).toHaveLength(0);
  expect(input().value).toBe('');
  await edit('mobile-composer-textarea', 'draft-b');
  await back();
  await switchHost('host-a');
  await open();
  expect(input().value).toBe('another draft');
});

it.each([
  ['host ID changes before the epoch notification', [['host-b', 0]]],
  ['switch away and back', [['host-b', 1], ['host-a', 2]]],
  ['same session', []],
] as const)('binds legacy send fallback to the originating session: %s', async (_name, changes) => {
  let finish!: () => void;
  const send = vi.spyOn(tauriBridge, 'pmExec')
    .mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ code: 2, stderr: 'unrecognized arguments: --msg-id', stdout: '' });
    }))
    .mockResolvedValue({ code: 0, stderr: '', stdout: '{}' });
  const terminalSend = vi.spyOn(tauriBridge, 'hcSend');
  const switchHost = await mountConversation();
  await edit('mobile-composer-textarea', 'message-a');
  await click('mobile-send-btn');
  await back();
  for (const [id, epoch] of changes) await switchHost(id, epoch);
  await act(async () => finish());
  expect(send).toHaveBeenCalledTimes(changes.length ? 1 : 2);
  if (!changes.length) {
    const first = send.mock.calls[0][0];
    expect(send.mock.calls[1][0]).toEqual([
      'project', 'send', 'project-a', '--client-msg-id', first[first.indexOf('--msg-id') + 1], '--', 'message-a',
    ]);
  }
  expect(terminalSend).not.toHaveBeenCalled();
});

it('stops before terminal fallback when the legacy request settles after switching hosts', async () => {
  vi.mocked(tauriBridge.pmState).mockResolvedValue({
    home: '/ledger', pms: [{ ...project, terminal: 'term-a' }], tasks: [], events: [],
  });
  let rejectLegacy!: () => void;
  const send = vi.spyOn(tauriBridge, 'pmExec')
    .mockResolvedValueOnce({ code: 2, stderr: 'unrecognized arguments: --msg-id', stdout: '' })
    .mockImplementationOnce(() => new Promise(resolve => {
      rejectLegacy = () => resolve({ code: 1, stderr: 'delivery failed', stdout: '' });
    }));
  const terminalSend = vi.spyOn(tauriBridge, 'hcSend');
  const switchHost = await mountConversation();
  await edit('mobile-composer-textarea', 'message-a');
  await click('mobile-send-btn');
  expect(send).toHaveBeenCalledTimes(2);
  await back();
  await switchHost('host-b');
  await act(async () => rejectLegacy());
  expect(terminalSend).not.toHaveBeenCalled();
});

it('keeps delivering and retrying when draft storage rejects writes', async () => {
  const values = new Map<string, string>();
  let deny = false;
  let rejected = 0;
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (deny && key === DRAFTS_STORAGE_KEY) {
        rejected++;
        throw new DOMException('Storage unavailable', 'QuotaExceededError');
      }
      values.set(key, value);
    },
    removeItem: (key: string) => values.delete(key),
  });
  const send = vi.spyOn(tauriBridge, 'pmExec')
    .mockRejectedValueOnce(new Error('delivery failed'))
    .mockResolvedValue({ code: 0, stderr: '', stdout: '{}' });
  await mountConversation();
  await edit('mobile-composer-textarea', 'message-a');
  deny = true;
  await click('mobile-send-btn');
  expect(send).toHaveBeenCalledTimes(1);
  expect(rejected).toBeGreaterThan(0);
  await back();
  await open();
  expect(input().value).toBe('');
  const retry = container.querySelector<HTMLButtonElement>('[data-testid^="mobile-retry-pending:"]');
  expect(retry).toBeTruthy();
  await act(async () => retry!.click());
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  deny = false;
  await edit('mobile-composer-textarea', 'draft-b');
  expect(values.get(DRAFTS_STORAGE_KEY)).toContain('draft-b');
});

it('routes Markdown web links including raw blank targets to the native URL handler once', async () => {
  const postMessage = vi.fn();
  vi.stubGlobal('webkit', { messageHandlers: { duduNativeUi: { postMessage } } });
  const popup = vi.spyOn(window, 'open').mockReturnValue(null);
  const url = 'https://example.org/guide';
  const markdown = `[Guide](${url})\n\n<div><a href="${url}" target="_blank">Open guide</a></div>`;
  await act(async () => root.render(<AppProvider><MarkdownContent allowHtml markdown={markdown} /></AppProvider>));
  const links = container.querySelectorAll<HTMLAnchorElement>('a');
  expect(links).toHaveLength(2);
  for (const link of links) await act(async () => link.click());
  expect(postMessage.mock.calls).toEqual([[{ action: 'openUrl', url }], [{ action: 'openUrl', url }]]);
  expect(popup).not.toHaveBeenCalled();
});
