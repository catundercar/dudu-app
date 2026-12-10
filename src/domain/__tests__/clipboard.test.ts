// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyTextToClipboard } from '../clipboard';

describe('copyTextToClipboard', () => {
  const originalClipboard = navigator.clipboard;
  const originalExecCommand = document.execCommand;

  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: originalExecCommand,
    });
    vi.restoreAllMocks();
  });

  it('uses navigator.clipboard.writeText when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const ok = await copyTextToClipboard('hello world');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello world');
  });

  it('falls back to readonly textarea + execCommand when clipboard API rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    let seenTextarea: HTMLTextAreaElement | null = null;
    const execCommand = vi.fn(() => {
      seenTextarea = document.body.querySelector('textarea');
      return true;
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    const ok = await copyTextToClipboard('fallback payload');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('fallback payload');
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(seenTextarea).toBeTruthy();
    expect(seenTextarea!.value).toBe('fallback payload');
    expect(seenTextarea!.hasAttribute('readonly')).toBe(true);
    expect(document.body.querySelector('textarea')).toBeNull();
  });

  it('falls back when navigator.clipboard is unavailable and returns false if execCommand fails', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    const execCommand = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    const ok = await copyTextToClipboard('cannot copy');
    expect(ok).toBe(false);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.body.querySelector('textarea')).toBeNull();
  });
});
