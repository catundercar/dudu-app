// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextMenuProvider, useContextMenu } from '../ContextMenu';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('ContextMenu', () => {
  let host: HTMLDivElement;
  let root: Root;
  const run = vi.fn();
  function Trigger() {
    const open = useContextMenu();
    return (
      <div
        tabIndex={0}
        onContextMenu={(e) =>
          open(e, [
            [
              { label: 'First', run },
              { label: 'Disabled', disabled: true, run },
            ],
            [{ label: 'Last', run: () => run('last') }],
          ])
        }
      >
        <input />
        <textarea />
        <div contentEditable suppressContentEditableWarning>
          <span>Edit</span>
        </div>
      </div>
    );
  }
  beforeEach(() => {
    run.mockClear();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    act(() =>
      root.render(
        <ContextMenuProvider>
          <Trigger />
        </ContextMenuProvider>,
      ),
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });
  function open(target = host.firstElementChild!, x = 0, y = 0) {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y });
    act(() => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }
  function key(value: string) {
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }),
      );
    });
  }
  const menu = () => document.querySelector<HTMLElement>('[role="menu"]');

  it('uses the measured menu bounds and body portal in both bottom and right corners', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 182, 104));
    open(host.firstElementChild!, window.innerWidth - 1, window.innerHeight - 2);
    expect(menu()?.parentNode).toBe(document.body);
    expect(menu()?.style.left).toBe(window.innerWidth - 182 + 'px');
    expect(menu()?.style.top).toBe(window.innerHeight - 104 + 'px');
    expect(menu()?.querySelector('[role="separator"]')).toBeTruthy();
    open(host.firstElementChild!, -6, -8);
    expect([menu()?.style.left, menu()?.style.top]).toEqual(['0px', '0px']);
  });
  it('skips disabled items, wraps in either direction, invokes Enter and restores focus on Escape', () => {
    open();
    expect(document.activeElement?.textContent?.trim()).toBe('First');
    key('ArrowUp');
    expect(document.activeElement?.textContent?.trim()).toBe('Last');
    key('ArrowDown');
    key('ArrowDown');
    key('Enter');
    expect(run).toHaveBeenCalledExactlyOnceWith('last');
    expect(menu()).toBeNull();
    open();
    key('Escape');
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(host.firstElementChild);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it.each(['input', 'textarea', '[contenteditable] span'])('leaves native editing on %s', (selector) => {
    expect(open(host.querySelector(selector)!)).toBe(false);
    expect(menu()).toBeNull();
  });
  it('dismisses on outside clicks, external scroll and window blur', () => {
    for (const [target, type] of [
      [document.body, 'click'],
      [host, 'scroll'],
      [window, 'blur'],
    ] as const) {
      expect(open()).toBe(true);
      act(() => {
        target.dispatchEvent(new Event(type));
      });
      expect(menu()).toBeNull();
    }
  });
});
