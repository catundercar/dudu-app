// Run after component paste handlers so attachments and mention chips retain their behavior.
export function cleanTextPaste(event: ClipboardEvent) {
  const field = event.target;
  if (
    event.defaultPrevented ||
    !(field instanceof HTMLElement) ||
    !field.matches(
      'input:not([type]), input[type="text"], input[type="search"], textarea, [contenteditable="true"]',
    ) ||
    field.matches(':disabled, [readonly]')
  )
    return;
  const data = event.clipboardData;
  if (!data || data.files.length || Array.from(data.items).some((item) => item.kind === 'file'))
    return;
  const raw = data.getData('text/plain');
  let text = raw.trim();
  const pairs: Record<string, string> = { '"': '"', "'": "'", '“': '”', '‘': '’' };
  if (text.length >= 2 && pairs[text[0]] === text.at(-1)) text = text.slice(1, -1).trim();
  if (raw === text) return;
  // insertText participates in WebKit's native selection, input events and undo manager.
  // If the engine declines the edit, allow its original native paste to complete.
  if (!text || document.execCommand?.('insertText', false, text)) event.preventDefault();
}
