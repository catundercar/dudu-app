import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal as XTerm, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import {
  Check,
  Copy,
  Eraser,
  ExternalLink,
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
  matchAppZoomShortcut,
  projectFolders,
  shortPath,
  type SideTab,
  t,
  type ThemeName,
  updateSideTab,
  type WorkbenchShellSession,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { THEME_PALETTES } from '../../styles/themePalettes.js';

export interface TerminalTabViewProps {
  tab: SideTab;
}

function nextShellLabel(shells: WorkbenchShellSession[]): string {
  const used = new Set(shells.map((s) => s.label));
  let n = 1;
  while (used.has(`Shell ${n}`)) {
    n += 1;
  }
  return `Shell ${n}`;
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Formats a POSIX-safe `cd` command:
 * - Keeps `~` / `~/` unquoted so the shell expands `$HOME`, while single-quoting any subpath
 *   so `$VAR`, spaces, backticks, and quotes are treated strictly as literal characters.
 * - Single-quotes non-tilde paths so `$VAR` is never expanded as an environment variable.
 */
export function formatShellCdCommand(rawDir: string): string {
  const dir = String(rawDir ?? '').trim();
  if (!dir) return '';
  if (dir === '~') return 'cd ~';
  if (dir.startsWith('~/')) {
    const rest = dir.slice(2);
    return rest ? `cd ~/${posixSingleQuote(rest)}` : 'cd ~';
  }
  return `cd ${posixSingleQuote(dir)}`;
}

export function isVerifiedWorkbenchTerminal(
  term: HcTerminal,
  expectedProject: string,
  expectedQuickId = '',
): boolean {
  const labels = term.labels ?? {};
  if (String(labels.dudu_workbench_shell ?? '').trim() !== '1') return false;
  if (String(labels.pm ?? '').trim() || String(labels.task ?? '').trim()) return false;
  const cleanQuick = expectedQuickId.trim();
  const actualQuick = String(labels.dudu_quick ?? '').trim();
  if (cleanQuick) {
    if (!actualQuick || actualQuick !== cleanQuick) {
      return false;
    }
  } else if (actualQuick) {
    return false;
  }
  const cleanProj = expectedProject.trim();
  if (cleanProj) {
    const actualProj = String(labels.dudu_project ?? '').trim();
    if (!actualProj || actualProj.toLowerCase() !== cleanProj.toLowerCase()) {
      return false;
    }
  }
  return true;
}

type PaletteEntry = {
  background: string;
  surface: string;
  raised: string;
  border: string;
  foreground: string;
  muted: string;
  dim: string;
  accent: string;
  ansi1: string;
  ansi2: string;
  ansi3: string;
  ansi4: string;
  ansi5: string;
  ansi6: string;
};

function resolveCssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return fallback;
  }
  try {
    const val = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return val || fallback;
  } catch {
    return fallback;
  }
}

export function buildXtermTheme(themeName: ThemeName): {
  xtermTheme: ITheme;
  fontFamily: string;
  fgHex: string;
  bgHex: string;
  cursorHex: string;
} {
  const palettes = THEME_PALETTES as Record<string, PaletteEntry>;
  const pal = palettes[themeName] ?? palettes.graphite;
  const isLight = themeName === 'paper';

  const bg = resolveCssVar('--background', pal.background);
  const fg = resolveCssVar('--foreground', pal.foreground);
  const muted = resolveCssVar('--muted', pal.muted);
  const dim = resolveCssVar('--dim', pal.dim);
  const raised = resolveCssVar('--raised', pal.raised);
  const selectionBg = resolveCssVar('--selected', raised);
  const red = resolveCssVar('--ansi1', pal.ansi1);
  const green = resolveCssVar('--ansi2', pal.ansi2);
  const yellow = resolveCssVar('--ansi3', pal.ansi3);
  const blue = resolveCssVar('--ansi4', pal.ansi4);
  const magenta = resolveCssVar('--ansi5', pal.ansi5);
  const cyan = resolveCssVar('--ansi6', pal.ansi6);
  const fontFamily = resolveCssVar(
    '--font-mono',
    '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace',
  );

  return {
    xtermTheme: {
      background: bg,
      foreground: fg,
      cursor: fg,
      cursorAccent: bg,
      selectionBackground: selectionBg,
      black: isLight ? fg : raised,
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      white: isLight ? muted : fg,
      brightBlack: dim,
      brightRed: red,
      brightGreen: green,
      brightYellow: yellow,
      brightBlue: blue,
      brightMagenta: magenta,
      brightCyan: cyan,
      brightWhite: isLight ? fg : fg,
    },
    fontFamily,
    fgHex: pal.foreground,
    bgHex: pal.background,
    cursorHex: pal.foreground,
  };
}

export function hexToOscRgb(hex: string): string | null {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `rgb:${r}${r}/${g}${g}/${b}${b}`;
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
}

// Guard against React StrictMode double-mount spawning two shells for the same newly opened tab.
const inFlightAutoSpawnByKey = new Map<string, Promise<HcTerminal>>();

interface NativePtyViewportProps {
  shell: WorkbenchShellSession;
  theme: ThemeName;
  pmSlug: string;
  activeHostScope: string;
  lang: 'zh' | 'en';
  clearSignal: number;
  ensureShellVerified: (shell: WorkbenchShellSession) => Promise<boolean>;
  onShellEndedChange: (ended: boolean, code: number | null) => void;
  onStreamError: (msg: string) => void;
}

function NativePtyViewport({
  shell,
  theme,
  pmSlug,
  activeHostScope,
  lang,
  clearSignal,
  ensureShellVerified,
  onShellEndedChange,
  onStreamError,
}: NativePtyViewportProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyRef = useRef<WorkbenchPtyConnection | null>(null);
  const themeColorsRef = useRef<{ fgHex: string; bgHex: string; cursorHex: string }>({
    fgHex: '',
    bgHex: '',
    cursorHex: '',
  });
  const [connecting, setConnecting] = useState<boolean>(true);
  const [fallbackText, setFallbackText] = useState<string>('');
  const [xtermReady, setXtermReady] = useState<boolean>(false);

  const zh = lang === 'zh';

  // Keep latest callbacks in refs so main PTY lifecycle effect only depends on shell identity
  const ensureVerifiedRef = useRef(ensureShellVerified);
  ensureVerifiedRef.current = ensureShellVerified;
  const onEndedRef = useRef(onShellEndedChange);
  onEndedRef.current = onShellEndedChange;
  const onErrorRef = useRef(onStreamError);
  onErrorRef.current = onStreamError;

  // Update xterm theme live when dudu-app theme changes (Paper / Graphite / Ink / Moss)
  // and also watch `document.documentElement[data-theme]` in case theme changes externally.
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

  // Handle Clear toolbar button trigger
  const lastClearRef = useRef<number>(clearSignal);
  useEffect(() => {
    if (clearSignal === lastClearRef.current) return;
    lastClearRef.current = clearSignal;
    termRef.current?.clear();
    ptyRef.current?.write('\x0c');
    termRef.current?.focus();
  }, [clearSignal]);

  // Mount xterm.js instance + attach real bidirectional PTY stream + live ResizeObserver fit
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
    let initialCols = 100;
    let initialRows = 30;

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
          fontSize: 12.5,
          lineHeight: 1.38,
          scrollback: 5000,
          macOptionIsMeta: true,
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

        // Answer OSC 10 (fg), 11 (bg), 12 (cursor) queries immediately so bat/vim/delta detect Light vs Dark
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

        const isMac = isMacPlatform();
        term.attachCustomKeyEventHandler((ev) => {
          if (ev.type !== 'keydown') return true;
          const keyLower = ev.key.toLowerCase();

          // Copy selection: Cmd+C (macOS) or Ctrl+Shift+C (Windows/Linux)
          if (
            ((isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) ||
              (!isMac && ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey)) &&
            keyLower === 'c'
          ) {
            if (term?.hasSelection()) {
              const sel = term.getSelection();
              if (sel) {
                void navigator.clipboard?.writeText(sel).catch(() => {});
              }
              return false;
            }
            // On macOS, Cmd+C without selection should not send anything to PTY
            if (isMac) return false;
          }

          // Paste: Cmd+V (macOS) or Ctrl+Shift+V (Windows/Linux) -> let browser paste event fire into xterm
          if (
            ((isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) ||
              (!isMac && ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey)) &&
            keyLower === 'v'
          ) {
            return false;
          }

          // Clear terminal scrollback: Cmd+K on macOS (prevent global search modal from opening over terminal)
          if (isMac && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey && keyLower === 'k') {
            ev.preventDefault();
            ev.stopPropagation();
            term?.clear();
            return false;
          }

          // Allow desktop app zoom shortcuts (Cmd+=/+/-/0) on macOS to bubble to the window handler
          // without xterm swallowing them; Ctrl+- on macOS and all Ctrl keys on Win/Linux stay with PTY.
          if (isMac && matchAppZoomShortcut(ev, true) !== null) {
            return false;
          }

          return true;
        });

        try {
          fitAddon.fit();
          if (term.cols >= 10 && term.rows >= 3) {
            initialCols = term.cols;
            initialRows = term.rows;
          }
        } catch {
          /* container may not have layout metrics yet */
        }

        termRef.current = term;
        fitRef.current = fitAddon;
        setXtermReady(true);

        term.onData((data) => {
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
              /* ignore transient hidden layout */
            }
          });
        };

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(scheduleFit);
          resizeObserver.observe(hostEl);
        }
        window.addEventListener('resize', scheduleFit);
        void document.fonts?.ready?.then(scheduleFit);

        term.focus();

        const cleanupListeners = () => {
          window.removeEventListener('resize', scheduleFit);
        };
        (hostEl as HTMLDivElement & { __duduCleanupResize?: () => void }).__duduCleanupResize =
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
    onEndedRef.current(false, null);

    void (async () => {
      try {
        const verified = await ensureVerifiedRef.current(shell);
        if (!verified || disposed) return;

        const conn = await tauriBridge.openWorkbenchPty({
          terminal: shell.address,
          machine: shell.machine || null,
          project: pmSlug || null,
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
          onExit(code) {
            if (disposed) return;
            onEndedRef.current(true, code);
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
          term.focus();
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
      if (fitRafId) window.cancelAnimationFrame(fitRafId);
      resizeObserver?.disconnect();
      const cleanupFn = (hostEl as HTMLDivElement & { __duduCleanupResize?: () => void })
        .__duduCleanupResize;
      cleanupFn?.();
      // Detach ONLY the PTY viewer stream; underlying `hc` shell remains alive across tab switches!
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
      className="dudu-xterm-host"
      data-testid="terminal-xterm-container"
      data-terminal-pty="true"
      onMouseDown={() => {
        termRef.current?.focus();
      }}
    >
      {!xtermReady && fallbackText && (
        <pre
          data-testid="terminal-fallback-output"
          className="font-mono"
          style={{
            margin: 0,
            height: '100%',
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            fontSize: 12.5,
            lineHeight: 1.45,
            color: 'var(--foreground)',
          }}
        >
          {fallbackText}
        </pre>
      )}
      {connecting && (
        <div
          data-testid="terminal-connecting-overlay"
          style={{
            position: 'absolute',
            top: 10,
            right: 12,
            padding: '3px 8px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border-subtle)',
            color: 'var(--muted)',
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

export function TerminalTabView({ tab }: TerminalTabViewProps) {
  // Intentionally NEVER reads `useApp().terminals` so workbench shells remain 100% isolated
  // from PM and worker conversation terminals.
  const { activePm, activeWorkbenchScope, bootstrap, hostId, lang, theme, dispatchSidePanel } = useApp();
  const zh = lang === 'zh';

  const folders = useMemo(() => {
    if (activeWorkbenchScope?.kind === 'quick') {
      const list: Array<{ alias: string; path: string }> = [];
      const cwd = String(activeWorkbenchScope.session.cwd || '').trim();
      if (cwd) {
        list.push({ alias: zh ? '沙箱' : 'sandbox', path: cwd });
      }
      if (activeWorkbenchScope.linkedPm) {
        for (const f of projectFolders(activeWorkbenchScope.linkedPm)) {
          if (!list.some((x) => x.path === f.path)) list.push(f);
        }
      }
      return list;
    }
    return projectFolders(activePm);
  }, [activeWorkbenchScope, activePm, zh]);
  const primaryCwd =
    activeWorkbenchScope?.kind === 'quick'
      ? String(activeWorkbenchScope.session.cwd || '') || folders[0]?.path || ''
      : folders[0]?.path || activePm?.repo || '';
  const machine =
    activeWorkbenchScope?.kind === 'quick'
      ? String(activeWorkbenchScope.session.machine ?? '')
      : String(activePm?.machine ?? '');
  const pmSlug =
    activeWorkbenchScope?.kind === 'quick'
      ? String(activeWorkbenchScope.linkedPm?.slug ?? activeWorkbenchScope.linkedPm?.project ?? '')
      : String(activePm?.slug ?? activePm?.project ?? '');
  const projectKey =
    activeWorkbenchScope?.kind === 'quick'
      ? `quick:${activeWorkbenchScope.quickId}`
      : activePm?.name ?? '__default__';
  const activeHostScope = String(hostId ?? '').trim() || 'local';

  // Strictly scope persisted shells to the active (hostId, project) tuple so shells
  // from another gateway or another project can never be reused.
  const persistedShells = useMemo(
    () =>
      extractWorkbenchShells(tab.payload).filter((sh) => {
        if (sh.hostId && sh.hostId !== activeHostScope) return false;
        if (sh.project && pmSlug && sh.project.toLowerCase() !== pmSlug.toLowerCase()) return false;
        return true;
      }),
    [tab.payload, activeHostScope, pmSlug],
  );
  const persistedActiveAddr =
    typeof tab.payload?.activeShellAddress === 'string' ? tab.payload.activeShellAddress : '';
  const persistedClosedAll = tab.payload?.closedAll === true;

  const [selectedFolderCwd, setSelectedFolderCwd] = useState<string>(primaryCwd);
  useEffect(() => {
    if (!folders.length) {
      setSelectedFolderCwd(primaryCwd);
      return;
    }
    if (!folders.some((f) => f.path === selectedFolderCwd)) {
      setSelectedFolderCwd(primaryCwd);
    }
  }, [folders, primaryCwd, selectedFolderCwd]);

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
  const [clearSignal, setClearSignal] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [infoMsg, setInfoMsg] = useState<string>('');
  const [copiedCwd, setCopiedCwd] = useState<boolean>(false);
  const [copiedCmd, setCopiedCmd] = useState<boolean>(false);

  const verifiedShellsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canOpenLocalExternal =
    tauriBridge.isTauri() && !tauriBridge.isRemoteModeActive() && !machine;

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
      if (shell.project && pmSlug && shell.project.toLowerCase() !== pmSlug.toLowerCase()) {
        setShellEnded(true);
        setErrorMsg(
          zh
            ? '终端归属项目与当前项目不一致，已阻止访问。'
            : 'Access blocked: shell belongs to a different project.',
        );
        return false;
      }

      const verifyKey = `${activeHostScope}::${pmSlug}::${shell.address}`;
      if (verifiedShellsRef.current.has(verifyKey)) {
        return true;
      }

      try {
        const verified = await tauriBridge.hcVerifyWorkbenchShell(
          shell.address,
          pmSlug || null,
          shell.machine || null,
        );
        if (verified && !isVerifiedWorkbenchTerminal(verified, pmSlug)) {
          verifiedShellsRef.current.delete(verifyKey);
          if (mountedRef.current) {
            setShellEnded(true);
            setErrorMsg(
              zh
                ? '安全校验失败：目标终端不是当前项目的独立工作台 Shell，已阻止接入。'
                : 'Security check failed: target terminal is not an isolated workbench shell for this project.',
            );
          }
          return false;
        }
        verifiedShellsRef.current.add(verifyKey);
        return true;
      } catch (err) {
        verifiedShellsRef.current.delete(verifyKey);
        if (mountedRef.current) {
          const msg = err instanceof Error ? err.message : String(err);
          setShellEnded(true);
          setErrorMsg(msg);
        }
        return false;
      }
    },
    [activeHostScope, pmSlug, zh],
  );

  const commitTabShellState = useCallback(
    (
      updater: (
        prevShells: WorkbenchShellSession[],
        prevActive: string,
      ) => {
        shells: WorkbenchShellSession[];
        activeShellAddress: string;
        closedAll?: boolean;
      },
      onTabMissing?: () => void,
    ) => {
      let missingHandled = false;
      dispatchSidePanel((prev) => {
        const existing = prev.tabs.find((item) => item.key === tab.key);
        if (!existing) {
          if (onTabMissing && !missingHandled) {
            missingHandled = true;
            queueMicrotask(onTabMissing);
          }
          return prev;
        }
        const curShells = extractWorkbenchShells(existing.payload);
        const curActive =
          typeof existing.payload?.activeShellAddress === 'string'
            ? existing.payload.activeShellAddress
            : curShells[0]?.address ?? '';
        const next = updater(curShells, curActive);
        return updateSideTab(prev, tab.key, {
          payload: {
            ...(existing.payload || {}),
            shells: next.shells,
            activeShellAddress: next.activeShellAddress,
            closedAll: next.closedAll ?? false,
            closeFailure: undefined,
          },
        });
      });
    },
    [dispatchSidePanel, tab.key],
  );

  const spawnIndependentShell = useCallback(
    async (opts?: { cwd?: string; replaceAddress?: string; autoKey?: string }) => {
      const targetCwd = (opts?.cwd ?? selectedFolderCwd ?? primaryCwd ?? '').trim();
      const autoKey = opts?.autoKey;
      setSpawning(true);
      setSpawnError('');
      setErrorMsg('');
      setInfoMsg('');

      let spawnPromise: Promise<HcTerminal>;
      let createdAutoKey = false;
      if (autoKey && inFlightAutoSpawnByKey.has(autoKey)) {
        spawnPromise = inFlightAutoSpawnByKey.get(autoKey)!;
      } else {
        spawnPromise = tauriBridge.hcSpawnWorkbenchShell({
          cwd: targetCwd || null,
          machine: machine || null,
          project: pmSlug || null,
        });
        if (autoKey) {
          inFlightAutoSpawnByKey.set(autoKey, spawnPromise);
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
        verifiedShellsRef.current.add(`${activeHostScope}::${pmSlug}::${addr}`);

        commitTabShellState(
          (prevShells) => {
            if (prevShells.some((s) => s.address === addr)) {
              return { shells: prevShells, activeShellAddress: addr, closedAll: false };
            }
            if (opts?.replaceAddress) {
              const existingIdx = prevShells.findIndex((s) => s.address === opts.replaceAddress);
              const preservedLabel =
                existingIdx >= 0 ? prevShells[existingIdx].label : nextShellLabel(prevShells);
              const nextShell: WorkbenchShellSession = {
                address: addr,
                label: preservedLabel,
                cwd: shellCwd,
                machine,
                hostId: activeHostScope,
                project: pmSlug,
              };
              const nextShells =
                existingIdx >= 0
                  ? prevShells.map((s, idx) => (idx === existingIdx ? nextShell : s))
                  : [...prevShells, nextShell];
              return { shells: nextShells, activeShellAddress: addr, closedAll: false };
            }
            const nextShell: WorkbenchShellSession = {
              address: addr,
              label: nextShellLabel(prevShells),
              cwd: shellCwd,
              machine,
              hostId: activeHostScope,
              project: pmSlug,
            };
            return {
              shells: [...prevShells, nextShell],
              activeShellAddress: addr,
              closedAll: false,
            };
          },
          () => {
            // If user closed the Terminal tab while spawn was in flight, immediately reap it.
            void tauriBridge
              .hcCloseWorkbenchShell(addr, machine || null, pmSlug || null)
              .catch(() => {});
          },
        );

        if (mountedRef.current) {
          setShellEnded(false);
          setFailedCloseShell(null);
        }
      } catch (err) {
        if (mountedRef.current) {
          setSpawnError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (createdAutoKey && autoKey && inFlightAutoSpawnByKey.get(autoKey) === spawnPromise) {
          inFlightAutoSpawnByKey.delete(autoKey);
        }
        if (mountedRef.current) {
          setSpawning(false);
        }
      }
    },
    [selectedFolderCwd, primaryCwd, machine, pmSlug, activeHostScope, zh, commitTabShellState],
  );

  // Auto-spawn one fresh independent shell when opening Terminal with no shells yet
  // (unless the user explicitly closed all shells or a previous spawn attempt errored).
  const autoSpawnTriggeredRef = useRef<string>('');
  useEffect(() => {
    const scopeKey = `${activeHostScope}:${projectKey}:${tab.key}`;
    if (persistedShells.length > 0 || persistedClosedAll || spawnError || spawning) {
      return;
    }
    if (autoSpawnTriggeredRef.current === scopeKey) {
      return;
    }
    autoSpawnTriggeredRef.current = scopeKey;
    void spawnIndependentShell({ cwd: primaryCwd, autoKey: scopeKey });
  }, [
    activeHostScope,
    projectKey,
    tab.key,
    persistedShells.length,
    persistedClosedAll,
    spawnError,
    spawning,
    primaryCwd,
    spawnIndependentShell,
  ]);

  const handleSelectShell = useCallback(
    (addr: string) => {
      setErrorMsg('');
      setInfoMsg('');
      setShellEnded(false);
      commitTabShellState((prevShells) => ({
        shells: prevShells,
        activeShellAddress: addr,
        closedAll: false,
      }));
    },
    [commitTabShellState],
  );

  const handleCloseShell = useCallback(
    async (shell: WorkbenchShellSession) => {
      if (closingShellAddr === shell.address) return;
      setClosingShellAddr(shell.address);
      setErrorMsg('');
      setInfoMsg('');
      setFailedCloseShell(null);
      try {
        const targetProject = pmSlug || shell.project || null;
        const res = await tauriBridge.hcCloseWorkbenchShell(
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
                  ? `关闭独立终端失败（退出码 ${res.code}），已保留入口以便重试。`
                  : `Failed to close shell (exit ${res.code}); shell kept so you can retry.`),
            );
          }
          return;
        }
        verifiedShellsRef.current.delete(`${activeHostScope}::${pmSlug}::${shell.address}`);
        commitTabShellState((prevShells, prevActive) => {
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
    [closingShellAddr, activeHostScope, pmSlug, commitTabShellState, zh],
  );

  const handleRestartShell = useCallback(async () => {
    if (!activeShell || restarting || spawning) return;
    const oldShell = activeShell;
    setRestarting(true);
    setErrorMsg('');
    setInfoMsg('');
    setFailedCloseShell(null);
    try {
      const targetProject = pmSlug || oldShell.project || null;
      const closeRes = await tauriBridge.hcCloseWorkbenchShell(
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
      verifiedShellsRef.current.delete(`${activeHostScope}::${pmSlug}::${oldShell.address}`);
      await spawnIndependentShell({
        cwd: oldShell.cwd || selectedFolderCwd || primaryCwd,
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
  }, [
    activeShell,
    restarting,
    spawning,
    activeHostScope,
    pmSlug,
    spawnIndependentShell,
    selectedFolderCwd,
    primaryCwd,
    zh,
  ]);

  const handleOpenExternal = useCallback(async () => {
    const dir = activeShell?.cwd || selectedFolderCwd || primaryCwd;
    if (!canOpenLocalExternal) {
      const cmd = activeShell
        ? `hc attach ${posixSingleQuote(activeShell.address)}`
        : dir
          ? formatShellCdCommand(dir)
          : '';
      if (cmd) {
        try {
          await navigator.clipboard?.writeText(cmd);
          setCopiedCmd(true);
          window.setTimeout(() => {
            if (mountedRef.current) setCopiedCmd(false);
          }, 1800);
        } catch {
          /* ignore clipboard errors */
        }
      }
      setInfoMsg(
        zh
          ? '当前处于远程/网关模式，已复制终端命令以便在外部终端中执行。'
          : 'Remote / gateway mode: copied shell command for external terminal.',
      );
      return;
    }
    setErrorMsg('');
    setInfoMsg('');
    try {
      await tauriBridge.openExternalTerminal({
        terminal: activeShell?.address || null,
        cwd: dir || null,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [canOpenLocalExternal, activeShell, selectedFolderCwd, primaryCwd, zh]);

  const handleCopyCwd = useCallback(async () => {
    const dir = activeShell?.cwd || selectedFolderCwd || primaryCwd;
    if (!dir) return;
    try {
      await navigator.clipboard?.writeText(dir);
      setCopiedCwd(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedCwd(false);
      }, 1500);
    } catch {
      /* ignore */
    }
  }, [activeShell?.cwd, selectedFolderCwd, primaryCwd]);

  const handleCopyCdCommand = useCallback(async () => {
    const dir = selectedFolderCwd || primaryCwd;
    if (!dir) return;
    const cmd = formatShellCdCommand(dir);
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopiedCmd(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedCmd(false);
      }, 1600);
    } catch {
      /* ignore */
    }
  }, [selectedFolderCwd, primaryCwd]);

  const handleRetrySpawn = useCallback(() => {
    autoSpawnTriggeredRef.current = `${activeHostScope}:${projectKey}:${tab.key}`;
    void spawnIndependentShell({ cwd: selectedFolderCwd || primaryCwd });
  }, [activeHostScope, projectKey, tab.key, spawnIndependentShell, selectedFolderCwd, primaryCwd]);

  const handleShellEndedChange = useCallback((ended: boolean) => {
    if (mountedRef.current) {
      setShellEnded(ended);
    }
  }, []);

  const handleStreamError = useCallback((msg: string) => {
    if (mountedRef.current) {
      setErrorMsg(msg);
    }
  }, []);

  const tabCloseFailure = useMemo(() => {
    const raw = tab.payload?.closeFailure;
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as { address?: unknown; message?: unknown };
    const address = typeof rec.address === 'string' ? rec.address.trim() : '';
    const message = typeof rec.message === 'string' ? rec.message.trim() : '';
    if (!address || !message) return null;
    return { address, message };
  }, [tab.payload?.closeFailure]);

  const effectiveFailedCloseShell = useMemo(() => {
    if (failedCloseShell) return failedCloseShell;
    if (!tabCloseFailure) return null;
    return persistedShells.find((s) => s.address === tabCloseFailure.address) ?? null;
  }, [failedCloseShell, tabCloseFailure, persistedShells]);

  const effectiveErrorMsg =
    errorMsg || (effectiveFailedCloseShell && tabCloseFailure ? tabCloseFailure.message : '');

  const displayDir = activeShell?.cwd || selectedFolderCwd || primaryCwd;

  return (
    <div
      data-testid="terminal-tab-view"
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--background)',
      }}
    >
      {/* Minimal Restrained Header: Shell Pills + New Shell + Essential Actions */}
      <div
        style={{
          padding: '6px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            overflowX: 'auto',
          }}
        >
          {persistedShells.map((sh) => {
            const isSelected = sh.address === activeShell?.address;
            return (
              <div
                key={sh.address}
                data-testid={`terminal-shell-pill-${sh.address}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  height: 25,
                  padding: '0 4px 0 8px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: isSelected ? 'var(--surface-hover)' : 'var(--surface)',
                  border: isSelected
                    ? '1px solid var(--border)'
                    : '1px solid var(--border-subtle)',
                  color: isSelected ? 'var(--foreground)' : 'var(--muted)',
                  fontSize: 11.5,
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
                    fontWeight: isSelected ? 550 : 450,
                  }}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor:
                        isSelected && shellEnded ? 'var(--muted-2)' : 'var(--working)',
                      flexShrink: 0,
                    }}
                  />
                  <span>{sh.label}</span>
                </button>
                <button
                  type="button"
                  data-testid={`terminal-close-pill-${sh.address}`}
                  disabled={closingShellAddr === sh.address}
                  onClick={() => void handleCloseShell(sh)}
                  title={t(lang, 'workbenchTerminalCloseShell')}
                  aria-label={`${t(lang, 'workbenchTerminalCloseShell')} ${sh.label}`}
                  style={{
                    width: 17,
                    height: 17,
                    borderRadius: 'var(--radius-sm)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--muted-2)',
                    opacity: closingShellAddr === sh.address ? 0.6 : 1,
                  }}
                >
                  {closingShellAddr === sh.address ? (
                    <Loader2 size={10.5} className="spinner" />
                  ) : (
                    <X size={10.5} />
                  )}
                </button>
              </div>
            );
          })}

          <button
            type="button"
            data-testid="terminal-new-shell-btn"
            disabled={spawning}
            onClick={() => void spawnIndependentShell({ cwd: selectedFolderCwd || primaryCwd })}
            title={t(lang, 'workbenchTerminalNewShell')}
            aria-label={t(lang, 'workbenchTerminalNewShell')}
            style={{
              height: 25,
              padding: persistedShells.length ? '0 7px' : '0 9px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--foreground)',
              fontSize: 11.5,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              flexShrink: 0,
              opacity: spawning ? 0.55 : 1,
            }}
          >
            {spawning ? <Loader2 size={11.5} className="spinner" /> : <Plus size={12} />}
            {!persistedShells.length && <span>{t(lang, 'workbenchTerminalNewShell')}</span>}
          </button>

          {folders.length > 1 && (
            <select
              data-testid="terminal-folder-select"
              value={selectedFolderCwd}
              onChange={(e) => setSelectedFolderCwd(e.target.value)}
              title={selectedFolderCwd}
              className="font-mono"
              style={{
                maxWidth: 140,
                height: 25,
                padding: '0 6px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11,
                color: 'var(--muted)',
                outline: 'none',
                flexShrink: 0,
              }}
            >
              {folders.map((folder) => (
                <option key={folder.path} value={folder.path}>
                  {folder.alias || shortPath(folder.path, bootstrap?.homeDir)}
                </option>
              ))}
            </select>
          )}
        </div>

        {activeShell && displayDir && (
          <button
            type="button"
            onClick={() => void handleCopyCwd()}
            title={displayDir}
            className="font-mono"
            style={{
              maxWidth: 180,
              height: 25,
              padding: '0 7px',
              borderRadius: 'var(--radius-md)',
              color: 'var(--muted-2)',
              fontSize: 11,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              flexShrink: 1,
            }}
          >
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {machine ? `${machine}:` : ''}
              {shortPath(displayDir, bootstrap?.homeDir)}
            </span>
            {copiedCwd && <Check size={10.5} style={{ color: 'var(--working)', flexShrink: 0 }} />}
          </button>
        )}

        {activeShell && (
          <span
            data-testid="terminal-active-address"
            className="font-mono"
            style={{
              padding: '1px 6px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              fontSize: 10.5,
              color: 'var(--muted-2)',
              flexShrink: 0,
            }}
          >
            {activeShell.address}
          </span>
        )}

        {activeShell && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
            <button
              type="button"
              data-testid="terminal-clear-btn"
              disabled={shellEnded}
              onClick={() => setClearSignal((n) => n + 1)}
              title={t(lang, 'workbenchTerminalClear')}
              aria-label={t(lang, 'workbenchTerminalClear')}
              style={{
                width: 25,
                height: 25,
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--muted)',
                opacity: shellEnded ? 0.4 : 1,
                flexShrink: 0,
              }}
            >
              <Eraser size={12} />
            </button>

            <button
              type="button"
              data-testid="terminal-restart-btn"
              disabled={restarting || spawning}
              onClick={() => void handleRestartShell()}
              title={t(lang, 'workbenchTerminalRestart')}
              aria-label={t(lang, 'workbenchTerminalRestart')}
              style={{
                width: 25,
                height: 25,
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--muted)',
                opacity: restarting || spawning ? 0.45 : 1,
                flexShrink: 0,
              }}
            >
              {restarting ? <Loader2 size={12} className="spinner" /> : <RotateCcw size={12} />}
            </button>
          </div>
        )}

        <button
          type="button"
          data-testid="terminal-open-external-btn"
          onClick={() => void handleOpenExternal()}
          title={
            canOpenLocalExternal
              ? t(lang, 'workbenchTerminalOpenExternal')
              : zh
                ? '复制接入命令（远程/网关模式）'
                : 'Copy command (remote / gateway mode)'
          }
          aria-label={t(lang, 'workbenchTerminalOpenExternal')}
          style={{
            width: 25,
            height: 25,
            borderRadius: 'var(--radius-md)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: copiedCmd ? 'var(--working)' : 'var(--muted)',
            flexShrink: 0,
          }}
        >
          {copiedCmd ? <Check size={12} /> : <ExternalLink size={12} />}
        </button>
      </div>

      {effectiveErrorMsg && (
        <div
          data-testid="terminal-error-banner"
          style={{
            padding: '6px 12px',
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'color-mix(in srgb, var(--ansi1) 8%, transparent)',
            color: 'var(--ansi1)',
            fontSize: 11.5,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{effectiveErrorMsg}</span>
          {effectiveFailedCloseShell && (
            <button
              type="button"
              data-testid="terminal-retry-close-btn"
              disabled={closingShellAddr === effectiveFailedCloseShell.address}
              onClick={() => void handleCloseShell(effectiveFailedCloseShell)}
              style={{
                height: 22,
                padding: '0 8px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--background)',
                border: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
                color: 'var(--ansi1)',
                fontSize: 11,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
              }}
            >
              <RotateCcw size={10.5} />
              <span>{zh ? '重试关闭' : 'Retry close'}</span>
            </button>
          )}
        </div>
      )}

      {infoMsg && !effectiveErrorMsg && (
        <div
          style={{
            padding: '5px 12px',
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--surface)',
            color: 'var(--muted)',
            fontSize: 11.5,
            flexShrink: 0,
          }}
        >
          {infoMsg}
        </div>
      )}

      {activeShell && shellEnded && !errorMsg && (
        <div
          data-testid="terminal-ended-banner"
          style={{
            padding: '5px 12px',
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--surface)',
            color: 'var(--muted)',
            fontSize: 11.5,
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
              height: 22,
              padding: '0 8px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border)',
              color: 'var(--foreground)',
              fontSize: 11,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <RotateCcw size={10.5} />
            <span>{t(lang, 'workbenchTerminalRestart')}</span>
          </button>
        </div>
      )}

      {/* Main Native PTY Terminal Viewport */}
      {activeShell ? (
        <NativePtyViewport
          key={`${activeHostScope}:${activeShell.address}`}
          shell={activeShell}
          theme={theme}
          pmSlug={pmSlug}
          activeHostScope={activeHostScope}
          lang={lang}
          clearSignal={clearSignal}
          ensureShellVerified={ensureShellVerified}
          onShellEndedChange={handleShellEndedChange}
          onStreamError={handleStreamError}
        />
      ) : spawning ? (
        <div
          data-testid="terminal-spawning-state"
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
          <Loader2 size={18} className="spinner" style={{ color: 'var(--muted)' }} />
          <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--foreground)' }}>
            {t(lang, 'workbenchTerminalStarting')}
          </div>
          {displayDir && (
            <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--muted-2)' }}>
              {machine ? `${machine}:` : ''}
              {shortPath(displayDir, bootstrap?.homeDir)}
            </div>
          )}
        </div>
      ) : spawnError ? (
        <div
          data-testid="terminal-spawn-error"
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
              width: 38,
              height: 38,
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--ansi1) 10%, transparent)',
              border: '1px solid color-mix(in srgb, var(--ansi1) 24%, transparent)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--ansi1)',
            }}
          >
            <TerminalIcon size={17} />
          </div>
          <div style={{ fontSize: 13.5, fontWeight: 550, color: 'var(--foreground)' }}>
            {t(lang, 'workbenchTerminalSpawnFailed')}
          </div>
          <div
            className="font-mono"
            style={{
              maxWidth: 380,
              fontSize: 11.5,
              lineHeight: 1.5,
              color: 'var(--muted)',
              padding: '8px 12px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              wordBreak: 'break-word',
            }}
          >
            {spawnError}
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              justifyContent: 'center',
            }}
          >
            <button
              type="button"
              data-testid="terminal-retry-spawn-btn"
              onClick={handleRetrySpawn}
              style={{
                height: 30,
                padding: '0 12px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--foreground)',
                color: 'var(--background)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <RotateCcw size={12} />
              <span>{t(lang, 'workbenchTerminalRetry')}</span>
            </button>

            {canOpenLocalExternal ? (
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                style={{
                  height: 30,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--surface)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--foreground)',
                  fontSize: 12,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <ExternalLink size={12} />
                <span>{t(lang, 'workbenchTerminalOpenExternal')}</span>
              </button>
            ) : (
              displayDir && (
                <button
                  type="button"
                  data-testid="terminal-copy-cd-btn"
                  onClick={() => void handleCopyCdCommand()}
                  style={{
                    height: 30,
                    padding: '0 12px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--foreground)',
                    fontSize: 12,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  {copiedCmd ? (
                    <Check size={12} style={{ color: 'var(--working)' }} />
                  ) : (
                    <Copy size={12} />
                  )}
                  <span>{t(lang, 'workbenchTerminalCopyCd')}</span>
                </button>
              )
            )}
          </div>
        </div>
      ) : (
        <div
          data-testid="terminal-empty-state"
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
              width: 38,
              height: 38,
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--muted)',
            }}
          >
            <TerminalIcon size={17} />
          </div>
          <div style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--foreground)' }}>
            {t(lang, 'workbenchTerminalNoLive')}
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', maxWidth: 320, lineHeight: 1.55 }}>
            {t(lang, 'workbenchTerminalIsolatedHint')}
          </div>
          {displayDir && (
            <button
              type="button"
              onClick={() => void handleCopyCwd()}
              className="font-mono"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 10px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11.5,
                color: 'var(--muted)',
              }}
            >
              <span>
                {machine ? `${machine}:` : ''}
                {shortPath(displayDir, bootstrap?.homeDir)}
              </span>
              {copiedCwd ? (
                <Check size={11.5} style={{ color: 'var(--working)' }} />
              ) : (
                <Copy size={11.5} />
              )}
            </button>
          )}
          <button
            type="button"
            data-testid="terminal-start-shell-btn"
            onClick={() => void spawnIndependentShell({ cwd: selectedFolderCwd || primaryCwd })}
            style={{
              height: 32,
              padding: '0 14px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--foreground)',
              color: 'var(--background)',
              fontSize: 12,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Plus size={13} />
            <span>{t(lang, 'workbenchTerminalNewShell')}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export default TerminalTabView;
