import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  ExternalLink,
  Loader2,
  Terminal,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, PmRecord } from '../../bridge/types';
import {
  classifyPmDialog,
  isNonDialogPmErrorKind,
  type Lang,
  resolveMachineProfiles,
  stripTerminalEnvAnchors,
  type PmDialogClassification,
  t,
  terminalLiveStatus,
  terminalRawStatus,
} from '../../domain';
import { PmModelSwitch } from '../shared/PmModelSwitch';
import { useApp } from '../../state/AppContext';

export interface PmBlockedBannerProps {
  pm: PmRecord;
  pmTerm?: HcTerminal;
  modelSwitchReady?: boolean;
  queuedCount?: number;
  padX?: number;
  lang?: Lang;
}

/**
 * Converts raw key strings (such as `'\r'`, `'1\r'`, `'\u001b'`) or named keys
 * into valid `hc keys` named key tokens (`['enter']`, `['1', 'enter']`, `['esc']`, `['y', 'enter']`).
 */
export function normalizeHcKeySequence(raw: string | string[]): string[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => normalizeHcKeySequence(item));
  }
  const str = String(raw ?? '');
  if (!str) return [];

  const lower = str.toLowerCase();
  if (lower === 'enter' || lower === 'esc' || lower === 'tab' || lower.startsWith('ctrl+')) {
    return [lower];
  }

  const out: string[] = [];
  let buf = '';
  const flushBuf = () => {
    if (buf) {
      for (const ch of buf) {
        out.push(ch);
      }
      buf = '';
    }
  };

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\r' || ch === '\n') {
      flushBuf();
      if (out[out.length - 1] !== 'enter' || str.length === 1) {
        out.push('enter');
      }
      if (ch === '\r' && str[i + 1] === '\n') i++;
    } else if (ch === '\u001b') {
      flushBuf();
      out.push('esc');
    } else if (ch === '\t') {
      flushBuf();
      out.push('tab');
    } else {
      buf += ch;
    }
  }
  flushBuf();
  return out;
}

export const PmBlockedBanner: React.FC<PmBlockedBannerProps> = ({
  pm,
  pmTerm,
  modelSwitchReady = true,
  queuedCount = 0,
  padX = 24,
  lang: langProp,
}) => {
  const app = useApp();
  const lang = langProp ?? app.lang;

  const isTerminalBlocked = useMemo(() => {
    if (!pmTerm || pmTerm.state !== 'live') return false;
    const raw = terminalRawStatus(pmTerm);
    return raw.state === 'blocked' || raw.state === 'error' || terminalLiveStatus(pmTerm) === 'blocked';
  }, [pmTerm]);

  const [screenText, setScreenText] = useState<string>('');
  const [previewExpanded, setPreviewExpanded] = useState<boolean>(false);
  const [sendingActionId, setSendingActionId] = useState<string | null>(null);
  const [lastSentId, setLastSentId] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const activeTargetKey = `${pm.name}::${pmTerm?.address ?? ''}`;
  const activeTargetKeyRef = useRef<string>(activeTargetKey);
  activeTargetKeyRef.current = activeTargetKey;
  const fetchSeqRef = useRef<number>(0);
  const timersRef = useRef<number[]>([]);

  const clearPendingTimers = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  useEffect(() => {
    fetchSeqRef.current += 1;
    clearPendingTimers();
    setScreenText('');
    setPreviewExpanded(false);
    setSendingActionId(null);
    setLastSentId(null);
    setDismissedKey(null);
    return () => {
      fetchSeqRef.current += 1;
      clearPendingTimers();
    };
  }, [activeTargetKey, clearPendingTimers]);

  const fetchTerminalScreen = useCallback(async () => {
    const addr = pmTerm?.address;
    if (!addr || !isTerminalBlocked) return;
    const expectedKey = `${pm.name}::${addr}`;
    const reqSeq = ++fetchSeqRef.current;
    try {
      const res = await tauriBridge.hcRead(addr, 30);
      if (reqSeq !== fetchSeqRef.current || activeTargetKeyRef.current !== expectedKey) return;
      if (typeof res?.text === 'string') {
        setScreenText(res.text);
      }
    } catch {
      /* ignore transient read failures */
    }
  }, [pm.name, pmTerm?.address, isTerminalBlocked]);

  useEffect(() => {
    if (!isTerminalBlocked || !pmTerm?.address) {
      setScreenText('');
      setPreviewExpanded(false);
      setLastSentId(null);
      setDismissedKey(null);
      return;
    }

    void fetchTerminalScreen();
    const timer = window.setInterval(() => {
      void fetchTerminalScreen();
    }, 3000);

    return () => window.clearInterval(timer);
  }, [isTerminalBlocked, pmTerm?.address, pmTerm?.status_ms, app.ledgerTick, fetchTerminalScreen]);

  const dialog: PmDialogClassification | null = useMemo(() => {
    if (!isTerminalBlocked || !pmTerm) return null;
    const rawState = terminalRawStatus(pmTerm).state;
    return (
      classifyPmDialog(pmTerm, screenText) ??
      (rawState === 'error'
        ? {
            kind: 'api_error',
            labelKey: 'pmBlockedApiError',
            excerpt: '',
            quickActions: [],
          }
        : {
            kind: 'unknown',
            labelKey: 'pmBlockedUnknown',
            excerpt: '',
            quickActions: [],
          })
    );
  }, [isTerminalBlocked, pmTerm, screenText]);

  const sendKeys = useCallback(
    async (actionId: string, rawKeys: string | string[]) => {
      const addr = pmTerm?.address;
      if (!addr || sendingActionId) return;
      const keys = normalizeHcKeySequence(rawKeys);
      if (!keys.length) return;
      const expectedKey = `${pm.name}::${addr}`;

      setSendingActionId(actionId);
      try {
        await tauriBridge.hcKeys(addr, keys);
        if (activeTargetKeyRef.current !== expectedKey) return;
        setLastSentId(actionId);
        const clearSentTimer = window.setTimeout(() => {
          if (activeTargetKeyRef.current !== expectedKey) return;
          setLastSentId((cur) => (cur === actionId ? null : cur));
        }, 1200);
        const refreshTimer = window.setTimeout(() => {
          if (activeTargetKeyRef.current !== expectedKey) return;
          void app.refreshTerminals();
          void fetchTerminalScreen();
        }, 320);
        timersRef.current.push(clearSentTimer, refreshTimer);
      } finally {
        if (activeTargetKeyRef.current === expectedKey) {
          setSendingActionId(null);
        }
      }
    },
    [pm.name, pmTerm?.address, sendingActionId, app, fetchTerminalScreen],
  );

  const handleOpenExternal = useCallback(() => {
    void tauriBridge.openExternalTerminal(pmTerm?.address ?? null, pm.repo || null);
  }, [pmTerm?.address, pm.repo]);

  const cleanedLines = useMemo(() => {
    const sanitized = stripTerminalEnvAnchors(screenText);
    if (!sanitized.trim()) return [];
    const lines = sanitized
      .split('\n')
      .filter((line, idx, arr) => line.trim() !== '' || (idx > 0 && arr[idx - 1].trim() !== ''))
      .slice(-24);
    while (lines.length > 0 && !lines[lines.length - 1].trim()) {
      lines.pop();
    }
    return lines;
  }, [screenText]);

  const modelSwitch = modelSwitchReady && (!isTerminalBlocked || dialog?.kind === 'auth') && <PmModelSwitch pm={pm} pmTerm={pmTerm} lang={lang} banner={!isTerminalBlocked}
    profiles={resolveMachineProfiles(app.mergedState, pm.machine)}
    onRefresh={() => Promise.all([app.refreshAll(), pm.machine && app.refreshRemote()])} />;
  if (!isTerminalBlocked || !pmTerm || !dialog) {
    return modelSwitch;
  }

  const isApiError = dialog.kind === 'api_error';
  const isNonDialogError = isNonDialogPmErrorKind(dialog.kind);
  const errorDismissKey = isNonDialogError
    ? `${activeTargetKey}::${pmTerm.status_ms ?? ''}::${dialog.kind}`
    : null;
  if (errorDismissKey && dismissedKey === errorDismissKey) {
    return modelSwitch;
  }

  const bannerTitle =
    t(lang, dialog.labelKey) || t(lang, isApiError ? 'pmBlockedApiError' : 'pmBlockedUnknown');
  const queuedSubtitle = queuedCount > 0 ? t(lang, 'queuedSummary', queuedCount) : '';

  // Extract custom numbered option labels from `classifyPmDialog` if detected
  const detectedOpt1 = dialog.quickActions.find((a) => a.id === 'opt-1');
  const detectedOpt2 = dialog.quickActions.find((a) => a.id === 'opt-2');
  const showInteractiveKeys = !isNonDialogError;
  const toneVar = isApiError ? 'var(--ansi1)' : 'var(--blocked)';

  return (
    <div
      data-testid="pm-blocked-banner"
      data-dialog-kind={dialog.kind}
      style={{
        width: '100%',
        display: 'flex',
        justifyContent: 'center',
        padding: `8px ${padX}px 4px`,
        flexShrink: 0,
      }}
    >
      <div
        className="animate-fade-in"
        style={{
          width: '100%',
          maxWidth: 680,
          borderRadius: 'var(--radius-card)',
          backgroundColor: `color-mix(in srgb, ${toneVar} 8%, var(--surface))`,
          border: `1px solid color-mix(in srgb, ${toneVar} 36%, var(--border))`,
          boxShadow: 'var(--shadow-card)',
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        {/* Top row: Status title + expand preview toggle */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 7,
              minWidth: 0,
              flex: 1,
            }}
          >
            {isApiError ? (
              <AlertCircle
                size={14.5}
                style={{ color: toneVar, flexShrink: 0, marginTop: 2 }}
              />
            ) : (
              <AlertTriangle
                size={14.5}
                style={{ color: toneVar, flexShrink: 0, marginTop: 2 }}
              />
            )}
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                minWidth: 0,
                flex: 1,
              }}
            >
              <span
                data-testid="pm-blocked-title"
                style={{
                  fontSize: 12.5,
                  fontWeight: 600,
                  lineHeight: 1.35,
                  color: 'var(--foreground)',
                  whiteSpace: 'normal',
                  wordBreak: 'break-word',
                }}
              >
                {bannerTitle}
              </span>
              {queuedSubtitle ? (
                <span
                  data-testid="pm-blocked-queued"
                  style={{
                    fontSize: 11.5,
                    lineHeight: 1.35,
                    color: 'var(--muted)',
                    whiteSpace: 'normal',
                    wordBreak: 'break-word',
                  }}
                >
                  {queuedSubtitle}
                </span>
              ) : null}
            </div>
          </div>

          {cleanedLines.length > 0 || dialog.excerpt ? (
            <button
              type="button"
              aria-expanded={previewExpanded}
              onClick={() => setPreviewExpanded((prev) => !prev)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 7px',
                borderRadius: 'var(--radius-md)',
                fontSize: 11.5,
                color: 'var(--muted)',
                flexShrink: 0,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = 'var(--hover)';
                e.currentTarget.style.color = 'var(--foreground)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'transparent';
                e.currentTarget.style.color = 'var(--muted)';
              }}
            >
              {previewExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="font-mono">{pmTerm.address}</span>
            </button>
          ) : null}
        </div>

        {modelSwitch}

        {/* Collapsible Monospace Terminal Prompt Preview */}
        {previewExpanded && cleanedLines.length > 0 ? (
          <pre
            data-testid="pm-blocked-preview"
            className="font-mono selectable-text"
            style={{
              margin: 0,
              padding: '8px 10px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--canvas)',
              border: '1px solid var(--border)',
              color: 'var(--foreground)',
              fontSize: 11.5,
              lineHeight: 1.45,
              maxHeight: 190,
              overflowY: 'auto',
              overflowX: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {cleanedLines.join('\n')}
          </pre>
        ) : dialog.excerpt ? (
          <div
            data-testid="pm-blocked-excerpt"
            onClick={() => setPreviewExpanded(true)}
            className="font-mono"
            title={lang === 'zh' ? '点击展开终端内容预览' : 'Click to expand terminal prompt preview'}
            style={{
              padding: '5px 9px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'color-mix(in srgb, var(--canvas) 70%, var(--surface))',
              border: '1px solid var(--border-subtle)',
              color: isApiError ? 'var(--foreground)' : 'var(--muted)',
              fontSize: 11.5,
              lineHeight: 1.4,
              whiteSpace: isNonDialogError ? 'normal' : 'nowrap',
              wordBreak: isNonDialogError ? 'break-word' : undefined,
              overflow: 'hidden',
              textOverflow: isNonDialogError ? undefined : 'ellipsis',
              cursor: 'pointer',
            }}
          >
            {dialog.excerpt}
          </div>
        ) : null}

        {/* Quick Action Buttons Row */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 6,
          }}
        >
          {showInteractiveKeys ? (
            <>
              <QuickKeyButton
                id="allow-enter"
                primary
                busy={sendingActionId === 'allow-enter'}
                done={lastSentId === 'allow-enter'}
                onClick={() => void sendKeys('allow-enter', ['enter'])}
                icon={<CornerDownLeft size={12} />}
                label={lang === 'zh' ? '允许 / Enter' : 'Allow / Enter'}
              />

              <QuickKeyButton
                id="yes-y"
                busy={sendingActionId === 'yes-y'}
                done={lastSentId === 'yes-y'}
                onClick={() => void sendKeys('yes-y', ['y', 'enter'])}
                label={lang === 'zh' ? '是 (y)' : 'Yes (y)'}
              />

              <QuickKeyButton
                id="opt-1"
                busy={sendingActionId === 'opt-1'}
                done={lastSentId === 'opt-1'}
                onClick={() => void sendKeys('opt-1', detectedOpt1?.keys ?? ['1', 'enter'])}
                label={
                  detectedOpt1?.label
                    ? detectedOpt1.label.slice(0, 28)
                    : lang === 'zh'
                      ? '选项 1'
                      : 'Option 1'
                }
              />

              <QuickKeyButton
                id="opt-2"
                busy={sendingActionId === 'opt-2'}
                done={lastSentId === 'opt-2'}
                onClick={() => void sendKeys('opt-2', detectedOpt2?.keys ?? ['2', 'enter'])}
                label={
                  detectedOpt2?.label
                    ? detectedOpt2.label.slice(0, 28)
                    : lang === 'zh'
                      ? '选项 2'
                      : 'Option 2'
                }
              />

              <QuickKeyButton
                id="esc"
                busy={sendingActionId === 'esc'}
                done={lastSentId === 'esc'}
                onClick={() => void sendKeys('esc', ['esc'])}
                icon={<X size={12} />}
                label="Esc"
              />
            </>
          ) : errorDismissKey ? (
            <button
              type="button"
              data-testid="pm-blocked-dismiss"
              onClick={() => setDismissedKey(errorDismissKey)}
              className="transition-craft"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4.5,
                height: 26,
                padding: '0 9px',
                borderRadius: 'var(--radius-md)',
                fontSize: 11.5,
                fontWeight: 500,
                color: 'var(--muted)',
                backgroundColor: 'var(--raised)',
                border: '1px solid var(--border)',
              }}
            >
              <X size={12} />
              <span>{t(lang, 'pmBlockedDismiss')}</span>
            </button>
          ) : null}

          <button
            type="button"
            data-testid="pm-blocked-open-terminal"
            onClick={handleOpenExternal}
            title={`hc attach ${pmTerm.address}`}
            className="transition-craft"
            style={{
              marginLeft: 'auto',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              height: 26,
              padding: '0 9px',
              borderRadius: 'var(--radius-md)',
              fontSize: 11.5,
              fontWeight: 500,
              color: 'var(--foreground)',
              backgroundColor: 'var(--raised)',
              border: '1px solid var(--border)',
            }}
          >
            <Terminal size={12} />
            <span>{lang === 'zh' ? '在终端中打开' : 'Open in Terminal.app'}</span>
            <ExternalLink size={10.5} style={{ opacity: 0.7 }} />
          </button>
        </div>
      </div>
    </div>
  );
};

function QuickKeyButton({
  id,
  label,
  icon,
  primary = false,
  busy = false,
  done = false,
  onClick,
}: {
  id: string;
  label: string;
  icon?: React.ReactNode;
  primary?: boolean;
  busy?: boolean;
  done?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={`pm-blocked-key-${id}`}
      disabled={busy}
      onClick={onClick}
      className="transition-craft"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4.5,
        height: 26,
        padding: '0 9px',
        borderRadius: 'var(--radius-md)',
        fontSize: 11.5,
        fontWeight: primary ? 600 : 500,
        color: primary ? 'var(--accent-fg)' : 'var(--foreground)',
        backgroundColor: primary ? 'var(--accent)' : 'var(--raised)',
        border: primary ? 'none' : '1px solid var(--border)',
        opacity: busy ? 0.68 : 1,
      }}
    >
      {busy ? (
        <Loader2 size={11.5} className="spin-icon" />
      ) : done ? (
        <Check size={11.5} />
      ) : (
        icon
      )}
      <span>{label}</span>
    </button>
  );
}

export default PmBlockedBanner;
