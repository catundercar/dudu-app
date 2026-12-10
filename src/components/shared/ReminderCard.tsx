import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Ban,
  Bell,
  BellOff,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Terminal,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { ApprovalRecord } from '../../bridge/types';
import {
  buildOutboxMuteArgs,
  buildOutboxSnoozeArgs,
  extractApprovalArgsFromCardText,
  formatHcErrorMessage,
  formatLocalTimestamp,
  formatQuickExecError,
  isValidApprovalId,
  type Lang,
  type ReminderCardItem,
  type ReminderTimelineBlock,
  t,
} from '../../domain';

export interface ReminderCardProps {
  reminder: ReminderTimelineBlock;
  projectSlug: string;
  machine?: string | null;
  lang: Lang;
  variant?: 'desktop' | 'mobile';
  onContinueQuick?: (quickId: string) => void;
  onOpenThread?: (taskId: string) => void;
  onMutated?: () => void;
}

type ItemSettledState = 'snoozed' | 'muted' | 'archived';
type ApprovalLoadState = 'loading' | 'ready' | 'not_found' | 'unsupported' | 'error';

const SECRET_TOOLS = new Set(['secret.use', 'secret.export']);
const ARGS_COLLAPSE_CHARS = 420;
const ARGS_COLLAPSE_LINES = 6;

function itemKindLabel(kind: string, lang: Lang): string {
  switch (kind) {
    case 'quick_session':
      return t(lang, 'reminderKindQuick');
    case 'proposal':
      return t(lang, 'reminderKindProposal');
    case 'pending_confirmation':
      return t(lang, 'reminderKindPending');
    case 'discussion':
      return t(lang, 'reminderKindDiscussion');
    case 'approval':
      return t(lang, 'reminderKindApproval');
    case 'task':
      return t(lang, 'reminderKindTask');
    case 'notice':
    case 'item':
    case '':
      return t(lang, 'reminderKindNotice');
    default:
      return kind;
  }
}

function approvalToolLabel(tool: string, lang: Lang): string {
  switch (tool) {
    case 'shell':
      return t(lang, 'approvalToolShell');
    case 'secret.use':
      return t(lang, 'approvalToolSecretUse');
    case 'secret.export':
      return t(lang, 'approvalToolSecretExport');
    default:
      return tool || t(lang, 'reminderKindApproval');
  }
}

function approvalStateLabel(state: string, lang: Lang): string {
  switch (state) {
    case 'pending':
      return t(lang, 'approvalStatePending');
    case 'approved':
      return t(lang, 'approvalStateApproved');
    case 'consumed':
      return t(lang, 'approvalStateConsumed');
    case 'denied':
      return t(lang, 'approvalStateDenied');
    case 'expired':
      return t(lang, 'approvalStateExpired');
    case 'cancelled':
      return t(lang, 'approvalStateCancelled');
    default:
      return state;
  }
}

function formatRequesterLabel(requester: string, lang: Lang): { label: string; taskId: string } {
  const clean = requester.trim();
  if (!clean || clean === 'pm') {
    return { label: t(lang, 'approvalRequesterPm'), taskId: '' };
  }
  if (clean.startsWith('task:')) {
    const taskId = clean.slice('task:'.length).trim();
    return { label: taskId || clean, taskId };
  }
  return { label: clean, taskId: '' };
}

function formatDecidedBy(raw: string, lang: Lang): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (clean === 'dudu-app:desktop') {
    return lang === 'zh' ? '桌面端' : 'Desktop app';
  }
  if (clean.startsWith('dudu-app:device:')) {
    const dev = clean.slice('dudu-app:device:'.length).trim();
    return lang === 'zh' ? `配对设备 (${dev.slice(0, 12)})` : `Paired device (${dev.slice(0, 12)})`;
  }
  return clean;
}

function formatApprovalExpiry(
  expiresMs: number | undefined,
  lang: Lang,
  checkExpired = true,
): { text: string; expired: boolean } {
  if (!expiresMs || !Number.isFinite(expiresMs) || expiresMs <= 0) {
    return { text: '', expired: false };
  }
  const ts = formatLocalTimestamp(expiresMs);
  const shortTs = ts.length >= 16 ? ts.slice(5, 16) : ts;
  const expired = checkExpired && Date.now() >= expiresMs;
  if (expired) {
    return { text: `${shortTs} (${t(lang, 'approvalExpiredShort')})`, expired: true };
  }
  return { text: shortTs, expired: false };
}

function formatReasonText(reason: string, lang: Lang): string {
  const clean = reason.trim();
  if (!clean) return '';
  if (lang === 'zh' && clean === 'a gated shell command') {
    return '命中高危 Shell 命令门控规则';
  }
  return clean;
}

function isLongArgs(text: string): boolean {
  if (!text) return false;
  if (text.length > ARGS_COLLAPSE_CHARS) return true;
  return text.split('\n').length > ARGS_COLLAPSE_LINES;
}

function previewArgs(text: string): string {
  const lines = text.split('\n');
  const sliced = lines.slice(0, ARGS_COLLAPSE_LINES).join('\n');
  if (sliced.length > ARGS_COLLAPSE_CHARS) {
    return `${sliced.slice(0, ARGS_COLLAPSE_CHARS).trimEnd()}…`;
  }
  return lines.length > ARGS_COLLAPSE_LINES ? `${sliced}\n…` : sliced;
}

function getApprovalCardTarget(reminder: ReminderTimelineBlock): ReminderCardItem | null {
  if (reminder.topic !== 'approval' || reminder.items.length !== 1) return null;
  const item = reminder.items[0];
  const approvalId = item?.approvalId?.trim() || '';
  if (!isValidApprovalId(approvalId)) return null;
  if (item.item !== `approval:${approvalId}`) return null;
  return item;
}

interface ApprovalOutboxCardProps {
  reminder: ReminderTimelineBlock;
  item: ReminderCardItem;
  projectSlug: string;
  machine?: string | null;
  lang: Lang;
  variant: 'desktop' | 'mobile';
  onOpenThread?: (taskId: string) => void;
  onMutated?: () => void;
}

const ApprovalOutboxCard: React.FC<ApprovalOutboxCardProps> = ({
  reminder,
  item,
  projectSlug,
  machine = null,
  lang,
  variant,
  onOpenThread,
  onMutated,
}) => {
  const isMobile = variant === 'mobile';
  const approvalId = item.approvalId || '';
  const [liveRecord, setLiveRecord] = useState<ApprovalRecord | null>(null);
  const [canDecide, setCanDecide] = useState<boolean>(true);
  const [loadState, setLoadState] = useState<ApprovalLoadState>('loading');
  const [refreshing, setRefreshing] = useState(false);
  const [confirmMode, setConfirmMode] = useState<'approved' | 'denied' | null>(null);
  const [noteInput, setNoteInput] = useState('');
  const [criticalCodeInput, setCriticalCodeInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [argsExpanded, setArgsExpanded] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const lastAutoRefreshAtRef = useRef(0);
  const liveRecordRef = useRef<ApprovalRecord | null>(null);

  const commitLiveRecord = useCallback(
    (next: ApprovalRecord | null, allowReset = false) => {
      if (!allowReset && next) {
        const cur = liveRecordRef.current;
        if (cur && cur.id === next.id && cur.state !== 'pending' && next.state === 'pending') {
          // Never regress a settled/decided approval back to pending due to a stale read.
          return;
        }
      }
      liveRecordRef.current = next;
      setLiveRecord(next);
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchLiveApproval = useCallback(
    async (opts?: { background?: boolean; force?: boolean }) => {
      if (!projectSlug || !approvalId) {
        setLoadState('error');
        return;
      }
      if (!opts?.force && inFlightRef.current) {
        return;
      }
      const seq = ++requestSeqRef.current;
      inFlightRef.current = true;
      if (opts?.background) {
        setRefreshing(true);
      } else {
        setLoadState('loading');
      }
      try {
        const res = await tauriBridge.pmApprovalGet({
          project: projectSlug,
          approvalId,
          machine: machine || null,
        });
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        if (typeof res.can_decide === 'boolean') {
          setCanDecide(res.can_decide);
        }
        if (res.error_key === 'unsupported_runtime' || res.error_key === 'unsupported_gateway') {
          setLoadState('unsupported');
          return;
        }
        if (res.found && res.approval) {
          commitLiveRecord(res.approval);
          setLoadState('ready');
          const effectiveAfter = liveRecordRef.current?.state ?? res.approval.state;
          if (effectiveAfter !== 'pending') {
            setConfirmMode(null);
            setCriticalCodeInput('');
          }
          if (opts?.force) {
            setErrorText('');
          }
          return;
        }
        if (res.error_key === 'not_found' || (res.ok && !res.found)) {
          setLoadState('not_found');
          return;
        }
        if (res.error_key === 'not_tauri') {
          setCanDecide(false);
          setLoadState('ready');
          return;
        }
        setLoadState('error');
        if (res.message) setErrorText(res.message);
      } catch (err) {
        if (!mountedRef.current || seq !== requestSeqRef.current) return;
        if (!opts?.background) {
          setLoadState('error');
        }
        setErrorText(formatHcErrorMessage(err));
      } finally {
        if (seq === requestSeqRef.current) {
          inFlightRef.current = false;
          if (mountedRef.current) {
            setRefreshing(false);
          }
        }
      }
    },
    [approvalId, commitLiveRecord, machine, projectSlug],
  );

  useEffect(() => {
    commitLiveRecord(null, true);
    setErrorText('');
    setConfirmMode(null);
    setNoteInput('');
    setCriticalCodeInput('');
    void fetchLiveApproval({ background: false, force: true });
  }, [commitLiveRecord, fetchLiveApproval]);

  // Security guard: default focus on Cancel when confirmation panel opens.
  useEffect(() => {
    if (confirmMode) {
      cancelBtnRef.current?.focus();
    }
  }, [confirmMode]);

  const effectiveTool = liveRecord?.tool || item.tool || '';
  const effectiveRisk = (liveRecord?.risk || item.risk || 'high').toLowerCase();
  const effectiveRequester = liveRecord?.requester || item.requester || '';
  const effectiveReason = formatReasonText(liveRecord?.reason || item.reason || '', lang);
  const effectiveFingerprint = (liveRecord?.fingerprint || item.fingerprint || '').toLowerCase();
  const rawState = liveRecord?.state || 'pending';
  const usingGrantExpiry =
    rawState === 'approved' &&
    typeof liveRecord?.grant_expires_ms === 'number' &&
    liveRecord.grant_expires_ms > 0;
  const effectiveExpiresMs = usingGrantExpiry
    ? liveRecord!.grant_expires_ms
    : liveRecord?.expires_ms || item.expiresMs;
  const fallbackArgs = useMemo(
    () => extractApprovalArgsFromCardText(item.text || reminder.text),
    [item.text, reminder.text],
  );
  const fullArgs = useMemo(() => {
    if (liveRecord) {
      if (typeof liveRecord.args_display === 'string' && liveRecord.args_display.length > 0) {
        return liveRecord.args_display;
      }
      if (typeof liveRecord.args_canonical === 'string') {
        return liveRecord.args_canonical;
      }
    }
    return fallbackArgs;
  }, [fallbackArgs, liveRecord]);

  const checkDeadlineExpired = rawState === 'pending' || usingGrantExpiry;
  const expiryInfo = formatApprovalExpiry(effectiveExpiresMs, lang, checkDeadlineExpired);
  const effectiveState =
    (rawState === 'pending' || usingGrantExpiry) && expiryInfo.expired ? 'expired' : rawState;
  const isPending = effectiveState === 'pending';
  const isTerminalState =
    effectiveState === 'consumed' ||
    effectiveState === 'denied' ||
    effectiveState === 'expired' ||
    effectiveState === 'cancelled';
  const shouldSyncLiveStatus = !isTerminalState || loadState === 'error';

  // Auto-sync live status on window focus, tab visibility return, and ledger change events
  // so approvals resolved on another device or terminal never stay stuck on stale pending state.
  useEffect(() => {
    if (!shouldSyncLiveStatus || loadState === 'unsupported') return;

    const triggerAutoRefresh = () => {
      if (submitting || inFlightRef.current) return;
      const now = Date.now();
      if (now - lastAutoRefreshAtRef.current < 800) return;
      lastAutoRefreshAtRef.current = now;
      void fetchLiveApproval({ background: true });
    };

    const onFocus = () => triggerAutoRefresh();
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        triggerAutoRefresh();
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    let cancelled = false;
    let unlistenLedger: (() => void) | null = null;
    if (typeof tauriBridge.onLedgerChanged === 'function') {
      void Promise.resolve(
        tauriBridge.onLedgerChanged(() => {
          if (!cancelled) triggerAutoRefresh();
        }),
      )
        .then((fn) => {
          if (cancelled) {
            fn?.();
          } else {
            unlistenLedger = fn ?? null;
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      unlistenLedger?.();
    };
  }, [fetchLiveApproval, loadState, shouldSyncLiveStatus, submitting]);
  const isCritical = effectiveRisk === 'critical';
  const isSecretTool = SECRET_TOOLS.has(effectiveTool);
  const remoteSecretBlocked = isSecretTool && tauriBridge.isRemoteModeActive();
  const criticalCode = effectiveFingerprint ? effectiveFingerprint.slice(0, 4).toUpperCase() : '';
  const criticalCodeOk = !isCritical || criticalCodeInput.trim().toUpperCase() === criticalCode;

  const { label: requesterLabel, taskId: rawReqTaskId } = formatRequesterLabel(effectiveRequester, lang);
  const qualifiedTaskId =
    rawReqTaskId && machine && !rawReqTaskId.includes('/')
      ? `${machine}/${rawReqTaskId}`
      : rawReqTaskId;

  const terminalApproveCmd = `pm.py approval approve ${approvalId} --project ${projectSlug}`;

  const handleCopyTerminalCmd = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(terminalApproveCmd);
      setCopiedCmd(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedCmd(false);
      }, 1800);
    } catch {
      // Clipboard unavailable in test/headless contexts
    }
  }, [terminalApproveCmd]);

  const handleConfirmDecision = useCallback(async () => {
    if (!confirmMode || submitting) return;
    if (!liveRecord || !liveRecord.fingerprint || liveRecord.fingerprint.length !== 64) {
      setErrorText(t(lang, 'approvalFingerprintMismatchErr'));
      setConfirmMode(null);
      void fetchLiveApproval();
      return;
    }
    if (confirmMode === 'approved' && isCritical && !criticalCodeOk) {
      return;
    }
    // Advance monotonic request generation BEFORE issuing the decision so any
    // in-flight refresh started earlier cannot overwrite the decided state.
    const decideSeq = ++requestSeqRef.current;
    inFlightRef.current = false;
    setRefreshing(false);
    setSubmitting(true);
    setErrorText('');
    try {
      const res = await tauriBridge.pmApprovalDecide({
        project: projectSlug,
        approvalId,
        decision: confirmMode,
        expectFingerprint: liveRecord.fingerprint,
        note: noteInput.trim() || undefined,
        machine: machine || null,
      });
      if (!mountedRef.current || decideSeq !== requestSeqRef.current) return;

      if (res.error_key === 'not_pending' && res.approval) {
        commitLiveRecord(res.approval);
        setConfirmMode(null);
        setNoteInput('');
        setCriticalCodeInput('');
        onMutated?.();
        return;
      }
      if (res.error_key === 'fingerprint_mismatch') {
        if (res.approval) {
          commitLiveRecord(res.approval);
        } else {
          void fetchLiveApproval({ background: true, force: true });
        }
        setConfirmMode(null);
        setCriticalCodeInput('');
        setErrorText(t(lang, 'approvalFingerprintMismatchErr'));
        return;
      }
      if (res.error_key === 'secret_approval_forbidden') {
        setConfirmMode(null);
        setErrorText(t(lang, 'approvalSecretGatewayHint'));
        return;
      }
      if (res.error_key === 'local_owner_forbidden') {
        setCanDecide(false);
        setConfirmMode(null);
        return;
      }
      if (res.error_key === 'timeout_unknown') {
        setConfirmMode(null);
        setErrorText(t(lang, 'approvalTimeoutErr'));
        void fetchLiveApproval({ background: true, force: true });
        return;
      }
      if (res.error_key === 'unsupported_runtime' || res.error_key === 'unsupported_gateway') {
        setConfirmMode(null);
        setLoadState('unsupported');
        return;
      }
      if (res.ok && res.approval) {
        commitLiveRecord(res.approval);
        setConfirmMode(null);
        setNoteInput('');
        setCriticalCodeInput('');
        onMutated?.();
        return;
      }
      setErrorText(res.message || formatHcErrorMessage(res));
    } catch (err) {
      if (!mountedRef.current || decideSeq !== requestSeqRef.current) return;
      setErrorText(formatHcErrorMessage(err));
    } finally {
      if (mountedRef.current && decideSeq === requestSeqRef.current) {
        setSubmitting(false);
      }
    }
  }, [
    approvalId,
    commitLiveRecord,
    confirmMode,
    criticalCodeOk,
    fetchLiveApproval,
    isCritical,
    lang,
    liveRecord,
    machine,
    noteInput,
    onMutated,
    projectSlug,
    submitting,
  ]);

  // Visual palette (100% design-token compliant for Desktop + Mobile)
  const surfaceBg = isMobile ? 'var(--m-surface)' : 'var(--surface)';
  const surfaceRaised = isMobile ? 'var(--m-surface-2)' : 'var(--raised)';
  const codeWellBg = isMobile ? 'var(--m-surface-2)' : 'var(--tonal-well)';
  const borderCol = isMobile ? 'var(--m-line-strong)' : 'var(--border)';
  const dividerCol = isMobile ? 'var(--m-line)' : 'var(--border-subtle)';
  const inkPrimary = isMobile ? 'var(--m-ink)' : 'var(--foreground)';
  const inkSecondary = isMobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const inkDim = isMobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const dangerCol = isMobile ? 'var(--m-dot-warn)' : 'var(--ansi1)';
  const warnCol = isMobile ? 'var(--m-dot-wait)' : 'var(--blocked)';
  const okCol = isMobile ? 'var(--m-dot-work)' : 'var(--working)';

  const riskAccent = isCritical ? dangerCol : warnCol;
  const headerTone =
    effectiveState === 'approved' || effectiveState === 'consumed'
      ? okCol
      : effectiveState === 'denied'
        ? dangerCol
        : effectiveState === 'expired' || effectiveState === 'cancelled'
          ? inkSecondary
          : riskAccent;

  const HeaderIcon =
    effectiveState === 'approved' || effectiveState === 'consumed'
      ? ShieldCheck
      : effectiveState === 'denied' || effectiveState === 'cancelled'
        ? ShieldX
        : ShieldAlert;

  const badgeLabel = isCritical
    ? t(lang, 'outboxApprovalBadgeCritical')
    : effectiveRisk === 'high'
      ? t(lang, 'outboxApprovalBadgeHigh')
      : t(lang, 'outboxApprovalBadgeDefault');

  const cardBorderColor = isPending
    ? `color-mix(in srgb, ${riskAccent} 36%, ${borderCol})`
    : borderCol;

  const baseBtnStyle: React.CSSProperties = {
    height: isMobile ? 30 : 26,
    padding: isMobile ? '0 11px' : '0 10px',
    borderRadius: 'var(--radius-pill)',
    border: `1px solid ${borderCol}`,
    backgroundColor: surfaceRaised,
    color: inkPrimary,
    fontSize: isMobile ? 12.5 : 12,
    fontWeight: 550,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    whiteSpace: 'nowrap',
    cursor: submitting ? 'not-allowed' : 'pointer',
  };

  const showCollapsibleArgs = !confirmMode && isLongArgs(fullArgs);
  const displayedArgs = showCollapsibleArgs && !argsExpanded ? previewArgs(fullArgs) : fullArgs;

  const decidedByDisplay = formatDecidedBy(liveRecord?.decided_by || '', lang);
  const decidedNote =
    liveRecord?.note && liveRecord.note !== 'unanswered' && liveRecord.note !== 'grant unused'
      ? liveRecord.note
      : '';

  return (
    <div
      data-testid={`reminder-card-${reminder.cardId || reminder.key}`}
      data-reminder-topic="approval"
      data-approval-id={approvalId}
      data-approval-state={effectiveState}
      data-approval-risk={effectiveRisk}
      style={{
        width: '100%',
        borderRadius: isMobile ? 'var(--radius-2xl)' : 'var(--radius-card)',
        backgroundColor: surfaceBg,
        border: `1px solid ${cardBorderColor}`,
        padding: isMobile ? '12px 14px' : '11px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
          <HeaderIcon size={14.5} style={{ color: headerTone, flexShrink: 0 }} />
          <span
            data-testid="approval-card-badge"
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: '1px 7px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: `color-mix(in srgb, ${riskAccent} 14%, transparent)`,
              color: riskAccent,
              flexShrink: 0,
            }}
          >
            {badgeLabel}
          </span>
          <span
            data-testid="approval-card-title"
            style={{
              fontSize: isMobile ? 13.5 : 13,
              fontWeight: 600,
              color: inkPrimary,
            }}
          >
            {approvalToolLabel(effectiveTool, lang)}
          </span>
          <span
            className="font-mono"
            style={{
              fontSize: 11,
              color: inkDim,
              padding: '1px 6px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: surfaceRaised,
            }}
          >
            {approvalId}
          </span>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {loadState === 'loading' ? (
            <span
              data-testid="approval-status-loading"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11,
                color: inkDim,
              }}
            >
              <Loader2 size={11} className="spinner" />
              <span>{t(lang, 'approvalLoadingState')}</span>
            </span>
          ) : (
            <>
              <span
                data-testid="approval-status-pill"
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '1px 7px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: `color-mix(in srgb, ${headerTone} 14%, transparent)`,
                  color: headerTone,
                }}
              >
                {approvalStateLabel(effectiveState, lang)}
              </span>
              {shouldSyncLiveStatus && (
                <button
                  type="button"
                  data-testid={`approval-refresh-btn-${approvalId}`}
                  disabled={refreshing || submitting}
                  onClick={() => void fetchLiveApproval({ background: true, force: true })}
                  style={{
                    height: isMobile ? 24 : 22,
                    padding: '0 7px',
                    borderRadius: 'var(--radius-pill)',
                    border: `1px solid ${borderCol}`,
                    backgroundColor: 'transparent',
                    color: inkSecondary,
                    fontSize: 11,
                    fontWeight: 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    whiteSpace: 'nowrap',
                    cursor: refreshing || submitting ? 'not-allowed' : 'pointer',
                    opacity: refreshing || submitting ? 0.6 : 1,
                  }}
                >
                  <RefreshCw size={10.5} className={refreshing ? 'spinner' : undefined} />
                  <span>{refreshing ? t(lang, 'approvalRefreshing') : t(lang, 'approvalRefreshBtn')}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Metadata Grid */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '5px 12px',
          fontSize: isMobile ? 12 : 11.5,
          color: inkSecondary,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <span style={{ color: inkDim }}>{t(lang, 'approvalRequesterLabel')}:</span>
          {qualifiedTaskId && onOpenThread ? (
            <button
              type="button"
              data-testid="approval-requester-link"
              onClick={() => onOpenThread(qualifiedTaskId)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                padding: '0 5px',
                borderRadius: 'var(--radius-sm)',
                border: `1px solid ${dividerCol}`,
                backgroundColor: surfaceRaised,
                color: inkPrimary,
                fontSize: 'inherit',
                fontWeight: 500,
                cursor: 'pointer',
              }}
            >
              <span>{requesterLabel}</span>
              <ExternalLink size={10} style={{ color: inkDim }} />
            </button>
          ) : (
            <span style={{ color: inkPrimary, fontWeight: 500 }}>{requesterLabel}</span>
          )}
        </span>

        {effectiveTool && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span style={{ color: inkDim }}>{t(lang, 'approvalOperationLabel')}:</span>
            <code
              className="font-mono"
              style={{
                fontSize: 11,
                color: inkPrimary,
                padding: '0 5px',
                borderRadius: 'var(--radius-xs)',
                backgroundColor: surfaceRaised,
              }}
            >
              {effectiveTool}
            </code>
          </span>
        )}

        {expiryInfo.text && (
          <span data-testid="approval-expiry-field" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span style={{ color: inkDim }}>
              {usingGrantExpiry ? t(lang, 'approvalGrantExpiresLabel') : t(lang, 'approvalExpiresLabel')}:
            </span>
            <span
              className="font-mono tabular-nums"
              style={{ color: expiryInfo.expired ? dangerCol : inkSecondary }}
            >
              {expiryInfo.text}
            </span>
          </span>
        )}

        {effectiveFingerprint && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span style={{ color: inkDim }}>{t(lang, 'approvalFingerprintLabel')}:</span>
            <code className="font-mono" style={{ fontSize: 11, color: inkDim }}>
              {effectiveFingerprint.slice(0, 16)}
            </code>
          </span>
        )}
      </div>

      {/* Reason */}
      {effectiveReason && (
        <div style={{ fontSize: isMobile ? 12.5 : 12, color: inkSecondary, lineHeight: 1.45 }}>
          <span style={{ color: inkDim }}>{t(lang, 'approvalReasonLabel')}: </span>
          <span style={{ color: inkPrimary }}>{effectiveReason}</span>
        </div>
      )}

      {/* Intercepted Command / Exact Arguments */}
      {fullArgs && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11,
                fontWeight: 550,
                color: inkDim,
              }}
            >
              <Terminal size={11} />
              <span>
                {effectiveTool === 'shell'
                  ? t(lang, 'approvalCommandLabel')
                  : t(lang, 'approvalArgsLabel')}
              </span>
            </span>
            {showCollapsibleArgs && (
              <button
                type="button"
                data-testid="approval-args-toggle"
                onClick={() => setArgsExpanded((v) => !v)}
                style={{
                  border: 'none',
                  backgroundColor: 'transparent',
                  color: 'var(--accent)',
                  fontSize: 11,
                  padding: 0,
                  cursor: 'pointer',
                }}
              >
                {argsExpanded ? t(lang, 'approvalCollapseArgs') : t(lang, 'approvalShowFullArgs')}
              </button>
            )}
          </div>
          <pre
            data-testid="approval-command-block"
            className="font-mono"
            style={{
              margin: 0,
              padding: isMobile ? '8px 10px' : '7px 10px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: codeWellBg,
              border: `1px solid ${dividerCol}`,
              color: inkPrimary,
              fontSize: isMobile ? 11.5 : 11.5,
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              overflowX: 'auto',
            }}
          >
            {displayedArgs}
          </pre>
        </div>
      )}

      {/* Footer: Pending Actions / Confirmation / Terminal Fallback / Resolved Status */}
      {isPending ? (
        loadState === 'loading' ? null : loadState === 'not_found' ? (
          <div data-testid="approval-not-found" style={{ fontSize: 11.5, color: inkDim }}>
            {t(lang, 'approvalNotFoundErr')}
          </div>
        ) : loadState === 'unsupported' || !canDecide ? (
          <div
            data-testid="approval-terminal-fallback"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              paddingTop: 6,
              borderTop: `1px solid ${dividerCol}`,
            }}
          >
            <span style={{ fontSize: 11.5, color: inkSecondary }}>
              {loadState === 'unsupported'
                ? t(lang, 'approvalUnsupportedRuntimeErr')
                : t(lang, 'approvalTerminalFallbackHint')}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <code
                className="font-mono"
                style={{
                  fontSize: 11,
                  color: inkPrimary,
                  backgroundColor: codeWellBg,
                  border: `1px solid ${dividerCol}`,
                  borderRadius: 'var(--radius-sm)',
                  padding: '3px 7px',
                  wordBreak: 'break-all',
                }}
              >
                {terminalApproveCmd}
              </code>
              <button
                type="button"
                data-testid="approval-copy-terminal-cmd"
                onClick={() => void handleCopyTerminalCmd()}
                style={{
                  ...baseBtnStyle,
                  height: 24,
                  padding: '0 8px',
                  fontSize: 11,
                }}
              >
                <Copy size={11} />
                <span>{copiedCmd ? t(lang, 'approvalCopiedCmd') : t(lang, 'approvalCopyCmd')}</span>
              </button>
            </div>
          </div>
        ) : confirmMode ? (
          <div
            data-testid={`approval-confirm-panel-${confirmMode}`}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: isMobile ? '10px 11px' : '9px 11px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: surfaceRaised,
              border: `1px solid color-mix(in srgb, ${confirmMode === 'approved' ? riskAccent : dangerCol} 32%, ${borderCol})`,
            }}
          >
            <div
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: confirmMode === 'approved' ? riskAccent : dangerCol,
              }}
            >
              {confirmMode === 'approved'
                ? t(lang, 'approvalConfirmApproveTitle')
                : t(lang, 'approvalConfirmDenyTitle')}
            </div>

            {confirmMode === 'approved' && isCritical && criticalCode && (
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span style={{ fontSize: 11.5, color: inkPrimary }}>
                  {t(lang, 'approvalCriticalTypePrompt', criticalCode)}
                </span>
                <input
                  type="text"
                  data-testid="approval-critical-code-input"
                  value={criticalCodeInput}
                  onChange={(e) => setCriticalCodeInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.preventDefault();
                  }}
                  placeholder={criticalCode}
                  disabled={submitting}
                  className="font-mono"
                  style={{
                    height: isMobile ? 32 : 28,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-sm)',
                    border: `1px solid ${borderCol}`,
                    backgroundColor: surfaceBg,
                    color: inkPrimary,
                    fontSize: 12,
                    textTransform: 'uppercase',
                  }}
                />
              </label>
            )}

            <input
              type="text"
              data-testid="approval-note-input"
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
              onKeyDown={(e) => {
                // Security guard: never allow Enter to trigger Approve.
                if (e.key === 'Enter' && confirmMode === 'approved') {
                  e.preventDefault();
                }
              }}
              placeholder={t(lang, 'approvalNotePlaceholder')}
              disabled={submitting}
              maxLength={1000}
              style={{
                height: isMobile ? 32 : 28,
                padding: '0 8px',
                borderRadius: 'var(--radius-sm)',
                border: `1px solid ${borderCol}`,
                backgroundColor: surfaceBg,
                color: inkPrimary,
                fontSize: 12,
              }}
            />

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                ref={cancelBtnRef}
                type="button"
                data-testid="approval-confirm-cancel-btn"
                disabled={submitting}
                onClick={() => {
                  setConfirmMode(null);
                  setCriticalCodeInput('');
                }}
                style={{
                  ...baseBtnStyle,
                  backgroundColor: 'transparent',
                  color: inkSecondary,
                }}
              >
                {t(lang, 'approvalConfirmCancelBtn')}
              </button>

              <button
                type="button"
                data-testid={`approval-confirm-submit-${confirmMode}`}
                disabled={submitting || (confirmMode === 'approved' && !criticalCodeOk)}
                onClick={() => void handleConfirmDecision()}
                style={{
                  ...baseBtnStyle,
                  backgroundColor:
                    confirmMode === 'approved'
                      ? `color-mix(in srgb, ${okCol} 18%, ${surfaceBg})`
                      : `color-mix(in srgb, ${dangerCol} 16%, ${surfaceBg})`,
                  border: `1px solid color-mix(in srgb, ${confirmMode === 'approved' ? okCol : dangerCol} 44%, ${borderCol})`,
                  color: confirmMode === 'approved' ? okCol : dangerCol,
                  opacity: submitting || (confirmMode === 'approved' && !criticalCodeOk) ? 0.55 : 1,
                }}
              >
                {submitting ? (
                  <>
                    <Loader2 size={12} className="spinner" />
                    <span>{t(lang, 'approvalSubmitting')}</span>
                  </>
                ) : confirmMode === 'approved' ? (
                  <>
                    <Check size={12} />
                    <span>{t(lang, 'approvalConfirmApproveBtn')}</span>
                  </>
                ) : (
                  <>
                    <Ban size={12} />
                    <span>{t(lang, 'approvalConfirmDenyBtn')}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                data-testid={`approval-approve-btn-${approvalId}`}
                disabled={submitting || !liveRecord || remoteSecretBlocked}
                onClick={() => {
                  setErrorText('');
                  setConfirmMode('approved');
                }}
                style={{
                  ...baseBtnStyle,
                  backgroundColor: `color-mix(in srgb, ${okCol} 15%, transparent)`,
                  border: `1px solid color-mix(in srgb, ${okCol} 36%, transparent)`,
                  color: okCol,
                  opacity: submitting || !liveRecord || remoteSecretBlocked ? 0.5 : 1,
                }}
              >
                <Check size={12} />
                <span>{t(lang, 'approvalApproveBtn')}</span>
              </button>

              <button
                type="button"
                data-testid={`approval-deny-btn-${approvalId}`}
                disabled={submitting || !liveRecord}
                onClick={() => {
                  setErrorText('');
                  setConfirmMode('denied');
                }}
                style={{
                  ...baseBtnStyle,
                  backgroundColor: `color-mix(in srgb, ${dangerCol} 12%, transparent)`,
                  border: `1px solid color-mix(in srgb, ${dangerCol} 32%, transparent)`,
                  color: dangerCol,
                  opacity: submitting || !liveRecord ? 0.5 : 1,
                }}
              >
                <Ban size={12} />
                <span>{t(lang, 'approvalDenyBtn')}</span>
              </button>
            </div>
            {remoteSecretBlocked && (
              <div data-testid="approval-secret-gateway-hint" style={{ fontSize: 11.5, color: inkSecondary }}>
                {t(lang, 'approvalSecretGatewayHint')}
              </div>
            )}
          </div>
        )
      ) : (
        <div
          data-testid={`approval-resolved-${approvalId}`}
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '4px 10px',
            paddingTop: 6,
            borderTop: `1px solid ${dividerCol}`,
            fontSize: 11.5,
            color: inkSecondary,
          }}
        >
          <span style={{ color: headerTone, fontWeight: 600 }}>
            {approvalStateLabel(effectiveState, lang)}
          </span>
          {decidedByDisplay && (
            <span>
              {t(lang, 'approvalDecidedByLabel')}: {decidedByDisplay}
            </span>
          )}
          {decidedNote && (
            <span>
              {t(lang, 'approvalNoteLabel')}: {decidedNote}
            </span>
          )}
        </div>
      )}

      {errorText && (
        <div
          role="alert"
          data-testid="reminder-card-error"
          style={{ fontSize: 11.5, color: dangerCol }}
        >
          {errorText}
        </div>
      )}
    </div>
  );
};

export const ReminderCard: React.FC<ReminderCardProps> = (props) => {
  const approvalItem = getApprovalCardTarget(props.reminder);
  if (approvalItem) {
    return (
      <ApprovalOutboxCard
        reminder={props.reminder}
        item={approvalItem}
        projectSlug={props.projectSlug}
        machine={props.machine}
        lang={props.lang}
        variant={props.variant ?? 'desktop'}
        onOpenThread={props.onOpenThread}
        onMutated={props.onMutated}
      />
    );
  }
  return <GeneralOutboxCard {...props} />;
};

const GeneralOutboxCard: React.FC<ReminderCardProps> = ({
  reminder,
  projectSlug,
  machine = null,
  lang,
  variant = 'desktop',
  onContinueQuick,
  onOpenThread,
  onMutated,
}) => {
  const isMobile = variant === 'mobile';
  const isStaleTopic = reminder.topic === 'stale';
  const isApprovalNotice = reminder.topic === 'approval.notice';
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [settledByItem, setSettledByItem] = useState<Record<string, ItemSettledState>>({});
  const [cardSnoozed, setCardSnoozed] = useState(false);
  const [errorText, setErrorText] = useState('');

  const runOutboxAction = useCallback(
    async (key: string, argv: string[], onSuccess: () => void) => {
      if (busyKey) return;
      setBusyKey(key);
      setErrorText('');
      try {
        const res = await tauriBridge.pmExec(argv, machine || null);
        if (res.code !== 0) {
          setErrorText(formatHcErrorMessage(res) || `exit ${res.code}`);
          return;
        }
        onSuccess();
        onMutated?.();
      } catch (err) {
        setErrorText(formatHcErrorMessage(err));
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, machine, onMutated],
  );

  const handleSnoozeItem = useCallback(
    (item: ReminderCardItem) => {
      const argv = buildOutboxSnoozeArgs({
        projectSlug,
        item: item.item || undefined,
        topic: item.item ? undefined : reminder.topic || 'stale',
        duration: '1d',
      });
      void runOutboxAction(`snooze:${item.item}`, argv, () => {
        setSettledByItem((prev) => ({ ...prev, [item.item]: 'snoozed' }));
      });
    },
    [projectSlug, reminder.topic, runOutboxAction],
  );

  const handleMuteItem = useCallback(
    (item: ReminderCardItem) => {
      const argv = buildOutboxMuteArgs({
        projectSlug,
        item: item.item || undefined,
        topic: item.item ? undefined : reminder.topic || 'stale',
      });
      void runOutboxAction(`mute:${item.item}`, argv, () => {
        setSettledByItem((prev) => ({ ...prev, [item.item]: 'muted' }));
      });
    },
    [projectSlug, reminder.topic, runOutboxAction],
  );

  const handleSnoozeCard = useCallback(() => {
    const argv = buildOutboxSnoozeArgs({
      projectSlug,
      topic: reminder.topic || 'stale',
      duration: '1d',
    });
    void runOutboxAction('snooze:card', argv, () => {
      setCardSnoozed(true);
    });
  }, [projectSlug, reminder.topic, runOutboxAction]);

  const handleArchiveQuick = useCallback(
    async (item: ReminderCardItem) => {
      const rawQuickId = item.quickId || '';
      if (!rawQuickId || busyKey) return;
      const sourceQuickId = rawQuickId.includes('/')
        ? rawQuickId.slice(rawQuickId.indexOf('/') + 1)
        : rawQuickId;
      setBusyKey(`archive:${item.item}`);
      setErrorText('');
      try {
        const res = await tauriBridge.pmExec(
          ['quick', 'archive', sourceQuickId, '--json'],
          machine || null,
        );
        if (res.code !== 0) {
          setErrorText(formatQuickExecError(lang, 'archive', res));
          return;
        }
        setSettledByItem((prev) => ({ ...prev, [item.item]: 'archived' }));
        onMutated?.();
      } catch (err) {
        setErrorText(formatQuickExecError(lang, 'archive', err));
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, lang, machine, onMutated],
  );

  const surfaceBg = isMobile ? 'var(--m-surface)' : 'var(--surface)';
  const surfaceRaised = isMobile ? 'var(--m-surface-2)' : 'var(--raised)';
  const borderCol = isMobile ? 'var(--m-line-strong)' : 'var(--border)';
  const dividerCol = isMobile ? 'var(--m-line)' : 'var(--border-subtle)';
  const inkPrimary = isMobile ? 'var(--m-ink)' : 'var(--foreground)';
  const inkSecondary = isMobile ? 'var(--m-ink-2)' : 'var(--muted)';
  const inkDim = isMobile ? 'var(--m-ink-3)' : 'var(--dim)';
  const warnCol = isMobile ? 'var(--m-dot-warn)' : 'var(--ansi1)';

  const badgeTone = isApprovalNotice ? 'var(--blocked)' : 'var(--accent)';
  const badgeText = isStaleTopic
    ? t(lang, 'reminderCardBadge')
    : isApprovalNotice
      ? t(lang, 'outboxApprovalNoticeBadge')
      : t(lang, 'outboxGenericNoticeBadge');
  const HeaderIcon = isStaleTopic ? Clock : isApprovalNotice ? ShieldAlert : Bell;

  const actionBtnStyle: React.CSSProperties = {
    height: isMobile ? 28 : 24,
    padding: isMobile ? '0 9px' : '0 8px',
    borderRadius: 'var(--radius-pill)',
    border: `1px solid ${borderCol}`,
    backgroundColor: surfaceRaised,
    color: inkPrimary,
    fontSize: isMobile ? 12 : 11.5,
    fontWeight: 500,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    whiteSpace: 'nowrap',
  };

  const subtleBtnStyle: React.CSSProperties = {
    ...actionBtnStyle,
    backgroundColor: 'transparent',
    color: inkSecondary,
  };

  // For single-item approval.notice or generic notices whose item title duplicates the card title,
  // render the body cleanly without repeating the title or printing a redundant kind chip.
  const isSingleNoticeBody =
    !isStaleTopic &&
    (isApprovalNotice ||
      (reminder.items.length === 1 &&
        reminder.items[0].title === reminder.title &&
        !reminder.items[0].quickId &&
        !reminder.items[0].taskId &&
        reminder.priority === 'urgent'));

  const allowSnoozeMute = isStaleTopic || (!isApprovalNotice && reminder.priority !== 'urgent');

  return (
    <div
      data-testid={`reminder-card-${reminder.cardId || reminder.key}`}
      data-reminder-topic={reminder.topic}
      style={{
        width: '100%',
        borderRadius: isMobile ? 'var(--radius-2xl)' : 'var(--radius-card)',
        backgroundColor: surfaceBg,
        border: `1px solid ${borderCol}`,
        padding: isMobile ? '12px 14px' : '11px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 9,
      }}
    >
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <HeaderIcon size={13.5} style={{ color: badgeTone, flexShrink: 0 }} />
          <span
            data-testid="reminder-card-badge"
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: '1px 7px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: `color-mix(in srgb, ${badgeTone} 12%, transparent)`,
              color: badgeTone,
              flexShrink: 0,
            }}
          >
            {badgeText}
          </span>
          <span
            style={{
              fontSize: isMobile ? 13.5 : 13,
              fontWeight: 600,
              color: inkPrimary,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {reminder.title || badgeText}
          </span>
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {allowSnoozeMute && reminder.items.length > 1 && !cardSnoozed && (
            <button
              type="button"
              data-testid="reminder-card-snooze-all-btn"
              disabled={busyKey !== null}
              onClick={handleSnoozeCard}
              style={subtleBtnStyle}
            >
              {busyKey === 'snooze:card' ? (
                <Loader2 size={11} className="spinner" />
              ) : (
                <Clock size={11} />
              )}
              <span>{t(lang, 'reminderSnoozeAll')}</span>
            </button>
          )}
          {cardSnoozed && (
            <span style={{ fontSize: 11.5, color: inkDim }}>{t(lang, 'reminderSnoozedDone')}</span>
          )}
        </div>
      </div>

      {/* Body / Items List */}
      {isSingleNoticeBody ? (
        (reminder.text || reminder.items[0]?.text) ? (
          <div style={{ fontSize: isMobile ? 13 : 12.5, color: inkSecondary, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
            {reminder.text || reminder.items[0]?.text}
          </div>
        ) : null
      ) : reminder.items.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {reminder.items.map((item, idx) => {
            const settled = settledByItem[item.item];
            const isQuick = item.kind === 'quick_session' || Boolean(item.quickId);
            const qualifiedQuickId =
              item.quickId && machine && !item.quickId.includes('/')
                ? `${machine}/${item.quickId}`
                : item.quickId || '';
            const qualifiedTaskId =
              item.taskId && machine && !item.taskId.includes('/')
                ? `${machine}/${item.taskId}`
                : item.taskId || '';
            const hideDuplicateTitle =
              !isStaleTopic && reminder.items.length === 1 && item.title === reminder.title;

            return (
              <div
                key={item.item || `${idx}`}
                data-testid={`reminder-item-${item.item || idx}`}
                style={{
                  paddingTop: idx > 0 ? 8 : 0,
                  borderTop: idx > 0 ? `1px solid ${dividerCol}` : 'none',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 7,
                }}
              >
                {!hideDuplicateTitle && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
                      <span
                        style={{
                          fontSize: 10.5,
                          padding: '1px 6px',
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: surfaceRaised,
                          color: inkSecondary,
                          flexShrink: 0,
                        }}
                      >
                        {itemKindLabel(item.kind, lang)}
                      </span>
                      <span
                        style={{
                          fontSize: isMobile ? 13.5 : 13,
                          fontWeight: 550,
                          color: settled ? inkDim : inkPrimary,
                          textDecoration: settled === 'archived' ? 'line-through' : 'none',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {item.number ? `#${item.number} ` : ''}
                        {item.title}
                      </span>
                    </div>
                    {typeof item.idleHours === 'number' && (
                      <span
                        className="font-mono tabular-nums"
                        style={{ fontSize: 11, color: inkDim, flexShrink: 0 }}
                      >
                        {t(lang, 'reminderIdleHours', item.idleHours)}
                      </span>
                    )}
                  </div>
                )}

                {hideDuplicateTitle && (item.text || reminder.text) && (
                  <div style={{ fontSize: isMobile ? 13 : 12.5, color: inkSecondary, whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
                    {item.text || reminder.text}
                  </div>
                )}

                {settled ? (
                  <div
                    data-testid={`reminder-item-settled-${item.item || idx}`}
                    style={{ fontSize: 11.5, color: inkDim }}
                  >
                    {settled === 'snoozed'
                      ? t(lang, 'reminderSnoozedDone')
                      : settled === 'archived'
                        ? t(lang, 'reminderArchivedDone')
                        : t(lang, 'reminderMutedDone')}
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {isQuick && qualifiedQuickId && onContinueQuick && (
                      <button
                        type="button"
                        data-testid={`reminder-continue-${item.quickId}`}
                        onClick={() => onContinueQuick(qualifiedQuickId)}
                        style={{
                          ...actionBtnStyle,
                          backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                          border: '1px solid color-mix(in srgb, var(--accent) 30%, transparent)',
                          color: inkPrimary,
                          fontWeight: 550,
                        }}
                      >
                        <MessageSquare size={11} style={{ color: 'var(--accent)' }} />
                        <span>{t(lang, 'reminderContinueSession')}</span>
                      </button>
                    )}

                    {!isQuick && qualifiedTaskId && onOpenThread && (
                      <button
                        type="button"
                        data-testid={`reminder-open-thread-${item.taskId}`}
                        onClick={() => onOpenThread(qualifiedTaskId)}
                        style={actionBtnStyle}
                      >
                        <ExternalLink size={11} />
                        <span>{t(lang, 'reminderOpenThread')}</span>
                      </button>
                    )}

                    {allowSnoozeMute && (
                      <button
                        type="button"
                        data-testid={`reminder-snooze-${item.item}`}
                        disabled={busyKey !== null}
                        onClick={() => handleSnoozeItem(item)}
                        style={subtleBtnStyle}
                      >
                        {busyKey === `snooze:${item.item}` ? (
                          <Loader2 size={11} className="spinner" />
                        ) : (
                          <Clock size={11} />
                        )}
                        <span>{t(lang, 'reminderSnooze')}</span>
                      </button>
                    )}

                    {isQuick && item.quickId && (
                      <button
                        type="button"
                        data-testid={`reminder-archive-${item.quickId}`}
                        disabled={busyKey !== null}
                        onClick={() => void handleArchiveQuick(item)}
                        style={subtleBtnStyle}
                      >
                        {busyKey === `archive:${item.item}` ? (
                          <Loader2 size={11} className="spinner" />
                        ) : (
                          <Archive size={11} />
                        )}
                        <span>{t(lang, 'reminderArchive')}</span>
                      </button>
                    )}

                    {allowSnoozeMute && (
                      <button
                        type="button"
                        data-testid={`reminder-mute-${item.item}`}
                        disabled={busyKey !== null}
                        onClick={() => handleMuteItem(item)}
                        style={subtleBtnStyle}
                      >
                        {busyKey === `mute:${item.item}` ? (
                          <Loader2 size={11} className="spinner" />
                        ) : (
                          <BellOff size={11} />
                        )}
                        <span>{t(lang, 'reminderMuteItem')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : reminder.text ? (
        <div style={{ fontSize: isMobile ? 13 : 12.5, color: inkSecondary, whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
          {reminder.text}
        </div>
      ) : null}

      {errorText && (
        <div
          role="alert"
          data-testid="reminder-card-error"
          style={{ fontSize: 11.5, color: warnCol }}
        >
          {errorText}
        </div>
      )}
    </div>
  );
};
