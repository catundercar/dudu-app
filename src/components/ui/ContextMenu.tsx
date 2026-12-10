import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { LucideIcon } from 'lucide-react';
import { useOverlayBlocker } from './OverlayRegistry';
import styles from './ContextMenu.module.css';

export interface ContextAction {
  label: string;
  run: () => unknown;
  icon?: LucideIcon;
  disabled?: boolean;
  danger?: boolean;
}

type Groups = (ContextAction | false | null | undefined)[][];
type OpenMenu = (event: MouseEvent<HTMLElement>, groups: Groups) => void;
const MenuContext = createContext<OpenMenu>(() => {});
export const useContextMenu = () => useContext(MenuContext);

interface MenuState {
  x: number;
  y: number;
  trigger: HTMLElement;
  groups: ContextAction[][];
}

export function ContextMenuProvider({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [error, setError] = useState('');
  useOverlayBlocker(Boolean(menu), 'context-menu');
  const close = useCallback(() => setMenu(null), []);
  const open: OpenMenu = useCallback((event, groups) => {
    const target = event.target;
    if (target instanceof Element && target.closest('input, textarea, [contenteditable]')) return;
    const visible = groups
      .map((group) => group.filter((item): item is ContextAction => !!item))
      .filter((group) => group.length);
    if (!visible.length || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    setError('');
    setMenu({ x: event.clientX, y: event.clientY, trigger: event.currentTarget, groups: visible });
  }, []);
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(''), 6500);
    return () => window.clearTimeout(timer);
  }, [error]);
  return (
    <MenuContext.Provider value={open}>
      {children}
      {menu && <ContextMenu menu={menu} close={close} onError={setError} />}
      {error &&
        createPortal(
          <div role="alert" className={styles.error}>
            {error}
          </div>,
          document.body,
        )}
    </MenuContext.Provider>
  );
}

export function ContextMenu({
  menu,
  close,
  onError,
}: {
  menu: MenuState;
  close: () => void;
  onError: (message: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const { width, height } = el.getBoundingClientRect();
    el.style.left = Math.max(0, Math.min(menu.x, window.innerWidth - width)) + 'px';
    el.style.top = Math.max(0, Math.min(menu.y, window.innerHeight - height)) + 'px';
    (el.querySelector<HTMLButtonElement>('button:enabled') ?? el).focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || !ref.current?.contains(event.target)) close();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('mousedown', outside, true);
    window.addEventListener('click', outside, true);
    window.addEventListener('contextmenu', outside, true);
    window.addEventListener('scroll', outside, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('mousedown', outside, true);
      window.removeEventListener('click', outside, true);
      window.removeEventListener('contextmenu', outside, true);
      window.removeEventListener('scroll', outside, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
    };
  }, [close]);

  const returnToTrigger = () => {
    menu.trigger.focus({ preventScroll: true });
    close();
  };
  return createPortal(
    <div
      ref={ref}
      role="menu"
      tabIndex={-1}
      className={styles.menu}
      onKeyDown={(event) => {
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        switch (event.key) {
          case 'Escape':
          case 'Tab':
            returnToTrigger();
            break;
          case 'ArrowDown':
          case 'ArrowUp':
            buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
            break;
          case 'Enter':
            buttons[index]?.click();
            break;
          default:
            return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {menu.groups.map((group, i) => (
        <Fragment key={i}>
          {i > 0 && <div role="separator" className={styles.separator} />}
          {group.map(({ label, run, icon: Icon, disabled, danger }) => (
            <button
              type="button"
              key={label}
              role="menuitem"
              tabIndex={-1}
              disabled={disabled}
              data-danger={danger}
              onPointerMove={(e) => {
                if (!disabled && document.activeElement !== e.currentTarget)
                  e.currentTarget.focus({ preventScroll: true });
              }}
              onClick={async () => {
                returnToTrigger();
                try {
                  await run();
                } catch (err) {
                  onError(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              {Icon && <Icon size={15} aria-hidden="true" />} {label}
            </button>
          ))}
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
