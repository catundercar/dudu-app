import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandResult } from '../../../bridge/types';
import tauriBridge from '../../../bridge/tauri';
import { draftKey, readDrafts, saveDraft } from '../../../domain';
import { AppProvider, useApp, type AppContextValue } from '../../../state/AppContext';
import { MobileConversationView } from '../../mobile/MobileConversationView';
import { ProjectConversationView } from '../ProjectConversationView';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe.each(['desktop', 'mobile'])('%s project quote scope', platform => {
  let container: HTMLDivElement;
  let root: Root;
  let app: AppContextValue;
  let hostId: string;
  const element = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
  const byId = (id: string) => element(`[data-testid="${id}"]`);
  const enter = (target: HTMLElement) => target.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', bubbles: true, cancelable: true,
  }));

  beforeEach(async () => {
    vi.stubGlobal('localStorage', window.sessionStorage);
    localStorage.clear();
    hostId = 'host-a';
    vi.spyOn(tauriBridge, 'getActiveHostId').mockImplementation(() => hostId);
    const pms = ['project-a', 'project-b'].map(slug => ({
      name: 'pm-' + slug, slug, repo: '/' + slug, terminal: 'term-a', status: 'idle',
    }));
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({ home: '/ledger', pms, tasks: [], events: [] });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async query => query === 'events'
      ? { events: [{ seq: 1, type: 'pm', text: 'Quoted paragraph' }] } : {});
    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({ code: 0, stdout: '{}', stderr: '' });
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    function View() {
      app = useApp();
      return platform === 'desktop' ? <ProjectConversationView /> : <MobileConversationView onBackToProjects={() => {}} />;
    }
    await act(async () => root.render(<React.StrictMode><AppProvider><View /></AppProvider></React.StrictMode>));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function openRemark() {
    const selector = platform === 'desktop' ? '[data-testid^="quote-message-btn-"]' : '[data-testid^="mobile-pm-quote-"]';
    await act(async () => element(selector).click());
  }

  async function queueRemark() {
    await openRemark();
    const input = byId('inline-remark-input');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Project note');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      if (platform === 'desktop') enter(input);
      else byId('inline-remark-confirm').click();
    });
    expect(byId('quote-chip-with-reply')).toBeTruthy();
  }

  it('restores only the selected project and clears queued items on host change', async () => {
    const key = draftKey('pm', 'pm-project-a', hostId);
    const mention = { key: 'doc-a', kind: 'doc' as const, trigger: '@' as const, label: 'Document A',
      target: 'document-a', wireText: '@document-a' };
    await act(async () => app.selectProject('pm-project-b'));
    saveDraft(key, { mentions: [mention], attachments: ['/project-a/file.txt'] });
    await act(async () => app.selectProject('pm-project-a'));
    await queueRemark();
    await openRemark();
    await act(async () => app.selectProject('pm-project-b'));
    expect(app.activePm?.slug).toBe('project-b');
    expect(container.textContent).not.toContain('file.txt');
    expect(container.textContent).not.toContain('Document A');
    expect(byId('inline-remark-popover')).toBeNull();
    expect(byId('quote-chip-edit-trigger')).toBeNull();
    await act(async () => app.selectProject('pm-project-a'));
    expect(container.textContent).toContain('file.txt');
    expect(container.textContent).toContain('Document A');
    await act(async () => byId('quote-chip-edit-trigger').click());
    expect((byId('quote-chip-edit-input') as HTMLTextAreaElement).value).toBe('Project note');
    for (hostId of ['host-b', 'host-a']) {
      await act(async () => app.refreshAll());
      expect(app.activePm?.slug).toBe('project-a');
      expect(byId('quote-chip-edit-trigger')).toBeNull();
      expect(readDrafts()[key]).toBeUndefined();
    }
  });

  if (platform === 'desktop') it('sends an annotated quote with a second Enter and an empty body', async () => {
    await queueRemark();
    const input = byId('composer-input') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');
    expect((byId('composer-send-btn') as HTMLButtonElement).disabled).toBe(false);
    expect(tauriBridge.pmExec).not.toHaveBeenCalled();
    await act(async () => { enter(input); });
    const args = vi.mocked(tauriBridge.pmExec).mock.calls[0][0];
    const wire = args.find(arg => arg.startsWith('--text='));
    expect(wire).toContain('Quoted paragraph');
    expect(wire).toContain('Project note');
  });

  function delayedResult() {
    let resolve!: (result: CommandResult) => void;
    const promise = new Promise<CommandResult>(done => { resolve = done; });
    return { promise, resolve };
  }

  function submit() {
    byId(platform === 'desktop' ? 'composer-send-btn' : 'mobile-send-btn').click();
  }

  function inputText(text: string) {
    const input = byId(platform === 'desktop' ? 'composer-input' : 'mobile-composer-textarea');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  it('keeps an old-host compatibility retry off the new host', async () => {
    const seen: string[] = [];
    const gate = delayedResult();
    vi.mocked(tauriBridge.pmExec)
      .mockImplementationOnce(async args => {
        expect(args.join(' ')).toContain('Project note');
        seen.push(hostId);
        return gate.promise;
      })
      .mockImplementation(async args => {
        if (args.some(arg => arg.includes('Project note'))) seen.push(hostId);
        return { code: 0, stdout: '{}', stderr: '' };
      });
    await queueRemark();
    await act(async () => submit());
    expect(seen).toEqual(['host-a']);
    hostId = 'host-b';
    await act(async () => app.refreshAll());
    expect(byId('quote-chip-edit-trigger')).toBeNull();
    await act(async () => gate.resolve({ code: 2, stdout: '', stderr: 'unrecognized arguments: --msg-id' }));
    expect(seen).toEqual(['host-a']);
  });

  it('preserves newer draft edits when a previous send settles after returning', async () => {
    const key = draftKey('pm', 'pm-project-a', hostId);
    const gate = delayedResult();
    vi.mocked(tauriBridge.pmExec).mockReturnValueOnce(gate.promise);
    await queueRemark();
    await act(async () => submit());
    await act(async () => app.selectProject('pm-project-b'));
    await act(async () => app.selectProject('pm-project-a'));
    await act(async () => inputText('new unsent draft'));
    expect(readDrafts()[key]?.text).toBe('new unsent draft');
    await act(async () => gate.resolve({ code: 0, stdout: '{}', stderr: '' }));
    await act(async () => app.selectProject('pm-project-b'));
    await act(async () => app.selectProject('pm-project-a'));
    const input = byId(platform === 'desktop' ? 'composer-input' : 'mobile-composer-textarea') as HTMLTextAreaElement;
    expect(input.value).toBe('new unsent draft');
  });
  it('aborts terminal fallback after the host epoch changes with the same host ID', async () => {
    const gate = delayedResult();
    const epoch = tauriBridge.getActiveHostEpoch();
    vi.mocked(tauriBridge.pmExec).mockReturnValueOnce(gate.promise);
    const terminalSend = vi.spyOn(tauriBridge, 'hcSend');
    await queueRemark();
    await act(async () => submit());
    vi.spyOn(tauriBridge, 'getActiveHostEpoch').mockReturnValue(epoch + 1);
    await act(async () => gate.resolve({ code: 1, stdout: '', stderr: 'send unavailable' }));
    expect(terminalSend).not.toHaveBeenCalled();
  });

  it('migrates a legacy text draft once on the default local host', async () => {
    const legacy = 'pm:pm-project-a';
    saveDraft(legacy, { text: 'Legacy text' });
    await act(async () => app.selectProject('pm-project-b'));
    await act(async () => app.selectProject('pm-project-a'));
    const input = () => byId(platform === 'desktop' ? 'composer-input' : 'mobile-composer-textarea') as HTMLTextAreaElement;
    expect(input().value).toBe('');
    expect(readDrafts()[legacy]?.text).toBe('Legacy text');
    hostId = 'local';
    await act(async () => app.refreshAll());
    expect(input().value).toBe('Legacy text');
    expect(readDrafts()[draftKey('pm', 'pm-project-a', hostId)]?.text).toBe('Legacy text');
    expect(readDrafts()[legacy]).toBeUndefined();
    await act(async () => inputText(''));
    await act(async () => app.selectProject('pm-project-b'));
    await act(async () => app.selectProject('pm-project-a'));
    expect(input().value).toBe('');
  });

});
