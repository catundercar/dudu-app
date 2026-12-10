// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanTextPaste } from '../textPaste';

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'execCommand');
});

function paste(field: HTMLInputElement | HTMLTextAreaElement, text: string, files: File[] = []) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { files, items: [], getData: () => text },
  });
  field.addEventListener('paste', cleanTextPaste as EventListener, { once: true });
  field.dispatchEvent(event);
  return event;
}

it.each(['input', 'textarea'] as const)(
  'cleans a quoted paste at the selection in a %s using an undoable edit',
  (tag) => {
    const field = document.createElement(tag);
    field.value = 'prefix OLD suffix';
    field.setSelectionRange(7, 10);
    document.execCommand = vi.fn((_command, _ui, value) => {
      field.setRangeText(value!);
      return true;
    });
    expect(paste(field, '  “~/有 空格”\n').defaultPrevented).toBe(true);
    expect(document.execCommand).toHaveBeenCalledWith('insertText', false, '~/有 空格');
    expect(field.value).toBe('prefix ~/有 空格 suffix');
  },
);

it('keeps native plain text, attachments, protected fields, and fallback when insertText fails', () => {
  const field = document.createElement('input');
  document.execCommand = vi.fn(() => false);
  expect(paste(field, 'unchanged').defaultPrevented).toBe(false);
  expect(paste(field, ' x ', [new File([], 'pic.png')]).defaultPrevented).toBe(false);
  field.type = 'password';
  expect(paste(field, ' secret ').defaultPrevented).toBe(false);
  expect(document.execCommand).not.toHaveBeenCalled();
  field.type = 'search';
  expect(paste(field, ' "x" ').defaultPrevented).toBe(false);
  expect(document.execCommand).toHaveBeenCalledOnce();
});
