import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../../../bridge/tauri';
import type { GatewayStatusPayload, PushConfig } from '../../../bridge/types';
import { GatewaySettingsModal } from '../GatewaySettingsModal';

function makeStatus(pushOverrides: Partial<PushConfig> = {}): GatewayStatusPayload {
  return {
    running: true,
    enabled: true,
    bindHost: '127.0.0.1',
    port: 7341,
    listenUrls: ['http://127.0.0.1:7341'],
    publicOrigin: null,
    hostName: 'demo-host',
    interfaces: [{ name: 'lo0', ip: '127.0.0.1', kind: 'other' }],
    activePairCode: null,
    devices: [],
    pushConfig: {
      enabled: true,
      quietWhenFocusedSecs: 60,
      notifyBlocked: true,
      notifyPmDialog: true,
      notifyPmReply: false,
      channel: 'bark',
      barkUrl: 'https://api.day.app/***',
      barkConfigured: true,
      ntfyUrl: 'https://ntfy.sh',
      ntfyTopic: null,
      webhookUrl: 'https://hooks.example.com/***',
      webhookConfigured: true,
      ...pushOverrides,
    },
  };
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('GatewaySettingsModal push secret masking and 3-state updates', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders Bark and Webhook inputs as password by default with safe summary and visibility toggle', async () => {
    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue(makeStatus());

    await act(async () => {
      root.render(
        React.createElement(GatewaySettingsModal, {
          open: true,
          onClose: vi.fn(),
          initialTab: 'push',
        }),
      );
    });

    const barkInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(barkInput).toBeTruthy();
    expect(barkInput?.type).toBe('password');
    expect(barkInput?.getAttribute('autocomplete')).toBe('off');
    expect(barkInput?.getAttribute('spellcheck')).toBe('false');
    // Draft stays empty when keeping configured key; safe summary is rendered separately
    expect(barkInput?.value).toBe('');
    expect(container.textContent).toContain('https://api.day.app/***');

    const barkToggle = container.querySelector<HTMLButtonElement>('button[aria-label*="Bark"]');
    expect(barkToggle).toBeTruthy();
    expect(barkToggle?.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      barkToggle?.click();
    });
    expect(barkInput?.type).toBe('text');
    expect(barkToggle?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      barkToggle?.click();
    });
    expect(barkInput?.type).toBe('password');
    expect(barkToggle?.getAttribute('aria-pressed')).toBe('false');

    // Switch to Webhook channel and verify password input + safe summary + toggle
    const webhookBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.getAttribute('role') !== 'tab' && b.textContent?.includes('Webhook'),
    );
    expect(webhookBtn).toBeTruthy();
    await act(async () => {
      webhookBtn?.click();
    });

    const webhookInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(webhookInput).toBeTruthy();
    expect(webhookInput?.type).toBe('password');
    expect(webhookInput?.getAttribute('autocomplete')).toBe('off');
    expect(webhookInput?.value).toBe('');
    expect(container.textContent).toContain('https://hooks.example.com/***');

    const webhookToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="Webhook"]',
    );
    expect(webhookToggle).toBeTruthy();
    await act(async () => {
      webhookToggle?.click();
    });
    expect(webhookInput?.type).toBe('text');
  });

  it('sends explicit keep, replace, and clear 3-state updates without echoing masked URLs or logging plaintext', async () => {
    const rawBarkUrl = 'https://api.day.app/my****SecretBarkKey999';

    vi.spyOn(tauriBridge, 'gatewayStatus').mockResolvedValue(makeStatus());
    const saveSpy = vi
      .spyOn(tauriBridge, 'gatewaySavePushConfig')
      .mockResolvedValueOnce(makeStatus({ notifyPmReply: true }))
      .mockResolvedValueOnce(makeStatus())
      .mockResolvedValueOnce(makeStatus({ barkUrl: null, barkConfigured: false }))
      .mockResolvedValueOnce(makeStatus());
    const testSpy = vi
      .spyOn(tauriBridge, 'gatewayTestPush')
      .mockRejectedValue(new Error(`push failed for ${rawBarkUrl}: connection refused`));

    const logSpies = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
    ];

    await act(async () => {
      root.render(
        React.createElement(GatewaySettingsModal, {
          open: true,
          onClose: vi.fn(),
          initialTab: 'push',
        }),
      );
    });

    const findSaveBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) =>
          b.textContent?.includes('保存推送设置') || b.textContent?.includes('Save Push Settings'),
      );

    // 1) Save without modifying secret input -> explicit `keep` (never overwrites externally rotated key)
    await act(async () => {
      findSaveBtn()?.click();
    });
    expect(saveSpy).toHaveBeenCalledTimes(1);
    const keepCall = saveSpy.mock.calls[0]?.[0];
    expect(keepCall?.barkUrlUpdate).toEqual({ mode: 'keep' });
    expect(keepCall?.webhookUrlUpdate).toEqual({ mode: 'keep' });
    expect(keepCall?.barkUrl).toBeUndefined();
    expect(keepCall?.webhookUrl).toBeUndefined();

    // 2) Reveal input, type a new Bark URL (even containing `****`), and save -> explicit `replace`
    const barkInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    const barkToggle = container.querySelector<HTMLButtonElement>('button[aria-label*="Bark"]');
    await act(async () => {
      barkToggle?.click();
    });
    expect(barkInput?.type).toBe('text');

    await act(async () => {
      setNativeInputValue(barkInput!, rawBarkUrl);
    });
    await act(async () => {
      findSaveBtn()?.click();
    });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(saveSpy.mock.calls[1]?.[0]?.barkUrlUpdate).toEqual({
      mode: 'replace',
      value: rawBarkUrl,
    });
    // Visibility resets to password and draft clears after save
    expect(barkInput?.type).toBe('password');
    expect(barkInput?.value).toBe('');

    // 3) Click explicit Clear button and save -> explicit `clear`
    const clearBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label*="清空 Bark"], button[aria-label*="Clear Bark"]',
    );
    expect(clearBtn).toBeTruthy();
    await act(async () => {
      clearBtn?.click();
    });
    await act(async () => {
      findSaveBtn()?.click();
    });
    expect(saveSpy).toHaveBeenCalledTimes(3);
    expect(saveSpy.mock.calls[2]?.[0]?.barkUrlUpdate).toEqual({ mode: 'clear' });

    // 4) Trigger test push failure that echoes raw URL -> UI status redacts even keys containing `****`
    const emptyInput = container.querySelector<HTMLInputElement>('input[type="password"]');
    expect(emptyInput).toBeTruthy();
    await act(async () => {
      setNativeInputValue(emptyInput!, rawBarkUrl);
    });
    const testBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('发送测试推送') || b.textContent?.includes('Test Push'),
    );
    expect(testBtn).toBeTruthy();
    await act(async () => {
      testBtn?.click();
    });

    expect(testSpy).toHaveBeenCalledTimes(1);
    expect(testSpy).toHaveBeenCalledWith();
    const statusText = container.querySelector('[role="status"]')?.textContent ?? '';
    expect(statusText).toContain('[redacted]');
    expect(statusText).not.toContain('SecretBarkKey999');

    for (const spy of logSpies) {
      const serialized = JSON.stringify(spy.mock.calls);
      expect(serialized).not.toContain('SecretBarkKey999');
    }
  });
});
