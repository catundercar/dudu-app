import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronLeft,
  Copy,
  Eraser,
  Keyboard,
  Loader2,
  Plus,
  RotateCcw,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, WorkbenchPtyConnection } from '../../bridge/types';
import {
  extractWorkbenchShells,
  makeSideTabKey,
  openSideTab,
  projectFolders,
  shortPath,
  t,
  type ThemeName,
  updateSideTab,
  type WorkbenchShellSession,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { THEME_PALETTES } from '../../styles/themePalettes.js';
import {
  buildXtermTheme,
  formatShellCdCommand,
  hexToOscRgb,
  isVerifiedWorkbenchTerminal,
} from '../split/TerminalTabView';
import { resolveMobilePmSlug } from './mobileHostAdapter';
import { useMobileKeyboard } from './useMobileKeyboard';

export type MobileTerminalScope =
  | { kind: 'project' }
  | {
      kind: 'quick';
      quickId: string;
      cwd?: string | null;
      machine?: string | null;
      title?: string | null;
    };

export interface MobileTerminalViewProps {
  open: boolean;
  onClose: () => void;
  /** Optional scope override (defaults to active PM project; pass `kind: 'quick'` for Quick sandbox PTY). */
  scope?: MobileTerminalScope | null;
  /** Optional root `data-testid` override (defaults to `'mobile-terminal-view'`). */
  testId?: string;
}

interface QuickMobileShellBucket {
  shells: WorkbenchShellSession[];
  activeShellAddress: string;
  closedAll: boolean;
}

const quickMobileShellsStore = new Map<string, QuickMobileShellBucket>();

export function clearMobileQuickShellsCache(): void {
  quickMobileShellsStore.clear();
}

const MOBILE_TERMINAL_TAB_KEY = makeSideTabKey('terminal', 'terminal');

function nextMobileShellLabel(shells: WorkbenchShellSession[]): string {
  const used = new Set(shells.map((s) => s.label));
  let n = 1;
  while (used.has(`Shell ${n}`)) {
    n += 1;
  }
  return `Shell ${n}`;
}

export function isLegacyGatewayTerminalError(msg: string): boolean {
  const lower = String(msg ?? '').toLowerCase();
  return (
    /\b404\b/.test(lower) ||
    lower.includes('api route not found') ||
    lower.includes('not_found') ||
    lower.includes('closed before ready') ||
    lower.includes('websocket') ||
    lower.includes('unknown command')
  );
}

/**
 * Applies a sticky Ctrl modifier to a single typed ASCII character (e.g. `c` -> `\x03`, `r` -> `\x12`).
 * Returns `null` if the sequence should pass through unchanged.
 */
export function applyStickyCtrlKey(data: string): string | null {
  if (data.length !== 1) return null;
  const ch = data.charCodeAt(0);
  if (ch >= 0x61 && ch <= 0x7a) return String.fromCharCode(ch - 0x60);
  if (ch >= 0x41 && ch <= 0x5a) return String.fromCharCode(ch - 0x40);
  if (ch >= 0x40 && ch <= 0x5f) return String.fromCharCode(ch - 0x40);
  return null;
}

const inFlightMobileAutoSpawn = new Map<string, Promise<HcTerminal>>();

interface MobilePtyCanvasProps {
  shell: WorkbenchShellSession;
  theme: ThemeName;
  pmSlug: string;
  quickId: string;
  activeHostScope: string;
  lang: 'zh' | 'en';
  keyboardOpen: boolean;
  keyboardHeight: number;
  viewportTop: number;
  bottomOffset: number;
  ctrlArmed: boolean;
  onDisarmCtrl: () => void;
  clearSignal: number;
  onPtyReady: (api: {
    write: (data: string) => void;
    focus: () => void;
    blur: () => void;
    clear: () => void;
    refit: () => void;
  } | null) => void;
  ensureShellVerified: (shell: WorkbenchShellSession) => Promise<boolean>;
  onShellEndedChange: (ended: boolean) => void;
  onStreamError: (msg: string) => void;
}

function MobilePtyCanvas({
  shell,
  theme,
  pmSlug,
  quickId,
  activeHostScope,
  lang,
  keyboardOpen,
  keyboardHeight,
  viewportTop,
  bottomOffset,
  ctrlArmed,
  onDisarmCtrl,
  clearSignal,
  onPtyReady,
  ensureShellVerified,
  onShellEndedChange,
  onStreamError,
}: MobilePtyCanvasProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyRef = useRef<WorkbenchPtyConnection | null>(null);
  const ctrlArmedRef = useRef<boolean>(ctrlArmed);
  ctrlArmedRef.current = ctrlArmed;

  const themeColorsRef = useRef<{ fgHex: string; bgHex: string; cursorHex: string }>({
    fgHex: '',
    bgHex: '',
    cursorHex: '',
  });

  const [connecting, setConnecting] = useState<boolean>(true);
  const [fallbackText, setFallbackText] = useState<string>('');
  const [xtermReady, setXtermReady] = useState<boolean>(false);

  const zh = lang === 'zh';

  const ensureVerifiedRef = useRef(ensureShellVerified);
  ensureVerifiedRef.current = ensureShellVerified;
  const onEndedRef = useRef(onShellEndedChange);
  onEndedRef.current = onShellEndedChange;
  const onErrorRef = useRef(onStreamError);
  onErrorRef.current = onStreamError;
  const onDisarmCtrlRef = useRef(onDisarmCtrl);
  onDisarmCtrlRef.current = onDisarmCtrl;
  const onPtyReadyRef = useRef(onPtyReady);
  onPtyReadyRef.current = onPtyReady;

  const applyLiveXtermTheme = useCallback(() => {
    const domTheme = (
      typeof document !== 'undefined' ? document.documentElement.dataset.theme : ''
    ) as ThemeName;
    const effectiveTheme =
      domTheme && domTheme in (THEME_PALETTES as Record<string, unknown>) ? domTheme : theme;
    const resolved = buildXtermTheme(effectiveTheme);
    themeColorsRef.current = {
      fgHex: resolved.fgHex,
      bgHex: resolved.bgHex,
      cursorHex: resolved.cursorHex,
    };
    if (termRef.current) {
      termRef.current.options.theme = resolved.xtermTheme;
      termRef.current.options.fontFamily = resolved.fontFamily;
    }
  }, [theme]);

  useEffect(() => {
    applyLiveXtermTheme();
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const observer = new MutationObserver(applyLiveXtermTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, [applyLiveXtermTheme]);

  const performRefit = useCallback(() => {
    const hostEl = hostRef.current;
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!hostEl || !term || !fitAddon) return;
    if (hostEl.clientWidth < 40 || hostEl.clientHeight < 24) return;
    try {
      fitAddon.fit();
      if (term.cols >= 10 && term.rows >= 3) {
        ptyRef.current?.resize(term.cols, term.rows);
      }
      term.scrollToBottom();
    } catch {
      /* ignore transient layout transition */
    }
  }, []);

  // Re-fit xterm.js cols x rows whenever the iOS soft keyboard opens/resizes/closes
  // so the active cursor line is never occluded and box-drawing wraps stay aligned.
  useEffect(() => {
    performRefit();
    const raf = window.requestAnimationFrame(performRefit);
    const settleTimer = window.setTimeout(performRefit, 140);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(settleTimer);
    };
  }, [keyboardOpen, keyboardHeight, viewportTop, bottomOffset, performRefit]);

  const lastClearRef = useRef<number>(clearSignal);
  useEffect(() => {
    if (clearSignal === lastClearRef.current) return;
    lastClearRef.current = clearSignal;
    termRef.current?.clear();
    ptyRef.current?.write('\x0c');
  }, [clearSignal]);

  useEffect(() => {
    const hostEl = hostRef.current;
    if (!hostEl) return;

    let disposed = false;
    let fitRafId = 0;
    let resizeObserver: ResizeObserver | null = null;
    const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;

    const domTheme = (
      typeof document !== 'undefined' ? document.documentElement.dataset.theme : ''
    ) as ThemeName;
    const effectiveTheme =
      domTheme && domTheme in (THEME_PALETTES as Record<string, unknown>) ? domTheme : theme;
    const resolvedTheme = buildXtermTheme(effectiveTheme);
    themeColorsRef.current = {
      fgHex: resolvedTheme.fgHex,
      bgHex: resolvedTheme.bgHex,
      cursorHex: resolvedTheme.cursorHex,
    };

    let term: XTerm | null = null;
    let fitAddon: FitAddon | null = null;
    let initialCols = 48;
    let initialRows = 24;

    const canMountDomXterm =
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      typeof window.matchMedia === 'function';

    if (canMountDomXterm) {
      try {
        term = new XTerm({
          cursorBlink: true,
          cursorStyle: 'bar',
          fontFamily: resolvedTheme.fontFamily,
          fontSize: 12,
          lineHeight: 1.36,
          scrollback: 5000,
          convertEol: false,
          theme: resolvedTheme.xtermTheme,
        });
        fitAddon = new FitAddon();
        const webLinksAddon = new WebLinksAddon((_event, uri) => {
          void tauriBridge.openInSystem(uri);
        });
        term.loadAddon(fitAddon);
        term.loadAddon(webLinksAddon);
        term.open(hostEl);

        // Configure xterm's hidden textarea for clean iOS typing (no autocorrect / smart quotes / autocapitalize)
        const helperTextarea = hostEl.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea');
        if (helperTextarea) {
          helperTextarea.setAttribute('autocorrect', 'off');
          helperTextarea.setAttribute('autocapitalize', 'none');
          helperTextarea.setAttribute('autocomplete', 'off');
          helperTextarea.setAttribute('spellcheck', 'false');
          helperTextarea.setAttribute('inputmode', 'text');
          helperTextarea.setAttribute('enterkeyhint', 'send');
        }

        // Answer OSC 10/11/12 theme color queries for TUI apps (bat / vim / delta / fzf)
        for (const oscCode of [10, 11, 12] as const) {
          term.parser.registerOscHandler(oscCode, (data) => {
            if (data !== '?') return false;
            const hex =
              oscCode === 10
                ? themeColorsRef.current.fgHex
                : oscCode === 11
                  ? themeColorsRef.current.bgHex
                  : themeColorsRef.current.cursorHex;
            const rgb = hexToOscRgb(hex);
            if (rgb && ptyRef.current) {
              ptyRef.current.write(`\x1b]${oscCode};${rgb}\x1b\\`);
            }
            return true;
          });
        }

        try {
          fitAddon.fit();
          if (term.cols >= 10 && term.rows >= 3) {
            initialCols = term.cols;
            initialRows = term.rows;
          }
        } catch {
          /* layout may not be ready yet */
        }

        termRef.current = term;
        fitRef.current = fitAddon;
        setXtermReady(true);

        term.onData((data) => {
          if (ctrlArmedRef.current) {
            const mapped = applyStickyCtrlKey(data);
            if (mapped !== null) {
              ctrlArmedRef.current = false;
              onDisarmCtrlRef.current();
              ptyRef.current?.write(mapped);
              return;
            }
          }
          ptyRef.current?.write(data);
        });

        term.onBinary((data) => {
          const bytes = new Uint8Array(data.length);
          for (let i = 0; i < data.length; i += 1) {
            bytes[i] = data.charCodeAt(i) & 0xff;
          }
          ptyRef.current?.write(bytes);
        });

        term.onResize(({ cols, rows }) => {
          if (cols >= 10 && rows >= 3) {
            ptyRef.current?.resize(cols, rows);
          }
        });

        const scheduleFit = () => {
          if (disposed || !fitAddon || !term) return;
          if (fitRafId) window.cancelAnimationFrame(fitRafId);
          fitRafId = window.requestAnimationFrame(() => {
            fitRafId = 0;
            if (disposed || !fitAddon || !term || !hostEl) return;
            if (hostEl.clientWidth < 40 || hostEl.clientHeight < 24) return;
            try {
              fitAddon.fit();
            } catch {
              /* ignore */
            }
          });
        };

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(scheduleFit);
          resizeObserver.observe(hostEl);
        }
        window.addEventListener('resize', scheduleFit);
        void document.fonts?.ready?.then(scheduleFit);

        const cleanupListeners = () => {
          window.removeEventListener('resize', scheduleFit);
        };
        (hostEl as HTMLDivElement & { __duduCleanupMobileResize?: () => void }).__duduCleanupMobileResize =
          cleanupListeners;
      } catch {
        term?.dispose();
        term = null;
        fitAddon = null;
        termRef.current = null;
        fitRef.current = null;
        setXtermReady(false);
      }
    }

    setConnecting(true);
    setFallbackText('');
    onEndedRef.current(false);

    onPtyReadyRef.current({
      write: (data: string) => {
        ptyRef.current?.write(data);
      },
      focus: () => {
        termRef.current?.focus();
      },
      blur: () => {
        const ta = hostRef.current?.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea');
        ta?.blur();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      },
      clear: () => {
        termRef.current?.clear();
        ptyRef.current?.write('\x0c');
      },
      refit: () => {
        if (fitRef.current && termRef.current) {
          try {
            fitRef.current.fit();
            if (termRef.current.cols >= 10 && termRef.current.rows >= 3) {
              ptyRef.current?.resize(termRef.current.cols, termRef.current.rows);
            }
          } catch {
            /* ignore */
          }
        }
      },
    });

    void (async () => {
      try {
        const verified = await ensureVerifiedRef.current(shell);
        if (!verified || disposed) return;

        const conn = await tauriBridge.openWorkbenchPty({
          terminal: shell.address,
          machine: shell.machine || null,
          project: pmSlug || null,
          ...(quickId ? { quickId } : {}),
          cols: initialCols,
          rows: initialRows,
          history: 1000,
          onData(bytes) {
            if (disposed) return;
            if (term) {
              term.write(bytes);
            } else if (decoder) {
              setFallbackText((prev) => prev + decoder.decode(bytes, { stream: true }));
            }
          },
          onExit() {
            if (disposed) return;
            onEndedRef.current(true);
          },
          onError(msg) {
            if (disposed) return;
            onErrorRef.current(msg);
          },
        });

        if (disposed) {
          conn.close();
          return;
        }

        ptyRef.current = conn;
        setConnecting(false);

        if (term && fitAddon) {
          try {
            fitAddon.fit();
            if (term.cols >= 10 && term.rows >= 3) {
              conn.resize(term.cols, term.rows);
            }
          } catch {
            /* ignore */
          }
        }
      } catch (err) {
        if (disposed) return;
        setConnecting(false);
        const msg = err instanceof Error ? err.message : String(err);
        onErrorRef.current(msg);
      }
    })();

    return () => {
      disposed = true;
      onPtyReadyRef.current(null);
      if (fitRafId) window.cancelAnimationFrame(fitRafId);
      resizeObserver?.disconnect();
      const cleanupFn = (
        hostEl as HTMLDivElement & { __duduCleanupMobileResize?: () => void }
      ).__duduCleanupMobileResize;
      cleanupFn?.();
      ptyRef.current?.close();
      ptyRef.current = null;
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [shell.address, shell.machine, pmSlug, activeHostScope]);

  return (
    <div
      ref={hostRef}
      className="dudu-xterm-host dudu-xterm-mobile-host"
      data-testid="mobile-terminal-xterm-container"
      data-terminal-pty="true"
      onClick={() => {
        termRef.current?.focus();
      }}
    >
      {!xtermReady && fallbackText && (
        <pre
          data-testid="mobile-terminal-fallback-output"
          className="font-mono"
          style={{
            margin: 0,
            height: '100%',
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            fontSize: 12,
            lineHeight: 1.4,
            color: 'var(--m-ink)',
          }}
        >
          {fallbackText}
        </pre>
      )}
      {connecting && (
        <div
          data-testid="mobile-terminal-connecting"
          style={{
            position: 'absolute',
            top: 8,
            right: 10,
            padding: '3px 8px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--m-surface-2)',
            border: '1px solid var(--m-line)',
            color: 'var(--m-ink-2)',
            fontSize: 11,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            pointerEvents: 'none',
          }}
        >
          <Loader2 size={11} className="spinner" />
          <span>{zh ? '连接终端…' : 'Connecting…'}</span>
        </div>
      )}
    </div>
  );
}

export const MobileTerminalView: React.FC<MobileTerminalViewProps> = ({
  open,
  onClose,
  scope = null,
  testId = 'mobile-terminal-view',
}) => {
  // Intentionally NEVER reads `useApp().terminals` so mobile workbench shells stay 100% isolated
  // from PM and worker conversation terminals.
  const { activePm, bootstrap, hostId, lang, theme, sidePanel, dispatchSidePanel } = useApp();
  const zh = lang === 'zh';
  const keyboard = useMobileKeyboard(open);

  const isQuickScope = scope?.kind === 'quick';
  const quickId = isQuickScope ? String(scope.quickId ?? '').trim() : '';
  const folders = useMemo(() => (isQuickScope ? [] : projectFolders(activePm)), [isQuickScope, activePm]);
  const primaryCwd = isQuickScope
    ? String(scope.cwd ?? '').trim()
    : folders[0]?.path || activePm?.repo || '';
  const machine = isQuickScope
    ? String(scope.machine ?? '').trim()
    : String(activePm?.machine ?? '');
  const pmSlug = useMemo(
    () => (isQuickScope ? '' : resolveMobilePmSlug(activePm)),
    [isQuickScope, activePm],
  );
  const projectKey = isQuickScope ? `quick:${quickId || '__quick__'}` : activePm?.name ?? '__default__';
  const activeHostScope = String(hostId ?? '').trim() || 'local';
  const scopeVerifyPrefix = isQuickScope ? `quick:${quickId}` : pmSlug;
  const quickBucketKey = `${activeHostScope}::${projectKey}`;

  const [quickBucketTick, setQuickBucketTick] = useState(0);

  const terminalTab = useMemo(
    () =>
      isQuickScope
        ? null
        : sidePanel.tabs.find((item) => item.key === MOBILE_TERMINAL_TAB_KEY) ?? null,
    [isQuickScope, sidePanel.tabs],
  );

  // Strictly scope persisted shells to active (hostId, project|quickId)
  const quickBucket = useMemo<QuickMobileShellBucket>(
    () =>
      quickMobileShellsStore.get(quickBucketKey) ?? {
        shells: [],
        activeShellAddress: '',
        closedAll: false,
      },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [quickBucketKey, quickBucketTick],
  );

  const persistedShells = useMemo(() => {
    if (isQuickScope) {
      return quickBucket.shells.filter((sh) => {
        if (sh.hostId && sh.hostId !== activeHostScope) return false;
        if (sh.quickId && quickId && sh.quickId !== quickId) return false;
        return true;
      });
    }
    return extractWorkbenchShells(terminalTab?.payload).filter((sh) => {
      if (sh.hostId && sh.hostId !== activeHostScope) return false;
      if (sh.quickId) return false;
      if (sh.project && pmSlug && sh.project.toLowerCase() !== pmSlug.toLowerCase()) return false;
      return true;
    });
  }, [isQuickScope, quickBucket.shells, terminalTab?.payload, activeHostScope, pmSlug, quickId]);

  const persistedActiveAddr = isQuickScope
    ? quickBucket.activeShellAddress
    : typeof terminalTab?.payload?.activeShellAddress === 'string'
      ? terminalTab.payload.activeShellAddress
      : '';
  const persistedClosedAll = isQuickScope
    ? quickBucket.closedAll
    : terminalTab?.payload?.closedAll === true;

  const activeShellAddress = useMemo(() => {
    if (persistedActiveAddr && persistedShells.some((s) => s.address === persistedActiveAddr)) {
      return persistedActiveAddr;
    }
    return persistedShells[0]?.address ?? '';
  }, [persistedActiveAddr, persistedShells]);

  const activeShell = useMemo(
    () => persistedShells.find((s) => s.address === activeShellAddress) ?? null,
    [persistedShells, activeShellAddress],
  );

  const [spawning, setSpawning] = useState<boolean>(false);
  const [restarting, setRestarting] = useState<boolean>(false);
  const [closingShellAddr, setClosingShellAddr] = useState<string>('');
  const [failedCloseShell, setFailedCloseShell] = useState<WorkbenchShellSession | null>(null);
  const [spawnError, setSpawnError] = useState<string>('');
  const [shellEnded, setShellEnded] = useState<boolean>(false);
  const [ctrlArmed, setCtrlArmed] = useState<boolean>(false);
  const [clearSignal, setClearSignal] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [copiedCd, setCopiedCd] = useState<boolean>(false);

  const verifiedShellsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef<boolean>(true);
  const ptyApiRef = useRef<{
    write: (data: string) => void;
    focus: () => void;
    blur: () => void;
    clear: () => void;
    refit: () => void;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const commitShellState = useCallback(
    (
      updater: (
        prevShells: WorkbenchShellSession[],
        prevActive: string,
      ) => {
        shells: WorkbenchShellSession[];
        activeShellAddress: string;
        closedAll?: boolean;
      },
    ) => {
      if (isQuickScope) {
        const cur = quickMobileShellsStore.get(quickBucketKey) ?? {
          shells: [],
          activeShellAddress: '',
          closedAll: false,
        };
        const next = updater(cur.shells, cur.activeShellAddress || cur.shells[0]?.address || '');
        quickMobileShellsStore.set(quickBucketKey, {
          shells: next.shells,
          activeShellAddress: next.activeShellAddress,
          closedAll: next.closedAll ?? false,
        });
        setQuickBucketTick((n) => n + 1);
        return;
      }
      dispatchSidePanel((prev) => {
        const hasTab = prev.tabs.some((item) => item.key === MOBILE_TERMINAL_TAB_KEY);
        const ensured = hasTab
          ? prev
          : openSideTab(prev, {
              kind: 'terminal',
              id: 'terminal',
              title: 'Terminal',
              pinned: true,
              payload: {},
            });
        const existing = ensured.tabs.find((item) => item.key === MOBILE_TERMINAL_TAB_KEY);
        const curShells = extractWorkbenchShells(existing?.payload);
        const curActive =
          typeof existing?.payload?.activeShellAddress === 'string'
            ? existing.payload.activeShellAddress
            : curShells[0]?.address ?? '';
        const next = updater(curShells, curActive);
        return updateSideTab(ensured, MOBILE_TERMINAL_TAB_KEY, {
          payload: {
            ...(existing?.payload || {}),
            shells: next.shells,
            activeShellAddress: next.activeShellAddress,
            closedAll: next.closedAll ?? false,
          },
        });
      });
    },
    [isQuickScope, quickBucketKey, dispatchSidePanel],
  );

  const ensureShellVerified = useCallback(
    async (shell: WorkbenchShellSession): Promise<boolean> => {
      if (shell.hostId && shell.hostId !== activeHostScope) {
        setShellEnded(true);
        setErrorMsg(
          zh
            ? '终端归属主机与当前网关不一致，已阻止访问。'
            : 'Access blocked: shell belongs to a different gateway host.',
        );
        return false;
      }
      if (isQuickScope) {
        if (shell.quickId && quickId && shell.quickId !== quickId) {
          setShellEnded(true);
          setErrorMsg(
            zh
              ? '终端归属会话与当前临时会话不一致，已阻止访问。'
              : 'Access blocked: shell belongs to a different quick session.',
          );
          return false;
        }
      } else if (shell.project && pmSlug && shell.project.toLowerCase() !== pmSlug.toLowerCase()) {
        setShellEnded(true);
        setErrorMsg(
          zh
            ? '终端归属项目与当前项目不一致，已阻止访问。'
            : 'Access blocked: shell belongs to a different project.',
        );
        return false;
      }

      const verifyKey = `${activeHostScope}::${scopeVerifyPrefix}::${shell.address}`;
      if (verifiedShellsRef.current.has(verifyKey)) {
        return true;
      }

      try {
        const verified = quickId
          ? await tauriBridge.hcVerifyWorkbenchShell(
              shell.address,
              null,
              shell.machine || null,
              quickId,
            )
          : await tauriBridge.hcVerifyWorkbenchShell(
              shell.address,
              pmSlug || null,
              shell.machine || null,
            );
        if (verified && !isVerifiedWorkbenchTerminal(verified, pmSlug, quickId)) {
          verifiedShellsRef.current.delete(verifyKey);
          if (mountedRef.current) {
            setShellEnded(true);
            setErrorMsg(
              zh
                ? '安全校验失败：目标终端不是当前作用域的独立工作台 Shell，已阻止接入。'
                : 'Security check failed: target terminal is not an isolated workbench shell for this scope.',
            );
          }
          return false;
        }
        verifiedShellsRef.current.add(verifyKey);
        return true;
      } catch (err) {
        verifiedShellsRef.current.delete(verifyKey);
        if (mountedRef.current) {
          setShellEnded(true);
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
        return false;
      }
    },
    [activeHostScope, isQuickScope, pmSlug, quickId, scopeVerifyPrefix, zh],
  );

  const spawnIndependentShell = useCallback(
    async (opts?: { cwd?: string; replaceAddress?: string; autoKey?: string }) => {
      const targetCwd = (opts?.cwd ?? primaryCwd ?? '').trim();
      const autoKey = opts?.autoKey;
      setSpawning(true);
      setSpawnError('');
      setErrorMsg('');

      let spawnPromise: Promise<HcTerminal>;
      let createdAutoKey = false;
      if (autoKey && inFlightMobileAutoSpawn.has(autoKey)) {
        spawnPromise = inFlightMobileAutoSpawn.get(autoKey)!;
      } else {
        spawnPromise = tauriBridge.hcSpawnWorkbenchShell({
          cwd: targetCwd || null,
          machine: machine || null,
          project: pmSlug || null,
          ...(quickId ? { quickId } : {}),
        });
        if (autoKey) {
          inFlightMobileAutoSpawn.set(autoKey, spawnPromise);
          createdAutoKey = true;
        }
      }

      try {
        const created = await spawnPromise;
        const addr = String(created?.address ?? '').trim();
        if (!addr) {
          throw new Error(
            zh ? '未能获取新建终端的地址。' : 'Failed to obtain new workbench shell address.',
          );
        }
        const shellCwd = String(created?.cwd ?? '').trim() || targetCwd;
        verifiedShellsRef.current.add(`${activeHostScope}::${scopeVerifyPrefix}::${addr}`);

        commitShellState((prevShells) => {
          if (prevShells.some((s) => s.address === addr)) {
            return { shells: prevShells, activeShellAddress: addr, closedAll: false };
          }
          if (opts?.replaceAddress) {
            const idx = prevShells.findIndex((s) => s.address === opts.replaceAddress);
            const preservedLabel =
              idx >= 0 ? prevShells[idx].label : nextMobileShellLabel(prevShells);
            const nextShell: WorkbenchShellSession = {
              address: addr,
              label: preservedLabel,
              cwd: shellCwd,
              machine,
              hostId: activeHostScope,
              ...(pmSlug ? { project: pmSlug } : {}),
              ...(quickId ? { quickId } : {}),
            };
            const nextShells =
              idx >= 0
                ? prevShells.map((s, i) => (i === idx ? nextShell : s))
                : [...prevShells, nextShell];
            return { shells: nextShells, activeShellAddress: addr, closedAll: false };
          }
          const nextShell: WorkbenchShellSession = {
            address: addr,
            label: nextMobileShellLabel(prevShells),
            cwd: shellCwd,
            machine,
            hostId: activeHostScope,
            ...(pmSlug ? { project: pmSlug } : {}),
            ...(quickId ? { quickId } : {}),
          };
          return {
            shells: [...prevShells, nextShell],
            activeShellAddress: addr,
            closedAll: false,
          };
        });

        if (mountedRef.current) {
          setShellEnded(false);
          setFailedCloseShell(null);
        }
      } catch (err) {
        if (mountedRef.current) {
          setSpawnError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (createdAutoKey && autoKey && inFlightMobileAutoSpawn.get(autoKey) === spawnPromise) {
          inFlightMobileAutoSpawn.delete(autoKey);
        }
        if (mountedRef.current) {
          setSpawning(false);
        }
      }
    },
    [primaryCwd, machine, pmSlug, quickId, scopeVerifyPrefix, activeHostScope, zh, commitShellState],
  );

  // Auto-spawn one fresh independent shell when opening mobile Terminal with no active shells yet
  const autoSpawnTriggeredRef = useRef<string>('');
  useEffect(() => {
    if (!open) return;
    const scopeKey = `mobile:${activeHostScope}:${projectKey}`;
    if (persistedShells.length > 0 || persistedClosedAll || spawnError || spawning) {
      return;
    }
    if (autoSpawnTriggeredRef.current === scopeKey) {
      return;
    }
    autoSpawnTriggeredRef.current = scopeKey;
    void spawnIndependentShell({ cwd: primaryCwd, autoKey: scopeKey });
  }, [
    open,
    activeHostScope,
    projectKey,
    persistedShells.length,
    persistedClosedAll,
    spawnError,
    spawning,
    primaryCwd,
    spawnIndependentShell,
  ]);

  // Reset transient error/modifier state cleanly when closed or switching host/project
  useEffect(() => {
    if (!open) {
      setCtrlArmed(false);
    }
  }, [open]);

  useEffect(() => {
    setSpawnError('');
    setErrorMsg('');
    setFailedCloseShell(null);
    setShellEnded(false);
    setCtrlArmed(false);
  }, [activeHostScope, projectKey]);

  const handleSelectShell = useCallback(
    (addr: string) => {
      setErrorMsg('');
      setShellEnded(false);
      setCtrlArmed(false);
      commitShellState((prevShells) => ({
        shells: prevShells,
        activeShellAddress: addr,
        closedAll: false,
      }));
    },
    [commitShellState],
  );

  const handleCloseShell = useCallback(
    async (shell: WorkbenchShellSession) => {
      if (closingShellAddr === shell.address) return;
      setClosingShellAddr(shell.address);
      setErrorMsg('');
      setFailedCloseShell(null);
      try {
        const targetProject = isQuickScope ? null : pmSlug || shell.project || null;
        const targetQuick = isQuickScope ? quickId || shell.quickId || null : null;
        const res = targetQuick
          ? await tauriBridge.hcCloseWorkbenchShell(
              shell.address,
              shell.machine || null,
              null,
              targetQuick,
            )
          : await tauriBridge.hcCloseWorkbenchShell(
              shell.address,
              shell.machine || null,
              targetProject,
            );
        if (res && typeof res.code === 'number' && res.code !== 0) {
          const detail = (res.stderr || res.stdout || '').trim();
          if (mountedRef.current) {
            setFailedCloseShell(shell);
            setErrorMsg(
              detail ||
                (zh
                  ? `关闭终端失败（退出码 ${res.code}），已保留入口以便重试。`
                  : `Failed to close shell (exit ${res.code}); shell kept for retry.`),
            );
          }
          return;
        }
        verifiedShellsRef.current.delete(`${activeHostScope}::${scopeVerifyPrefix}::${shell.address}`);
        commitShellState((prevShells, prevActive) => {
          const remaining = prevShells.filter((s) => s.address !== shell.address);
          const nextActive =
            prevActive === shell.address ? (remaining[0]?.address ?? '') : prevActive;
          return {
            shells: remaining,
            activeShellAddress: nextActive,
            closedAll: remaining.length === 0,
          };
        });
      } catch (err) {
        if (mountedRef.current) {
          setFailedCloseShell(shell);
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setClosingShellAddr((cur) => (cur === shell.address ? '' : cur));
        }
      }
    },
    [closingShellAddr, activeHostScope, isQuickScope, pmSlug, quickId, scopeVerifyPrefix, commitShellState, zh],
  );

  const handleRestartShell = useCallback(async () => {
    if (!activeShell || restarting || spawning) return;
    const oldShell = activeShell;
    setRestarting(true);
    setErrorMsg('');
    setFailedCloseShell(null);
    try {
      const targetProject = isQuickScope ? null : pmSlug || oldShell.project || null;
      const targetQuick = isQuickScope ? quickId || oldShell.quickId || null : null;
      const closeRes = targetQuick
        ? await tauriBridge.hcCloseWorkbenchShell(
            oldShell.address,
            oldShell.machine || null,
            null,
            targetQuick,
          )
        : await tauriBridge.hcCloseWorkbenchShell(
            oldShell.address,
            oldShell.machine || null,
            targetProject,
          );
      if (closeRes && typeof closeRes.code === 'number' && closeRes.code !== 0) {
        const detail = (closeRes.stderr || closeRes.stdout || '').trim();
        if (mountedRef.current) {
          setFailedCloseShell(oldShell);
          setErrorMsg(
            detail ||
              (zh
                ? `关闭旧终端失败（退出码 ${closeRes.code}），重启已取消。`
                : `Failed to close previous shell (exit ${closeRes.code}); restart cancelled.`),
          );
        }
        return;
      }
      verifiedShellsRef.current.delete(`${activeHostScope}::${scopeVerifyPrefix}::${oldShell.address}`);
      await spawnIndependentShell({
        cwd: oldShell.cwd || primaryCwd,
        replaceAddress: oldShell.address,
      });
    } catch (err) {
      if (mountedRef.current) {
        setFailedCloseShell(oldShell);
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setRestarting(false);
      }
    }
  }, [activeShell, restarting, spawning, activeHostScope, isQuickScope, pmSlug, quickId, scopeVerifyPrefix, spawnIndependentShell, primaryCwd, zh]);

  const handleCopyCd = useCallback(async () => {
    const dir = activeShell?.cwd || primaryCwd;
    if (!dir) return;
    const cmd = formatShellCdCommand(dir);
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopiedCd(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedCd(false);
      }, 1600);
    } catch {
      /* ignore */
    }
  }, [activeShell?.cwd, primaryCwd]);

  const handleRetrySpawn = useCallback(() => {
    autoSpawnTriggeredRef.current = `mobile:${activeHostScope}:${projectKey}`;
    void spawnIndependentShell({ cwd: primaryCwd });
  }, [activeHostScope, projectKey, spawnIndependentShell, primaryCwd]);

  const sendKeySeq = useCallback((seq: string, opts?: { clearViewport?: boolean }) => {
    setCtrlArmed(false);
    if (opts?.clearViewport) {
      ptyApiRef.current?.clear();
      return;
    }
    ptyApiRef.current?.write(seq);
  }, []);

  const handleToggleKeyboard = useCallback(() => {
    if (keyboard.isOpen) {
      ptyApiRef.current?.blur();
    } else {
      ptyApiRef.current?.focus();
    }
  }, [keyboard.isOpen]);

  const handlePtyReady = useCallback(
    (
      api: {
        write: (data: string) => void;
        focus: () => void;
        blur: () => void;
        clear: () => void;
        refit: () => void;
      } | null,
    ) => {
      ptyApiRef.current = api;
    },
    [],
  );

  const handleDisarmCtrl = useCallback(() => {
    setCtrlArmed(false);
  }, []);

  const handleShellEndedChange = useCallback((ended: boolean) => {
    if (mountedRef.current) setShellEnded(ended);
  }, []);

  const handleStreamError = useCallback((msg: string) => {
    if (mountedRef.current) setErrorMsg(msg);
  }, []);

  if (!open) return null;

  const displayDir = activeShell?.cwd || primaryCwd;
  const legacyGatewayNotice =
    isLegacyGatewayTerminalError(spawnError) || isLegacyGatewayTerminalError(errorMsg);

  const preventFocusSteal = (e: React.SyntheticEvent) => {
    e.preventDefault();
  };

  return (
    <div
      data-testid={testId}
      data-keyboard-open={keyboard.isOpen ? 'true' : 'false'}
      style={{
        position: 'fixed',
        top: keyboard.viewportTop,
        left: 0,
        right: 0,
        bottom: keyboard.bottomOffset,
        zIndex: 230,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--m-bg)',
        color: 'var(--m-ink)',
        overflow: 'hidden',
      }}
    >
      {/* Compact iOS Top Bar: Back + Independent Shell Pills + New / Clear / Restart */}
      <header
        data-testid="mobile-terminal-header"
        style={{
          paddingTop: 'calc(6px + var(--mobile-header-safe-top, env(safe-area-inset-top)))',
          paddingLeft: 12,
          paddingRight: 12,
          paddingBottom: 8,
          borderBottom: '1px solid var(--m-line)',
          backgroundColor: 'var(--m-bg)',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          data-testid="mobile-terminal-back-btn"
          className="mobile-circle-btn"
          aria-label={zh ? '返回项目对话' : 'Back to conversation'}
          onClick={onClose}
          style={{ width: 32, height: 32, flexShrink: 0 }}
        >
          <ChevronLeft size={18} />
        </button>

        <div
          className="scrollbar-hidden"
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            overflowX: 'auto',
          }}
        >
          {persistedShells.map((sh) => {
            const isSelected = sh.address === activeShell?.address;
            return (
              <div
                key={sh.address}
                data-testid={`mobile-terminal-shell-pill-${sh.address}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  height: 30,
                  padding: '0 4px 0 9px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: isSelected ? 'var(--m-surface-2)' : 'transparent',
                  border: isSelected ? '1px solid var(--m-line-strong)' : '1px solid var(--m-line)',
                  color: isSelected ? 'var(--m-ink)' : 'var(--m-ink-2)',
                  fontSize: 12,
                  gap: 5,
                  flexShrink: 0,
                }}
              >
                <button
                  type="button"
                  onClick={() => handleSelectShell(sh.address)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    color: 'inherit',
                    fontSize: 'inherit',
                    fontWeight: isSelected ? 600 : 500,
                  }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor:
                        isSelected && shellEnded ? 'var(--m-ink-3)' : 'var(--m-dot-work)',
                      flexShrink: 0,
                    }}
                  />
                  <span>{sh.label}</span>
                </button>
                <button
                  type="button"
                  data-testid={`mobile-terminal-close-pill-${sh.address}`}
                  disabled={closingShellAddr === sh.address}
                  onClick={() => void handleCloseShell(sh)}
                  aria-label={`${t(lang, 'workbenchTerminalCloseShell')} ${sh.label}`}
                  style={{
                    width: 22,
                    height: 22,
                    borderRadius: 'var(--radius-pill)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--m-ink-3)',
                  }}
                >
                  {closingShellAddr === sh.address ? (
                    <Loader2 size={11} className="spinner" />
                  ) : (
                    <X size={11} />
                  )}
                </button>
              </div>
            );
          })}

          <button
            type="button"
            data-testid="mobile-terminal-new-shell-btn"
            disabled={spawning}
            onClick={() => void spawnIndependentShell({ cwd: primaryCwd })}
            aria-label={t(lang, 'workbenchTerminalNewShell')}
            style={{
              height: 30,
              padding: persistedShells.length ? '0 9px' : '0 11px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              border: '1px solid var(--m-line)',
              color: 'var(--m-ink)',
              fontSize: 12,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              flexShrink: 0,
              opacity: spawning ? 0.55 : 1,
            }}
          >
            {spawning ? <Loader2 size={12} className="spinner" /> : <Plus size={13} />}
            {!persistedShells.length && <span>{t(lang, 'workbenchTerminalNewShell')}</span>}
          </button>
        </div>

        {activeShell && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <button
              type="button"
              data-testid="mobile-terminal-clear-btn"
              disabled={shellEnded}
              onPointerDown={preventFocusSteal}
              onMouseDown={preventFocusSteal}
              onClick={() => setClearSignal((n) => n + 1)}
              aria-label={t(lang, 'workbenchTerminalClear')}
              className="mobile-circle-btn"
              style={{ width: 30, height: 30, opacity: shellEnded ? 0.4 : 1 }}
            >
              <Eraser size={13} />
            </button>
            <button
              type="button"
              data-testid="mobile-terminal-restart-btn"
              disabled={restarting || spawning}
              onClick={() => void handleRestartShell()}
              aria-label={t(lang, 'workbenchTerminalRestart')}
              className="mobile-circle-btn"
              style={{ width: 30, height: 30, opacity: restarting || spawning ? 0.45 : 1 }}
            >
              {restarting ? <Loader2 size={13} className="spinner" /> : <RotateCcw size={13} />}
            </button>
          </div>
        )}
      </header>

      {/* Slim Project Path & Active Address Meta Bar (hidden when keyboard is up to maximize PTY rows) */}
      {activeShell && !keyboard.isOpen && (
        <div
          style={{
            padding: '4px 14px',
            borderBottom: '1px solid var(--m-line)',
            backgroundColor: 'var(--m-surface-1)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            fontSize: 11,
            color: 'var(--m-ink-3)',
            flexShrink: 0,
          }}
        >
          <span
            className="font-mono"
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {machine ? `${machine}:` : ''}
            {displayDir ? shortPath(displayDir, bootstrap?.homeDir) : '~'}
          </span>
          <span
            data-testid="mobile-terminal-active-address"
            className="font-mono"
            style={{
              padding: '1px 6px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--m-surface-2)',
              color: 'var(--m-ink-2)',
              fontSize: 10.5,
              flexShrink: 0,
            }}
          >
            {activeShell.address}
          </span>
        </div>
      )}

      {/* Legacy Gateway Upgrade Notice or Error Banner */}
      {(errorMsg || (legacyGatewayNotice && activeShell)) && (
        <div
          data-testid={
            legacyGatewayNotice ? 'mobile-terminal-legacy-notice' : 'mobile-terminal-error-banner'
          }
          style={{
            padding: '7px 14px',
            borderBottom: '1px solid var(--m-line)',
            backgroundColor: 'color-mix(in srgb, var(--ansi1) 10%, transparent)',
            color: 'var(--ansi1)',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
            {legacyGatewayNotice
              ? zh
                ? '当前主机网关版本暂不支持原生交互式终端（/api/v1/workbench/shell/ws），请升级主机端 dudu 服务后重试。'
                : 'This host gateway does not support native PTY terminals (/api/v1/workbench/shell/ws). Upgrade the host dudu service and retry.'
              : errorMsg}
          </span>
          {failedCloseShell && (
            <button
              type="button"
              data-testid="mobile-terminal-retry-close-btn"
              disabled={closingShellAddr === failedCloseShell.address}
              onClick={() => void handleCloseShell(failedCloseShell)}
              style={{
                height: 26,
                padding: '0 9px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--m-bg)',
                border: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
                color: 'var(--ansi1)',
                fontSize: 11.5,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
              }}
            >
              <RotateCcw size={11} />
              <span>{zh ? '重试关闭' : 'Retry'}</span>
            </button>
          )}
        </div>
      )}

      {activeShell && shellEnded && !errorMsg && (
        <div
          data-testid="mobile-terminal-ended-banner"
          style={{
            padding: '6px 14px',
            borderBottom: '1px solid var(--m-line)',
            backgroundColor: 'var(--m-surface-2)',
            color: 'var(--m-ink-2)',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span>{t(lang, 'workbenchTerminalEnded')}</span>
          <button
            type="button"
            onClick={() => void handleRestartShell()}
            style={{
              height: 26,
              padding: '0 10px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-bg)',
              border: '1px solid var(--m-line-strong)',
              color: 'var(--m-ink)',
              fontSize: 11.5,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <RotateCcw size={11} />
            <span>{t(lang, 'workbenchTerminalRestart')}</span>
          </button>
        </div>
      )}

      {/* Main Terminal Viewport or Status States */}
      {activeShell ? (
        <>
          <MobilePtyCanvas
            key={`${activeHostScope}:${activeShell.address}`}
            shell={activeShell}
            theme={theme}
            pmSlug={pmSlug}
            quickId={quickId}
            activeHostScope={activeHostScope}
            lang={lang}
            keyboardOpen={keyboard.isOpen}
            keyboardHeight={keyboard.keyboardHeight}
            viewportTop={keyboard.viewportTop}
            bottomOffset={keyboard.bottomOffset}
            ctrlArmed={ctrlArmed}
            onDisarmCtrl={handleDisarmCtrl}
            clearSignal={clearSignal}
            onPtyReady={handlePtyReady}
            ensureShellVerified={ensureShellVerified}
            onShellEndedChange={handleShellEndedChange}
            onStreamError={handleStreamError}
          />

          {/* Tactile Mobile Accessory Key Bar (flush above iOS soft keyboard, zero double-offset) */}
          <div
            data-testid="mobile-terminal-keybar"
            role="toolbar"
            aria-label={zh ? '终端快捷按键条' : 'Terminal quick keys'}
            style={{
              borderTop: '1px solid var(--m-line)',
              backgroundColor: 'var(--m-surface-1)',
              paddingTop: 6,
              paddingLeft: 8,
              paddingRight: 8,
              paddingBottom: keyboard.isOpen
                ? 6
                : 'calc(6px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              flexShrink: 0,
            }}
          >
            <div
              className="scrollbar-hidden"
              style={{
                flex: 1,
                minWidth: 0,
                display: 'flex',
                alignItems: 'center',
                gap: 5,
                overflowX: 'auto',
              }}
            >
              <button
                type="button"
                data-testid="mobile-term-key-esc"
                className="m-term-key font-mono"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x1b')}
              >
                Esc
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-tab"
                className="m-term-key font-mono"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\t')}
              >
                Tab
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-ctrl"
                aria-pressed={ctrlArmed}
                className={`m-term-key font-mono${ctrlArmed ? ' m-term-key--active' : ''}`}
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => setCtrlArmed((v) => !v)}
              >
                Ctrl
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-ctrl-c"
                className="m-term-key font-mono"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x03')}
              >
                ^C
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-ctrl-d"
                className="m-term-key font-mono"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x04')}
              >
                ^D
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-ctrl-l"
                className="m-term-key font-mono"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x0c', { clearViewport: true })}
              >
                ^L
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-up"
                aria-label="Up"
                className="m-term-key"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x1b[A')}
              >
                <ArrowUp size={13.5} />
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-down"
                aria-label="Down"
                className="m-term-key"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x1b[B')}
              >
                <ArrowDown size={13.5} />
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-left"
                aria-label="Left"
                className="m-term-key"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x1b[D')}
              >
                <ArrowLeft size={13.5} />
              </button>
              <button
                type="button"
                data-testid="mobile-term-key-right"
                aria-label="Right"
                className="m-term-key"
                onPointerDown={preventFocusSteal}
                onMouseDown={preventFocusSteal}
                onClick={() => sendKeySeq('\x1b[C')}
              >
                <ArrowRight size={13.5} />
              </button>
            </div>

            <button
              type="button"
              data-testid="mobile-term-key-kb"
              aria-label={keyboard.isOpen ? (zh ? '收起键盘' : 'Hide keyboard') : (zh ? '弹出键盘' : 'Show keyboard')}
              className={`m-term-key${keyboard.isOpen ? ' m-term-key--active' : ''}`}
              onPointerDown={preventFocusSteal}
              onMouseDown={preventFocusSteal}
              onClick={handleToggleKeyboard}
              style={{ flexShrink: 0, padding: '0 9px' }}
            >
              <Keyboard size={14} />
            </button>
          </div>
        </>
      ) : spawning ? (
        <div
          data-testid="mobile-terminal-spawning"
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            padding: '28px 24px',
            textAlign: 'center',
          }}
        >
          <Loader2 size={18} className="spinner" style={{ color: 'var(--m-ink-3)' }} />
          <div style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--m-ink)' }}>
            {t(lang, 'workbenchTerminalStarting')}
          </div>
          {displayDir && (
            <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}>
              {machine ? `${machine}:` : ''}
              {shortPath(displayDir, bootstrap?.homeDir)}
            </div>
          )}
        </div>
      ) : spawnError ? (
        <div
          data-testid={
            legacyGatewayNotice ? 'mobile-terminal-legacy-notice' : 'mobile-terminal-spawn-error'
          }
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            padding: '28px 24px',
            textAlign: 'center',
          }}
        >
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--ansi1) 12%, transparent)',
              border: '1px solid color-mix(in srgb, var(--ansi1) 25%, transparent)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--ansi1)',
            }}
          >
            <TerminalIcon size={18} />
          </div>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--m-ink)' }}>
            {legacyGatewayNotice
              ? zh
                ? '网关版本暂不支持移动终端'
                : 'Gateway upgrade required'
              : t(lang, 'workbenchTerminalSpawnFailed')}
          </div>
          <div
            className="font-mono"
            style={{
              maxWidth: 320,
              fontSize: 11.5,
              lineHeight: 1.5,
              color: 'var(--m-ink-2)',
              padding: '8px 12px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--m-surface-2)',
              border: '1px solid var(--m-line)',
              wordBreak: 'break-word',
            }}
          >
            {legacyGatewayNotice
              ? zh
                ? '当前主机网关缺少原生 PTY 终端接口（/api/v1/workbench/shell/ws），请升级主机端 dudu 服务后重试。'
                : 'This host gateway does not expose native PTY endpoints (/api/v1/workbench/shell/ws). Please upgrade the host dudu service.'
              : spawnError}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <button
              type="button"
              data-testid="mobile-terminal-retry-spawn-btn"
              onClick={handleRetrySpawn}
              style={{
                height: 34,
                padding: '0 14px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-ink)',
                color: 'var(--m-bg)',
                fontSize: 12.5,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <RotateCcw size={12.5} />
              <span>{t(lang, 'workbenchTerminalRetry')}</span>
            </button>
            {displayDir && (
              <button
                type="button"
                data-testid="mobile-terminal-copy-cd-btn"
                onClick={() => void handleCopyCd()}
                style={{
                  height: 34,
                  padding: '0 14px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  border: '1px solid var(--m-line)',
                  color: 'var(--m-ink)',
                  fontSize: 12.5,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {copiedCd ? (
                  <Check size={12.5} style={{ color: 'var(--m-dot-work)' }} />
                ) : (
                  <Copy size={12.5} />
                )}
                <span>{t(lang, 'workbenchTerminalCopyCd')}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div
          data-testid="mobile-terminal-empty-state"
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            padding: '28px 24px',
            textAlign: 'center',
          }}
        >
          <div
            style={{
              width: 40,
              height: 40,
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--m-surface-2)',
              border: '1px solid var(--m-line)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--m-ink-2)',
            }}
          >
            <TerminalIcon size={18} />
          </div>
          <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--m-ink)' }}>
            {t(lang, 'workbenchTerminalNoLive')}
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--m-ink-2)', maxWidth: 290, lineHeight: 1.5 }}>
            {t(lang, 'workbenchTerminalIsolatedHint')}
          </div>
          <button
            type="button"
            data-testid="mobile-terminal-start-shell-btn"
            onClick={() => void spawnIndependentShell({ cwd: primaryCwd })}
            style={{
              height: 36,
              padding: '0 16px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-ink)',
              color: 'var(--m-bg)',
              fontSize: 13,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Plus size={14} />
            <span>{t(lang, 'workbenchTerminalNewShell')}</span>
          </button>
        </div>
      )}
    </div>
  );
};

export default MobileTerminalView;
