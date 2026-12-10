import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayHttpError } from '../../../bridge/remote';
import tauriBridge from '../../../bridge/tauri';
import type { HcTerminal, LedgerEvent, PmRecord } from '../../../bridge/types';
import { clearDraft, draftKey, saveDraft } from '../../../domain';
import { AppProvider, useApp, type AppContextValue } from '../../../state/AppContext';
import { clearMobileProjectEventsCache, MobileConversationView } from '../../mobile/MobileConversationView';
import { ProjectConversationView } from '../ProjectConversationView';
import { REPLY_IDLE_GRACE_MS } from '../usePmConversationSends';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe.each(['desktop', 'mobile'])('%s PM reply indicator', platform => {
  let container: HTMLDivElement;
  let root: Root;
  let app: AppContextValue;
  let events: LedgerEvent[];
  let inbox: Record<string, unknown>[];
  let term: HcTerminal;
  let project: PmRecord;
  let phaseV2: string | undefined;
  let showConversation: (show: boolean) => void;
  let msgId: string;
  const projectDraftKey = () => draftKey('pm', 'remote-a/pm-project-a',
    platform === 'mobile' ? tauriBridge.getActiveHostId() : undefined);
  const sendSelector = platform === 'desktop' ? 'composer-send-btn' : 'mobile-send-btn';
  const sendButton = () => container.querySelector<HTMLButtonElement>(`[data-testid="${sendSelector}"]`)!;
  const footer = () => container.querySelector(platform === 'desktop'
    ? '[data-testid="pm-working-footer"]' : '[data-testid="mobile-conversation-scroll"] .breathing-dots');
  const notice = () => container.querySelector('[role="status"]')?.textContent;

  beforeEach(async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T12:00:00Z') });
    msgId = '';
    phaseV2 = undefined;
    clearMobileProjectEventsCache();
    clearDraft(projectDraftKey());
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    events = [{ seq: 1, type: 'pm', text: 'Earlier reply' }];
    inbox = [];
    project = { name: 'pm-project-a', slug: 'project-a', repo: '/project-a', terminal: 'term-a', status: 'done' };
    term = { address: 'remote-a/term-a', state: 'live', status: { state: 'done' }, turn: 1,
      labels: { pm: 'project-a' }, argv: [], cwd: '/project-a', created_ms: 1 };
    const local = { home: '/ledger', lang: 'en', pms: [], tasks: [], events: [] };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(local);
    const secondProject = { name: 'pm-project-b', slug: 'project-b', repo: '/project-b', status: 'idle' };
    const turn2 = () => ({ inbox: [...inbox], ...(phaseV2 ? { turn: { phase: phaseV2 } } : {}) });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockImplementation(async () => ({
      'remote-a': { ...local, pms: [{ ...project, turn2: turn2() }, secondProject], events: [...events] },
    }));
    vi.spyOn(tauriBridge, 'hcTerminals').mockImplementation(async () => ({ terminals: [{ ...term }], machines: [] }));
    vi.spyOn(tauriBridge, 'hcRead').mockResolvedValue({ text: 'Permission required', complete: true, how: 'screen' });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (query, args) => {
      if (query !== 'events') return {};
      return args?.[0] === 'project-b' ? { events: [] } : { events: [...events], turn2: turn2() };
    });
    vi.spyOn(tauriBridge, 'pmExec').mockImplementation(async args => {
      msgId = args[args.indexOf('--msg-id') + 1];
      return { code: 0, stdout: '{"status":"accepted"}', stderr: '' };
    });
    saveDraft(projectDraftKey(), { text: 'Question A', attachments: [], quotes: [] });
    function View() {
      app = useApp();
      const [show, setShow] = React.useState(true);
      showConversation = setShow;
      if (!show) return null;
      return platform === 'desktop' ? <ProjectConversationView /> : <MobileConversationView onBackToProjects={() => {}} />;
    }
    await act(async () => root.render(<AppProvider><View /></AppProvider>));
    expect(sendButton().disabled).toBe(false);
    await act(async () => sendButton().click());
    expect(msgId).toBeTruthy();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearDraft(projectDraftKey());
    clearMobileProjectEventsCache();
  });

  async function poll() {
    await act(async () => { await Promise.all([app.refreshRemote(), app.refreshTerminals()]); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  }

  const stopButton = () => container.querySelector<HTMLButtonElement>(
    platform === 'desktop' ? '[data-testid="interrupt-btn"]' : '[data-testid="mobile-interrupt-btn"]',
  );

  it('sends one scoped Escape request while busy, waits for idle, and enables the next turn', async () => {
    let finish!: () => void;
    const stop = vi.spyOn(tauriBridge, 'pmStopTurn').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    expect(stopButton()).toBeNull();
    term.status = { state: 'busy' };
    await poll();
    // P1-2: empty input while working hides redundant disabled send button
    expect(container.querySelector(`[data-testid="${sendSelector}"]`)).toBeNull();
    await act(async () => { stopButton()!.click(); stopButton()!.click(); });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls[0][0]).toMatchObject({ project: 'project-a', machine: 'remote-a', terminal: 'remote-a/term-a', turn: 1 });
    expect(stopButton()!.textContent).toContain('Stopping');
    await act(async () => finish());
    expect(stopButton()!.disabled).toBe(true);
    term.status = { state: 'idle' };
    await poll();
    expect(stopButton()).toBeNull();
    expect(sendButton()).toBeTruthy();
    term.status = { state: 'working' };
    term.turn = 2;
    await poll();
    expect(stopButton()!.disabled).toBe(false);
  });

  it.each(['stalled', 'submitted'])('can stop an active %s phase without hc status', async phase => {
    const stop = vi.spyOn(tauriBridge, 'pmStopTurn').mockResolvedValue();
    term.status = null;
    project.turn = { phase: phase === 'stalled' ? 'stalled' : 'working', turn_seq: 12 };
    if (phase === 'submitted') phaseV2 = phase;
    await poll();
    expect(stopButton()).toBeTruthy();
    await act(async () => stopButton()!.click());
    expect(stop.mock.calls[0][0]).toMatchObject({ project: 'project-a', turnSeq: 12 });
    term.status = { state: 'idle' };
    await poll();
    expect(stopButton()).toBeNull();
  });

  it('shows upgrade and delivery errors for an active tool, and lets the user retry', async () => {
    const stop = vi.spyOn(tauriBridge, 'pmStopTurn')
      .mockRejectedValueOnce(new GatewayHttpError(404, 'API route not found'))
      .mockRejectedValueOnce(new Error('PM host is offline'));
    term.status = null;
    phaseV2 = 'tool';
    await poll();
    await act(async () => stopButton()!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Update the gateway');
    expect(stopButton()!.disabled).toBe(false);
    await act(async () => stopButton()!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('PM host is offline');
    expect(stop.mock.calls[0][0].requestId).toBe(stop.mock.calls[1][0].requestId);
    term.status = { state: 'idle' };
    await poll();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(stopButton()).toBeNull();
  });

  it('ignores a late stop failure after the PM starts another turn', async () => {
    let fail!: (error: Error) => void;
    vi.spyOn(tauriBridge, 'pmStopTurn').mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    term.status = { state: 'running_tool' };
    await poll();
    await act(async () => stopButton()!.click());
    term.turn = 2;
    await poll();
    await act(async () => fail(new Error('old request')));
    expect(stopButton()!.disabled).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  async function elapse(ms: number) {
    await act(async () => { vi.advanceTimersByTime(ms); });
  }

  async function echo() {
    events.push({ seq: 2, type: 'user', msg_id: msgId, text: 'Question A', at_ms: Date.now() });
    await poll();
    expect(container.textContent?.split('Question A')).toHaveLength(2);
    expect(footer()).toBeTruthy();
  }

  async function sendNext(text: string) {
    const input = container.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => sendButton().click());
  }

  it.each(['accepted', 'queued', 'delivered', 'hcSend'])(
    'clears the in-flight row on %s ACK while event refresh is still pending', async route => {
      let acknowledge!: () => void;
      const success = () => new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
        acknowledge = () => resolve({ code: 0, stdout: JSON.stringify({ status: route, seq: 7, offset: 128 }), stderr: '' });
      });
      const command = vi.mocked(tauriBridge.pmExec).mockImplementationOnce(async args => {
        msgId = args[args.indexOf('--msg-id') + 1];
        return route === 'hcSend' ? { code: 1, stdout: '', stderr: 'unsupported command' } : success();
      });
      const direct = vi.spyOn(tauriBridge, 'hcSend').mockImplementation(success);
      vi.mocked(tauriBridge.pmProjectQuery).mockImplementation(() => new Promise(() => {}));
      const chat = app.projectChats.get('project-a', 'remote-a', '/ledger');
      const pending = () => chat.getSnapshot().sends.pending.find(row => row.clientMsgId === msgId);
      const row = () => container.querySelector(`[data-item-key="pending:${msgId}"]`)?.textContent;
      await sendNext('Second question');
      expect(pending()).toMatchObject({ status: 'sending', inFlight: true });
      expect(row()).toContain('Sending…');
      await act(async () => acknowledge());
      expect(row()).not.toContain('Sending…');
      expect(row()).not.toContain('Read');
      const queue = route === 'accepted' || route === 'queued';
      expect(row()).toContain(queue ? 'Queued' : 'Delivered');
      expect(pending()).toMatchObject({
        inFlight: false, status: queue ? 'queued' : 'delivered',
        ...(route === 'hcSend' ? {} : { seq: 7, offset: 128 }),
      });
      expect(command).toHaveBeenCalledTimes(2);
      expect(direct).toHaveBeenCalledTimes(route === 'hcSend' ? 1 : 0);
    },
  );

  it('keeps a consumption receipt that arrives before the send ACK', async () => {
    let finish!: () => void;
    vi.mocked(tauriBridge.pmExec).mockImplementationOnce(args => {
      msgId = args[args.indexOf('--msg-id') + 1];
      return new Promise(resolve => { finish = () => resolve({ code: 0, stdout: '{"status":"queued"}', stderr: '' }); });
    });
    term.status = { state: 'working' };
    await poll();
    await sendNext('Busy question');
    const row = () => container.querySelector(`[data-item-key="pending:${msgId}"]`)?.textContent;
    expect(row()).toContain('Sending…');
    inbox = [{ id: msgId, state: 'consumed' }];
    await poll();
    expect(row()).toContain('Read');
    await act(async () => finish());
    expect(row()).toContain('Read');
    expect(row()).not.toContain('Sending…');
    expect(app.projectChats.get('project-a', 'remote-a', '/ledger').getSnapshot().sends.pending
      .find(p => p.clientMsgId === msgId)).toMatchObject({ status: 'received', inFlight: false });
  });

  it.each(['CLI', 'RPC'])('shows an explicit %s endpoint failure without attempting a second delivery', async channel => {
    const direct = vi.spyOn(tauriBridge, 'hcSend');
    const exec = vi.mocked(tauriBridge.pmExec);
    if (channel === 'RPC') exec.mockRejectedValueOnce(new GatewayHttpError(410, 'endpoint_gone'));
    else exec.mockResolvedValueOnce({ code: 1, stdout: '', stderr: '{"error":{"kind":"endpoint_gone"}}' });
    await sendNext('Unavailable terminal');
    expect(container.textContent).toContain('Terminal unavailable');
    expect(container.textContent).not.toContain('Sending…');
    expect(direct).not.toHaveBeenCalled();
  });

  it('keeps the echoed row through queue, endpoint loss, terminal input and actual consumption', async () => {
    term.status = { state: 'working' };
    inbox = [{ id: msgId, state: 'accepted' }];
    await echo();
    expect(container.textContent).toContain('Waiting for PM');
    for (const state of ['accepted', 'typed']) {
      inbox = [{ id: msgId, state, reason: 'endpoint_gone' }];
      await poll();
      expect(container.textContent).toContain('Terminal unavailable');
      expect(container.textContent).not.toContain('Read');
    }
    inbox = [{ id: msgId, state: 'typed' }, { id: 'other', state: 'consumed' }];
    await poll();
    expect(container.textContent).toContain('Waiting for PM');
    expect(container.textContent).not.toContain('Read');
    inbox = [{ id: msgId, state: 'answered', consumed_ms: 0 }];
    await poll();
    expect(container.textContent).not.toContain('Read');
    inbox = [{ id: msgId, state: 'consumed' }];
    await poll();
    expect(container.textContent).toContain('Read');
    expect(container.textContent?.split('Question A')).toHaveLength(2);
    expect(tauriBridge.pmExec).toHaveBeenCalledTimes(1);
  });

  it.each([{ seq: 6 }, { offset: 60 }])('rebinds an early same-text echo to the ACK position %j', async position => {
    let finish!: () => void;
    vi.mocked(tauriBridge.pmExec).mockImplementationOnce(args => {
      msgId = args[args.indexOf('--msg-id') + 1];
      return new Promise(resolve => { finish = () => resolve({
        code: 0, stdout: JSON.stringify({ msg_id: msgId, status: 'accepted', ...position }), stderr: '',
      }); });
    });
    await sendNext('Repeated question');
    events.push({ seq: 5, offset: 50, type: 'user', text: 'Repeated question' });
    await poll();
    const rows = () => Array.from(container.querySelectorAll('[data-item-key^="user:"]'))
      .filter(el => el.textContent?.includes('Repeated question'));
    expect(rows()).toHaveLength(1);
    await act(async () => finish());
    expect(rows()[0].textContent).not.toContain('Queued');
    const pending = container.querySelector(`[data-item-key="pending:${msgId}"]`);
    expect(pending?.textContent).toContain('Queued');
    events.push({ seq: 6, offset: 60, type: 'user', text: 'Repeated question' });
    inbox = [{ id: msgId, state: 'consumed' }];
    await poll();
    expect(rows()).toHaveLength(2);
    expect(rows()[0].textContent).not.toContain('Read');
    expect(rows()[1].textContent).toContain('Read');
    expect(container.querySelector(`[data-item-key="pending:${msgId}"]`)).toBeNull();
  });

  it('offers a manual retry after a direct send stays unconfirmed for 180 idle seconds', async () => {
    vi.mocked(tauriBridge.pmExec).mockImplementationOnce(async args => {
      msgId = args[args.indexOf('--msg-id') + 1];
      return { code: 1, stdout: '', stderr: 'unsupported command' };
    });
    const direct = vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    await sendNext('Direct question');
    const id = msgId;
    const row = () => container.querySelector(`[data-item-key="pending:${id}"]`)!;
    expect(row().textContent).toContain('Delivered');
    await elapse(180_000);
    expect(row().textContent).toContain('never showed up in the conversation');
    expect(direct).toHaveBeenCalledTimes(1);
    const retry = Array.from(row().querySelectorAll('button')).find(b => b.textContent === 'Resend');
    expect(retry).toBeTruthy();
    await act(async () => retry!.click());
    expect(vi.mocked(tauriBridge.pmExec).mock.lastCall?.[0]).toContain(id);
    expect(row().textContent).toContain('Queued');
  });

  it.each(['reply', 'answered', 'both'])('withdraws the pickup label on explicit %s without inventing a read', async evidence => {
    term.status = { state: 'working' };
    inbox = [{ id: msgId, state: 'typed' }, { id: 'another-message', state: 'answered' }];
    events.push({ seq: 3, type: 'user', text: 'Question A', msg_id: msgId },
      { seq: 4, type: 'pm', reply_to: 'another-message', text: 'Unrelated reply' });
    await poll();
    const row = () => container.querySelector('[data-item-key^="user:"]')!.textContent;
    expect(row()).toContain('Waiting for PM');
    if (evidence !== 'answered') events.push({ seq: 5, type: 'pm', reply_to: msgId, text: 'Reply A' });
    if (evidence !== 'reply') inbox = [{ id: msgId, state: 'answered', consumed_ms: 0 }];
    await poll();
    expect(row()).not.toContain('Waiting for PM');
    expect(row()).not.toContain('Read');
    inbox = [{ id: msgId, state: 'answered', consumed_ms: Date.now() }];
    await poll();
    expect(row()).toContain('Read');
  });

  it('hides settled delivery stamps on older historical user bubbles once newer messages exist', async () => {
    const first = msgId;
    events.push(
      { seq: 2, type: 'user', msg_id: first, text: 'Question A' },
      { seq: 3, type: 'pm', reply_to: first, text: 'Answer A' },
    );
    await poll();
    await sendNext('Question B');
    const second = msgId;
    events.push({ seq: 4, type: 'user', msg_id: second, text: 'Question B' });
    inbox = [
      { id: first, state: 'answered', consumed_ms: Date.now() - 5000 },
      { id: second, state: 'consumed', consumed_ms: Date.now() },
    ];
    await poll();
    const userRows = Array.from(container.querySelectorAll('[data-item-key^="user:"]'));
    expect(userRows).toHaveLength(2);
    expect(userRows[0].textContent).not.toContain('Read');
    expect(userRows[0].textContent).not.toContain('Delivered');
    expect(userRows[1].textContent).toContain('Read');
  });

  it('recognizes an answered send ACK without a consumption timestamp', async () => {
    term.status = { state: 'working' };
    await poll();
    vi.mocked(tauriBridge.pmExec).mockImplementationOnce(async args => {
      msgId = args[args.indexOf('--msg-id') + 1];
      return { code: 0, stdout: '{"status":"delivered","state":"answered","consumed_ms":0}', stderr: '' };
    });
    await sendNext('Already handled');
    const row = container.querySelector(`[data-item-key="pending:${msgId}"]`)!.textContent;
    expect(row).toContain('Delivered');
    expect(row).not.toContain('Waiting for PM');
    expect(row).not.toContain('Read');
  });

  async function sendLegacyMessage() {
    events.push({ seq: 2, type: 'pm', msg_id: msgId, text: 'Answer A' });
    await poll();
    vi.mocked(tauriBridge.pmExec).mockImplementationOnce(async args => {
      msgId = args[args.indexOf('--msg-id') + 1];
      return { code: 0, stdout: '{"status":"delivered"}', stderr: '' };
    });
    await sendNext('Legacy question');
  }

  it.each([true, false])('reconciles mixed replies with an intermediate poll=%s', async intermediatePoll => {
    await echo();
    const first = msgId;
    await sendNext('Question B');
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question B' },
      { seq: 4, type: 'pm', text: 'Answer B' });
    if (intermediatePoll) {
      await poll();
      expect(footer()).toBeTruthy();
    }
    events.push({ seq: 5, type: 'pm', reply_to: first, text: 'Answer A' });
    await poll();
    expect(container.textContent).toContain('Answer A');
    expect(container.textContent).toContain('Answer B');
    expect(footer()).toBeNull();
  });

  it('settles a coalesced user echo after its single reply', async () => {
    const first = msgId;
    await sendNext('Question B');
    expect(msgId).not.toBe(first);
    const now = Date.now();
    inbox = [first, msgId].map(id => ({ kind: 'user', id, state: 'consumed', consumed_ms: now }));
    events.push({ seq: 2, type: 'user', text: 'Question A\nQuestion B', msg_ids: [first, msgId], at_ms: now });
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 3, type: 'pm', text: 'Answer to both questions', at_ms: now + 1000 });
    await poll();
    expect(container.textContent).toContain('Answer to both questions');
    expect(footer()).toBeNull();
  });

  it.each(['answered', 'typed', 'absent'])('settles two untagged replies in sequence with a %s mailbox snapshot', async state => {
    const minute = Date.UTC(2026, 0, 1, 12, 0);
    const stamp = (delta: number) => ({
      at_ms: minute + delta, at: new Date(minute + delta).toISOString().slice(0, 19).replace('T', ' '), tz: '+00:00',
    });
    const first = msgId;
    events.push({ seq: 11, type: 'user', source: 'ui', env_id: 'env-a', msg_id: first, text: 'Question A', ...stamp(46_880) });
    await poll();
    await sendNext('Question B');
    events.push({ seq: 12, type: 'user', source: 'ui', env_id: 'env-b', msg_id: msgId, text: 'Question B', ...stamp(78_296) });
    inbox = state === 'absent' ? [] : [
      { kind: 'user', id: first, env_id: 'env-a', state, consumed_ms: state === 'answered' ? minute + 48_154 : 0 },
      { kind: 'user', id: msgId, env_id: 'env-b', state, consumed_ms: state === 'answered' ? minute + 79_609 : 0 },
    ];
    events.push({ seq: 13, type: 'pm', by: 'pm-a', text: 'Answer A', ...stamp(47_000) });
    await poll();
    expect(container.textContent).toContain('Answer A');
    expect(container.textContent).toContain('Waiting for a reply…');
    events.push({ seq: 14, type: 'pm', by: 'pm-a', text: 'Answer B', ...stamp(79_000) });
    await poll();
    expect(container.textContent).toContain('Answer B');
    expect(footer()).toBeNull();
  });

  it('uses an untagged reply only once across polls and a new send', async () => {
    await echo();
    await sendNext('Question B');
    const second = msgId;
    events.push({ seq: 3, type: 'user', msg_id: second, text: 'Question B' },
      { seq: 4, type: 'pm', text: 'Answer A' });
    await poll();
    expect(footer()).toBeTruthy();
    await sendNext('Question C');
    const third = msgId;
    events.push({ seq: 5, type: 'user', msg_id: third, text: 'Question C' },
      { seq: 6, type: 'pm', reply_to: third, text: 'Answer C' });
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 7, type: 'pm', text: 'Answer B' });
    await poll();
    expect(footer()).toBeNull();
    inbox = [{ id: second, state: 'accepted' }];
    await poll();
    expect(footer()).toBeNull();
  });

  it('reassigns earlier untagged replies after another send and a tail refresh', async () => {
    await echo();
    const first = msgId;
    await sendNext('Question B');
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question B' },
      { seq: 4, type: 'pm', text: 'First untagged reply' });
    await poll();
    expect(footer()).toBeTruthy();
    await sendNext('Question C');
    events.push({ seq: 5, type: 'user', msg_id: msgId, text: 'Question C' },
      { seq: 6, type: 'pm', text: 'Second untagged reply' });
    await poll();
    expect(footer()).toBeTruthy();
    events = [{ seq: 7, type: 'pm', reply_to: first, text: 'Explicit answer A' }];
    await poll();
    expect(footer()).toBeNull();
  });

  it('gives one untagged reply to the whole coalesced echo while a separate echo still waits', async () => {
    const first = msgId;
    await sendNext('Question B');
    events.push({ seq: 2, type: 'user', msg_ids: [first, msgId], text: 'Question A\nQuestion B' });
    await poll();
    await sendNext('Question C');
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question C' },
      { seq: 4, type: 'pm', text: 'Batch reply' });
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 5, type: 'pm', text: 'Separate reply' });
    await poll();
    expect(footer()).toBeNull();
  });

  it('keeps a reply without a sequence unconfirmed while the consumption receipt is missing', async () => {
    await echo();
    events.push({ type: 'pm', text: 'Finishing previous turn', at_ms: Date.now() });
    await poll();
    expect(footer()).toBeTruthy();
    inbox = [{ id: msgId, state: 'accepted' }];
    await poll();
    expect(footer()).toBeTruthy();
    inbox = [{ id: msgId, state: 'consumed' }];
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 4, type: 'pm', text: 'Answer A' });
    await poll();
    expect(footer()).toBeNull();
  });

  it('keeps a working remote terminal thinking without a turn counter or heartbeat', async () => {
    term.status = { state: 'working' };
    delete term.turn;
    await echo();
    await elapse(REPLY_IDLE_GRACE_MS + 1);
    expect(footer()).toBeTruthy();
    expect(notice()).toBeUndefined();
  });

  it('keeps a working turn thinking with a frozen heartbeat and a lagging terminal poll', async () => {
    project.turn = { phase: 'working', last_activity_ms: Date.now() };
    await echo();
    await elapse(REPLY_IDLE_GRACE_MS + 1);
    expect(footer()).toBeTruthy();
    expect(container.textContent).not.toContain('Waiting for a reply…');
    expect(notice()).toBeUndefined();
  });

  it('review: delayed terminal turn counter catches up after the reply', async () => {
    project.turn = { turn_seq: 2, phase: 'working', last_activity_ms: Date.now() };
    term.status = { state: 'working' };
    await echo();
    events.push({ seq: 3, type: 'pm', msg_id: msgId, text: 'Answer A' });
    await poll();
    expect(footer()).toBeNull();
    term.turn = 2;
    await poll();
    expect(footer()).toBeNull();
    project.turn = { turn_seq: 3, phase: 'working', last_activity_ms: Date.now() };
    await poll();
    expect(footer()).toBeTruthy();
  });

  it('review: older send keeps its failure notice when the newer send gets a reply', async () => {
    await echo();
    const first = msgId;
    await sendNext('Question B');
    expect(msgId).not.toBe(first);
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question B' },
      { seq: 4, type: 'pm', msg_id: msgId, text: 'Answer B' });
    inbox = [{ id: first, state: 'failed' }];
    await poll();
    expect(footer()).toBeNull();
    expect(container.textContent).toContain('PM could not process the message');
  });

  it('revises a sequence-less ordering match when the mailbox later identifies the message as unread', async () => {
    await sendLegacyMessage();
    events.push({ seq: 3, type: 'user', text: 'Legacy question' },
      { type: 'pm', text: 'Previous turn' });
    await poll();
    expect(footer()).toBeNull();
    inbox = [{ id: msgId, state: 'accepted' }];
    await poll();
    expect(footer()).toBeTruthy();
    inbox = [{ id: msgId, state: 'consumed' }];
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 5, type: 'pm', msg_id: msgId, text: 'Legacy answer' });
    await poll();
    expect(footer()).toBeNull();
  });

  it('requires a strictly later sequence even when timestamps disagree', async () => {
    const echoAt = Date.now();
    events = [{ seq: 10, type: 'user', msg_id: msgId, text: 'Question A', at_ms: echoAt }];
    inbox = [{ id: msgId, state: 'consumed' }];
    await poll();
    events.push({ seq: 9, type: 'pm', text: 'Older sequence', at_ms: echoAt + 1 },
      { seq: 10, type: 'pm', text: 'Same sequence', at_ms: echoAt + 2 });
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 11, type: 'pm', text: 'Actual reply', at_ms: echoAt - 1 });
    await poll();
    expect(footer()).toBeNull();
  });

  it('retains each failed message until it is dismissed or gets its own reply', async () => {
    await echo();
    const first = msgId;
    inbox = [{ id: first, state: 'failed' }];
    await poll();
    await sendNext('Question B');
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question B' });
    inbox.push({ id: msgId, state: 'failed' });
    await poll();
    const close = (text: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="Close · ${text}"]`);
    expect(close('Question A')).toBeTruthy();
    expect(close('Question B')).toBeTruthy();
    await act(async () => close('Question A')!.click());
    expect(close('Question A')).toBeNull();
    expect(close('Question B')).toBeTruthy();
    events.push({ seq: 4, type: 'pm', msg_id: msgId, text: 'Late reply B' });
    await poll();
    expect(close('Question B')).toBeNull();
    expect(footer()).toBeNull();
  });

  it('keeps one echoed bubble and waits across receipt stages and idle gaps until the matching reply', async () => {
    expect(footer()).toBeTruthy();
    inbox = [{ kind: 'user', id: msgId, state: 'accepted' }];
    await echo();
    for (const state of ['typed', 'consumed', 'answered']) {
      inbox = [{ kind: 'user', id: msgId, state }];
      await poll();
      expect(footer()).toBeTruthy();
    }
    events.push({ seq: 3, type: 'pm', msg_id: 'previous-id', text: 'Previous answer' },
      { seq: 4, type: 'pm', notice: true, text: 'New session' },
      { seq: 5, type: 'pm', after: 'deliver', text: 'Batch summary' });
    for (const state of ['working', 'idle', 'done', 'working']) {
      term.status = { state };
      await poll();
      expect(footer()).toBeTruthy();
    }
    events.push({ seq: 6, type: 'pm', msg_id: msgId, text: 'Answer A' });
    await poll();
    expect(container.textContent).toContain('Answer A');
    expect(footer()).toBeNull();
    term.turn = 2;
    await poll();
    expect(footer()).toBeTruthy();
  });

  it('keeps waiting when the receipt arrives before the echo, then handles an early tagged reply', async () => {
    inbox = [{ id: msgId, state: 'accepted' }];
    await poll();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(footer()).toBeTruthy();
    inbox = [{ id: msgId, state: 'typed' }];
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 2, type: 'pm', msg_id: msgId, text: 'Answer before echo' });
    await poll();
    expect(footer()).toBeNull();
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question A' });
    await poll();
    expect(footer()).toBeNull();
  });

  it('waits for both outstanding sends when replies with different ID fields arrive out of order', async () => {
    await echo();
    const first = msgId;
    vi.mocked(tauriBridge.pmExec).mockImplementationOnce(async args => {
      msgId = args[args.indexOf('--msg-id') + 1];
      return { code: 0, stdout: '{"status":"queued"}', stderr: '' };
    });
    await sendNext('Question B');
    expect(msgId).not.toBe(first);
    expect(footer()).toBeTruthy();
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question B' },
      { seq: 4, type: 'pm', reply_to: msgId, text: 'Answer B' });
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 5, type: 'pm', msg_id: first, text: 'Answer A' });
    await poll();
    expect(footer()).toBeNull();
  });

  it('ignores an older reply observed late while the new message is in the mailbox', async () => {
    inbox = [{ id: msgId, state: 'accepted' }];
    await echo();
    events.push({ seq: 1, type: 'pm', text: 'Previous turn', at_ms: Date.now() });
    await poll();
    expect(footer()).toBeTruthy();
    inbox = [{ id: msgId, state: 'consumed', consumed_ms: Date.now() + 1000 }];
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 4, type: 'pm', text: 'Answer A', at_ms: Date.now() + 2000 });
    await poll();
    expect(footer()).toBeNull();
  });

  it('recognizes an untagged user-turn reply in ledger order', async () => {
    await sendLegacyMessage();
    events.push({ seq: 3, type: 'user', text: 'Legacy question' });
    await poll();
    expect(footer()).toBeTruthy();
    events.push({ seq: 4, type: 'pm', text: 'Legacy answer' });
    await poll();
    expect(footer()).toBeNull();
  });

  it.each([
    ['offline', 'Offline'], ['blocked', 'Blocked'], ['error', 'PM could not process the message'],
    ['failed', 'PM could not process the message'], ['turn-blocked', 'Blocked'],
  ])('shows the %s state immediately after echo', async (state, label) => {
    await echo();
    if (state === 'failed') inbox = [{ kind: 'user', id: msgId, state }];
    else if (state === 'turn-blocked') project.turn = { phase: 'blocked' };
    else if (state === 'offline') {
      term.state = 'finished';
      project.status = 'offline';
    } else term.status = { state };
    await poll();
    expect(footer()).toBeNull();
    expect(notice()).toBe(label);
  });

  const delayNotice = 'No reply yet. The message may still be processing or queued.';

  it('trusts a submitted v2 turn over the unsupervised legacy projection until the terminal reports working', async () => {
    term.status = null;
    project.status = 'working';
    project.turn = { phase: 'working', health: 'unknown', started_ms: Date.now(), last_activity_ms: Date.now() };
    phaseV2 = 'submitted';
    await poll();
    expect(container.textContent).toContain('Waiting for a reply…');
    await elapse(REPLY_IDLE_GRACE_MS / 2);
    // Without supervision the legacy projection can synthesize a timestamp at each poll.
    project.turn = { phase: 'working', health: 'unknown', started_ms: Date.now(), last_activity_ms: Date.now() };
    await poll();
    await elapse(REPLY_IDLE_GRACE_MS / 2);
    expect(notice()).toBe(delayNotice);
    term.status = { state: 'working' };
    await poll();
    await elapse(REPLY_IDLE_GRACE_MS);
    expect(notice()).toBeUndefined();
    expect(footer()).toBeTruthy();
  });

  it('preserves the queue head deadline when switching projects before and after the hint', async () => {
    const switchTo = async (slug: string) => {
      // The mobile project picker unmounts the conversation on the way through its home screen.
      if (platform === 'mobile') await act(async () => showConversation(false));
      await act(async () => app.selectProject('remote-a/pm-' + slug));
      if (platform === 'mobile') await act(async () => showConversation(true));
      expect(app.activePm?.slug).toBe(slug);
    };
    await elapse(REPLY_IDLE_GRACE_MS / 2);
    await switchTo('project-b');
    expect(notice()).toBeUndefined();
    await elapse(REPLY_IDLE_GRACE_MS / 2 - 1);
    await switchTo('project-a');
    expect(footer()).toBeTruthy();
    expect(notice()).toBeUndefined();
    await elapse(1);
    expect(notice()).toBe(delayNotice);
    await switchTo('project-b');
    expect(notice()).toBeUndefined();
    await switchTo('project-a');
    expect(notice()).toBe(delayNotice);
    events.push({ seq: 2, type: 'pm', msg_id: msgId, text: 'Answer A' });
    await poll();
    expect(notice()).toBeUndefined();
    expect(footer()).toBeNull();
  });

  it('gives a sent but unstarted message an idle grace period and clears the hint on a late reply', async () => {
    // The send was accepted. The remote snapshot has neither an echo nor a turn heartbeat.
    await elapse(REPLY_IDLE_GRACE_MS - 1);
    expect(footer()).toBeTruthy();
    expect(notice()).toBeUndefined();
    await elapse(1);
    expect(footer()).toBeNull();
    expect(notice()).toBe(delayNotice);
    events.push({ seq: 2, type: 'pm', msg_id: msgId, text: 'Late answer' });
    await poll();
    expect(container.textContent).toContain('Late answer');
    expect(notice()).toBeUndefined();
    expect(footer()).toBeNull();
  });

  it('clears the hint on working and starts a fresh grace period when working ends', async () => {
    await echo();
    await elapse(REPLY_IDLE_GRACE_MS);
    expect(notice()).toBe(delayNotice);
    term.status = { state: 'working' };
    await poll();
    expect(notice()).toBeUndefined();
    expect(footer()).toBeTruthy();
    await elapse(REPLY_IDLE_GRACE_MS);
    term.status = { state: 'idle' };
    await poll();
    expect(notice()).toBeUndefined();
    await elapse(REPLY_IDLE_GRACE_MS);
    expect(notice()).toBe(delayNotice);
  });

  it('keeps an unconfirmed legacy delivery eligible for a reply when a slow terminal poll reports working', async () => {
    await sendLegacyMessage();
    await elapse(125_000);
    expect(notice()).toBeUndefined();
    expect(footer()).toBeTruthy();
    term.status = { state: 'working' };
    await poll();
    await elapse(REPLY_IDLE_GRACE_MS);
    expect(notice()).toBeUndefined();
    expect(footer()).toBeTruthy();
    events.push({ seq: 3, type: 'pm', msg_id: msgId, text: 'Legacy answer' });
    await poll();
    expect(footer()).toBeNull();
  });

  it('restarts the grace period on a receipt stage change without timestamps', async () => {
    inbox = [{ id: msgId, state: 'accepted' }];
    await echo();
    await elapse(REPLY_IDLE_GRACE_MS - 1000);
    inbox = [{ id: msgId, state: 'typed' }];
    await poll();
    await elapse(2000);
    expect(footer()).toBeTruthy();
    expect(notice()).toBeUndefined();
    await elapse(REPLY_IDLE_GRACE_MS);
    expect(notice()).toBe(delayNotice);
  });

  it('gives the next queued send its full wait after the earlier send gets a reply', async () => {
    await echo();
    const first = msgId;
    await sendNext('Question B');
    events.push({ seq: 3, type: 'user', msg_id: msgId, text: 'Question B' });
    await poll();
    await elapse(REPLY_IDLE_GRACE_MS);
    expect(notice()).toBe(delayNotice);
    events.push({ seq: 4, type: 'pm', msg_id: first, text: 'Answer A' });
    await poll();
    await elapse(REPLY_IDLE_GRACE_MS - 1000);
    expect(notice()).toBeUndefined();
    expect(footer()).toBeTruthy();
    await elapse(1000);
    expect(notice()).toBe(delayNotice);
  });

  it.each(['msg_id', 'untagged'] as const)(
    'auto-deduplicates a network-failed optimistic bubble once polling returns the delivered %s user event',
    async matchMode => {
      await echo();
      events.push({ seq: 3, type: 'pm', msg_id: msgId, text: 'Answer A' });
      await poll();

      let failedId = '';
      vi.mocked(tauriBridge.pmExec).mockImplementationOnce(async args => {
        failedId = args[args.indexOf('--msg-id') + 1];
        throw new Error(
          'network request failed (http://198.51.100.10:7341/api/v1/pm/exec): error sending request for url (http://198.51.100.10:7341/api/v1/pm/exec)',
        );
      });
      await sendNext('Drop glass effect for now');
      expect(failedId).toBeTruthy();

      const retrySelector = platform === 'desktop'
        ? `[data-testid="retry-send-pending:${failedId}"]`
        : `[data-testid="mobile-retry-pending:${failedId}"]`;
      const retryBtn = container.querySelector<HTMLButtonElement>(retrySelector);
      expect(retryBtn).toBeTruthy();
      expect(retryBtn!.style.whiteSpace).toBe('nowrap');
      expect(retryBtn!.style.flexShrink).toBe('0');
      expect(container.querySelector(`[data-item-key="pending:${failedId}"]`)).toBeTruthy();
      expect(container.textContent).toContain('network request failed');

      // Server actually received, read, and replied to the message despite the dropped HTTP response
      events.push(
        {
          seq: 4,
          type: 'user',
          ...(matchMode === 'msg_id' ? { msg_id: failedId } : {}),
          text: 'Drop glass effect for now',
          at_ms: Date.now() + 500,
        },
        { seq: 5, type: 'pm', ...(matchMode === 'msg_id' ? { reply_to: failedId } : {}), text: 'Understood, skipping it.' },
      );
      inbox = [{ id: failedId, kind: 'user', state: 'consumed', consumed_ms: Date.now() + 700 }];
      await poll();

      // Duplicate failed bubble, retry button, and stale failure banner must all be gone
      expect(container.querySelector(`[data-item-key="pending:${failedId}"]`)).toBeNull();
      expect(container.querySelector(retrySelector)).toBeNull();
      expect(container.textContent).not.toContain('network request failed');
      expect(container.textContent).not.toContain('PM could not process the message');
      expect(container.textContent?.split('Drop glass effect for now')).toHaveLength(2);
      expect(container.textContent).toContain('Understood, skipping it.');
      expect(footer()).toBeNull();
    },
  );

  it('retains a truly unsent failed bubble with non-wrapping resend and dismiss controls', async () => {
    await echo();
    events.push({ seq: 3, type: 'pm', msg_id: msgId, text: 'Answer A' });
    await poll();

    let failedId = '';
    vi.mocked(tauriBridge.pmExec).mockImplementationOnce(async args => {
      failedId = args[args.indexOf('--msg-id') + 1];
      throw new Error('network request failed (http://198.51.100.10:7341/api/v1/pm/exec)');
    });
    await sendNext('Never reached server');
    await poll();

    const retrySelector = platform === 'desktop'
      ? `[data-testid="retry-send-pending:${failedId}"]`
      : `[data-testid="mobile-retry-pending:${failedId}"]`;
    const dismissSelector = platform === 'desktop'
      ? `[data-testid="dismiss-send-pending:${failedId}"]`
      : `[data-testid="mobile-dismiss-pending:${failedId}"]`;

    const retryBtn = container.querySelector<HTMLButtonElement>(retrySelector);
    const dismissBtn = container.querySelector<HTMLButtonElement>(dismissSelector);
    expect(retryBtn).toBeTruthy();
    expect(dismissBtn).toBeTruthy();
    expect(retryBtn!.style.whiteSpace).toBe('nowrap');
    expect(retryBtn!.style.flexShrink).toBe('0');
    expect(container.querySelector(`[data-item-key="pending:${failedId}"]`)).toBeTruthy();

    await act(async () => dismissBtn!.click());
    expect(container.querySelector(`[data-item-key="pending:${failedId}"]`)).toBeNull();
    expect(container.querySelector(retrySelector)).toBeNull();
  });
});
