export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    if (typeof document !== 'undefined' && document.body) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      ta.style.fontSize = '16px';
      document.body.appendChild(ta);
      try {
        ta.focus?.({ preventScroll: true });
        ta.select();
        ta.setSelectionRange?.(0, text.length);
        return Boolean(document.execCommand?.('copy'));
      } finally {
        ta.remove();
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

export async function copyMenuText(text: string, lang: string): Promise<void> {
  if (!(await copyTextToClipboard(text))) {
    throw new Error(lang === 'zh' ? '复制到剪贴板失败' : 'Could not copy to clipboard');
  }
}
