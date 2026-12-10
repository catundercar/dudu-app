import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { PmRecord, PmStatePayload } from '../../../bridge/types';
import {
  clearDraft,
  draftKey,
  formatHcErrorMessage,
  formatQuickExecError,
  saveDraft,
} from '../../../domain';
import { AppProvider } from '../../../state/AppContext';
import { clearLocalImageCache, clearRepoFilesCache, ProjectConversationView } from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('formatHcErrorMessage & remote attachment send regressions', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    clearLocalImageCache();
    clearRepoFilesCache();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('extracts human-readable message and optional hint from hc structured JSON errors', () => {
    const usageJson =
      '{"error":{"hint":"","kind":"usage","message":"cannot read image.png: No such file or directory (os error 2)"}}';
    expect(formatHcErrorMessage(usageJson)).toBe(
      'cannot read image.png: No such file or directory (os error 2)',
    );

    const notFoundJson =
      '{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \\"studio/t1k6\\""}}';
    expect(formatHcErrorMessage(notFoundJson)).toBe(
      'no terminal "studio/t1k6" (see `hc ls --all`)',
    );

    expect(formatHcErrorMessage(new Error(notFoundJson))).toBe(
      'no terminal "studio/t1k6" (see `hc ls --all`)',
    );

    expect(
      formatHcErrorMessage({
        code: 2,
        stdout: '',
        stderr: `warning: retry failed\n${usageJson}`,
      }),
    ).toBe('cannot read image.png: No such file or directory (os error 2)');

    expect(formatHcErrorMessage(`Error: ${usageJson}`)).toBe(
      'cannot read image.png: No such file or directory (os error 2)',
    );

    expect(formatHcErrorMessage('plain network timeout')).toBe('plain network timeout');
    expect(formatHcErrorMessage('', 'fallback error')).toBe('fallback error');

    // Quick session formatter also unwraps structured hc JSON errors
    expect(
      formatQuickExecError('zh', 'send', {
        code: 2,
        stdout: '',
        stderr: notFoundJson,
      }),
    ).toBe('发送失败: no terminal "studio/t1k6" (see `hc ls --all`)');
  });

  it('uploadBrowserFile invokes Rust stage_browser_file in Tauri desktop mode and never fabricates a ghost path on failure', async () => {
    const invokedCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    const invokeMock = vi.fn(async (cmd: string, args: Record<string, unknown>) => {
      invokedCalls.push({ cmd, args });
      if (cmd === 'stage_browser_file') {
        return {
          path: '/Users/user/.dudu/tmp/attachments/1796000-image.png',
          name: 'image.png',
          bytes: 8,
          isImage: true,
        };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    });
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: invokeMock,
    };

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const file = new File([pngBytes], 'image.png', { type: 'image/png' });

    const staged = await tauriBridge.uploadBrowserFile(file, {
      projectSlug: 'dudu',
      destDir: '/Users/user/.dudu/tmp/attachments',
      machine: 'studio',
      terminal: null,
    });

    expect(staged.path).toBe('/Users/user/.dudu/tmp/attachments/1796000-image.png');
    expect(invokedCalls).toHaveLength(1);
    expect(invokedCalls[0]?.cmd).toBe('stage_browser_file');
    expect(invokedCalls[0]?.args.fileName).toBe('image.png');
    expect(invokedCalls[0]?.args.machine).toBe('studio');
    expect(invokedCalls[0]?.args.terminal).toBeNull();

    // If stage_browser_file rejects, uploadBrowserFile MUST reject instead of returning a non-existent path!
    invokeMock.mockRejectedValueOnce(new Error('disk full'));
    await expect(
      tauriBridge.uploadBrowserFile(file, {
        projectSlug: 'dudu',
        destDir: '/Users/user/.dudu/tmp/attachments',
      }),
    ).rejects.toThrow(/disk full/i);
  });

  it.each([
    ['Windows', String.raw`C:\Users\dev\attachments\1796000-image.png`],
    ['macOS', '/Users/user/.dudu/tmp/attachments/1796000-image.png'],
  ])('ProjectConversationView reports the failed %s attachment upload and retries it', async (_platform, localPath) => {
    const remotePmRaw: PmRecord = {
      name: 'pm-dudu',
      sourceName: 'pm-dudu',
      slug: 'dudu',
      project: 'dudu',
      repo: '/Users/user/project/repos/dudu',
      pane: 'hc:t1k6',
      terminal: 't1k6',
      status: 'idle',
      kind: 'claude',
      model: 'claude-opus-4-6',
    };
    const remoteDraftKey = draftKey('pm', 'studio/pm-dudu');
    clearDraft(remoteDraftKey);
    saveDraft(remoteDraftKey, {
      text: '这里你又不改...',
      quotes: [],
      attachments: [
        {
          path: localPath,
          name: 'image.png',
          bytes: 128,
          isImage: true,
        },
      ],
    });

    const emptyLocalState: PmStatePayload = {
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    };
    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue(emptyLocalState);
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      studio: {
        home: '/Users/user/.dudu',
        lang: 'zh',
        pms: [remotePmRaw],
        tasks: [],
        events: [],
      },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 'studio/t1k6',
          labels: {},
          argv: [],
          cwd: '/Users/user/project/repos/dudu',
          created_ms: 1,
          state: 'live',
        },
      ],
      machines: [
        {
          name: 'studio',
          target: 'studio',
          id: 'studio',
          host: 'studio',
          version: '0.1.22',
          state: 'connected',
        },
      ],
    });
    vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'image/png',
      dataBase64: '',
      bytes: 0,
    });

    let putAttempt = 0;
    const hcPutSpy = vi.spyOn(tauriBridge, 'hcPut').mockImplementation(async () => {
      putAttempt += 1;
      if (putAttempt === 1) {
        throw new Error(
          '{"error":{"hint":"check file permissions","kind":"usage","message":"cannot read image.png: No such file or directory (os error 2)"}}',
        );
      }
      return {
        path: '/Users/user/.local/state/herdr-core/default/files/t1k6/1796000-image.png',
      };
    });

    const pmExecSpy = vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ ok: true }),
      stderr: '',
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks(8);

    // 1. First send fails at hcPut with raw hc JSON error -> UI must show readable message + hint, NEVER raw JSON!
    const sendBtn = container.querySelector('[data-testid="composer-send-btn"]') as HTMLButtonElement;
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks(8);

    expect(hcPutSpy).toHaveBeenCalledTimes(1);
    expect(hcPutSpy).toHaveBeenNthCalledWith(1, 'studio/t1k6', localPath);
    expect(pmExecSpy).not.toHaveBeenCalled();

    const bodyText = container.textContent || '';
    expect(bodyText).toContain(
      'cannot read image.png: No such file or directory (os error 2) (check file permissions)',
    );
    expect(bodyText).not.toContain('{"error"');

    // 2. Click Retry -> uploads via hcPut cleanly and delivers remote path to pmExec
    const retryBtn = container.querySelector('[data-testid^="retry-send-"]') as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn.click();
    });
    await flushMicrotasks(8);

    expect(hcPutSpy).toHaveBeenCalledTimes(2);
    expect(hcPutSpy).toHaveBeenNthCalledWith(2, 'studio/t1k6', localPath);
    expect(pmExecSpy).toHaveBeenCalledTimes(1);
    const textArg = pmExecSpy.mock.calls[0][0].find((a) => a.startsWith('--text=')) || '';
    expect(textArg).toBe('--text=这里你又不改...\n\n/Users/user/.local/state/herdr-core/default/files/t1k6/1796000-image.png');
  });

  it('ProjectConversationView formats hcSend fallback structured JSON errors without exposing raw JSON', async () => {
    const remotePmRaw: PmRecord = {
      name: 'pm-dudu',
      sourceName: 'pm-dudu',
      slug: 'dudu',
      project: 'dudu',
      repo: '/Users/user/project/repos/dudu',
      pane: 'hc:t1k6',
      terminal: 't1k6',
      status: 'idle',
      kind: 'claude',
      model: 'claude-opus-4-6',
    };
    const remoteDraftKey = draftKey('pm', 'studio/pm-dudu');
    clearDraft(remoteDraftKey);
    saveDraft(remoteDraftKey, {
      text: '测试 hcSend 错误',
      quotes: [],
      attachments: [],
    });

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({
      studio: {
        home: '/Users/user/.dudu',
        lang: 'zh',
        pms: [remotePmRaw],
        tasks: [],
        events: [],
      },
    });
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], from: 0, offset: 0 });
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({
      terminals: [
        {
          address: 'studio/t1k6',
          labels: {},
          argv: [],
          cwd: '/Users/user/project/repos/dudu',
          created_ms: 1,
          state: 'live',
        },
      ],
      machines: [
        {
          name: 'studio',
          target: 'studio',
          id: 'studio',
          host: 'studio',
          version: '0.1.22',
          state: 'connected',
        },
      ],
    });
    vi.spyOn(tauriBridge, 'pmExec').mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'pm send unavailable',
    });
    vi.spyOn(tauriBridge, 'hcSend').mockResolvedValue({
      code: 2,
      stdout: '',
      stderr:
        '{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \\"studio/t1k6\\""}}',
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(
        <AppProvider>
          <ProjectConversationView />
        </AppProvider>,
      );
    });
    await flushMicrotasks(8);

    const sendBtn = container.querySelector('[data-testid="composer-send-btn"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks(8);

    const bodyText = container.textContent || '';
    expect(bodyText).toContain('no terminal "studio/t1k6" (see `hc ls --all`)');
    expect(bodyText).not.toContain('{"error"');
  });
});
