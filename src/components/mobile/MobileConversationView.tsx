import { MobileCache } from './MobileCache';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  BarChart3,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  CornerDownLeft,
  CornerDownRight,
  CornerRightUp,
  File as FileIcon,
  GitBranch,
  Loader2,
  Quote,
  Reply,
  RotateCcw,
  Search,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, PmRecord, QuickSessionRecord } from '../../bridge/types';
import {
  type AnnotationSentEventDetail,
  draftKey,
  age,
  allPmRows,
  buildTaskTree,
  threadDotStatus,
  threadAgentStateLabel,
  type TaskTreeNode,
  answerText,
  answeredTasks,
  type BellCursorState,
  bellCount,
  bellNext,
  bellStops,
  buildConversationTurns,
  buildOutgoingMessage,
  classifyPmDialog,
  clock,
  collectProjectHelpers,
  type ConversationTurn,
  type DecisionPart,
  INITIAL_EVENT_LIMIT,
  fileName,
  formatHcErrorMessage,
  formatQuoteScopeLabel,
  highlightSegments,
  type IncidentTimelineBlock,
  type IndexTab,
  isApiErrorMessageText,
  isImagePath,
  isNonDialogPmErrorKind,
  type LibraryFileEntry,
  locateQuoteRange,
  makeClientMsgId,
  type MemoryFileEntry,
  normalizeQuote,
  type PendingMessage,
  WORKBENCH_ANNOTATION_SENT_EVENT,
  pmLiveStatus,
  pmEndpointGone,
  pmSendAck,
  pmTurnWorking,
  projectDisplayName,
  type QuestionCardPart,
  type QuoteItem,
  type ReminderTimelineBlock,
  resolvedTasksFromBlocks,
  searchConversationMessages,
  settlePending,
  snapshotLegacyEchoes,
  type RefLinkContext,
  splitMarkdownParagraphs,
  stripTerminalEnvAnchors,
  t,
  terminalFor,
  terminalLiveStatus,
  terminalRawStatus,
  terminalTargetFor,
  type ThreadSpawnRow,
  timeline,
  todayDateString,
  type UserMessageBlock,
  visibleUserDeliveryStage,
} from '../../domain';
import { useProjectConversation } from '../../state/useProjectConversation';
import { PmReplyNotices } from '../conversation/PmReplyNotices';
import { usePmStop } from '../conversation/usePmStop';
import { usePmConversationSends } from '../conversation/usePmConversationSends';
import { useApp } from '../../state/AppContext';
import { useLocalImageSrc } from '../conversation/localImageCache';
import {
  InlineQuoteRemarkPopover,
  inlineRemarkAnchorKey,
  type InlineRemarkRequest,
} from '../conversation/InlineQuoteRemarkPopover';
import {
  buildMultiQuoteOutgoingMessage,
  type IncomingQuotePush,
  parseAnnotatedQuoteMessage,
  type PendingQuoteEntry,
} from '../conversation/quoteStack';
import { QuestionCard, ReminderCard } from '../shared';
import { ApiErrorMessageCard } from '../conversation/ApiErrorMessageCard';
import { SystemNoticePill } from '../conversation/SystemNoticePill';
import { ChatMarkdown } from '../conversation/ChatMarkdown';
import { ConversationLoading } from '../conversation/ConversationLoading';
import { PmModelSwitch } from '../shared/PmModelSwitch';
import { resolveMachineProfiles } from '../../domain/advisor';
import { copyTextToClipboard } from '../../domain/clipboard';
import { normalizeHcKeySequence } from '../conversation/PmBlockedBanner';
import { MobileComposer, type MobileComposerSubmitPayload } from './MobileComposer';
import {
  clearNativeTextSelection,
  EDGE_SWIPE_ZONE_PX,
  GESTURE_LOCK_SLOP_PX,
  hasActiveTextSelection,
  hasScrollableHorizontalAncestor,
  IOS_BOUNCE_EASE,
  isInteractiveTouchTarget,
  isSelectableProseTarget,
  isTextInputTarget,
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_SLOP_PX,
  prefersReducedMotion,
  rubberBand,
  shouldCommitEdgePop,
  SWIPE_QUOTE_LINEAR_KNEE_PX,
  SWIPE_QUOTE_MAX_OFFSET_PX,
  SWIPE_QUOTE_THRESHOLD_PX,
  triggerHaptic,
  VelocityTracker,
} from './mobileGestures';
import {
  MobileSelectionQuoteBar,
  useMobileTextSelection,
} from './MobileSelectionQuoteBar';
import {
  getMobileDotStyle,
  getMobileProjectDotClassName,
  getMobileProjectDotState,
  getMobileProjectDotStyle,
  getUploadedPreviewUrl,
  qualifyMobileTerminalAddress,
  resolveMobilePmSlug,
} from './mobileHostAdapter';
import { DuduSmileGlyph } from './MobileProjectInfoSheet';
import { MobileTerminalView } from './MobileTerminalView';
import { MobileWorkbenchSheet, type WorkbenchInitialTarget } from './MobileWorkbenchSheet';
import { MobileSheetFrame } from './MobileSheetFrame';
import { useMobileConversationScroll } from './useMobileConversationScroll';
import { useMobileKeyboard } from './useMobileKeyboard';

export const MOBILE_INITIAL_EVENT_LIMIT = INITIAL_EVENT_LIMIT;
const MENTION_CACHE_TTL_MS = 60_000;
const CONV_SEARCH_DEBOUNCE_MS = 180;
const MAX_SEARCH_HISTORY_PAGES = 15;

interface CachedMentionSources {
  libraryDocs: LibraryFileEntry[];
  memories: MemoryFileEntry[];
  fetchedAt: number;
}

const mobileMentionSourcesCache = new MobileCache<string, CachedMentionSources>(50);

export function clearMobileProjectEventsCache(): void {
  mobileMentionSourcesCache.clear();
}

export interface MobileConversationFocusRequest {
  taskId?: string | null;
  questionKey?: string | null;
  openThreadSheet?: boolean;
  nonce: number;
}

export interface MobileConversationViewProps {
  onBackToProjects: () => void;
  focusRequest?: MobileConversationFocusRequest | null;
  portalContainer?: HTMLElement | null;
  onWorkbenchOpenChange?: (open: boolean) => void;
  onActionMenuOpenChange?: (open: boolean) => void;
  onOpenProjectInfo?: () => void;
  onStatusReadyChange?: (project: string | null) => void;
  onOpenAdvisorConfig?: () => void;
  onOpenTokens?: (scope: string) => void;
  onOpenQuickSession?: (quickId: string, initialSession?: QuickSessionRecord | null) => void;
  onNewProjectQuickSession?: (projectSlug: string, machine?: string | null) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

function MobileUserAttachmentThumb({
  filePath,
  pm,
}: {
  filePath: string;
  pm: PmRecord;
}) {
  const { setLightboxImage, mergedState, bootstrap } = useApp();
  const isImg = isImagePath(filePath);
  const blobUrl = isImg ? getUploadedPreviewUrl(filePath) : null;
  const ledgerHome = mergedState.home || bootstrap?.ledgerHome || '~/.dudu';
  const { src: localSrc } = useLocalImageSrc(isImg && !blobUrl ? filePath : null, {
    repo: pm.repo,
    ledgerHome,
    slug: resolveMobilePmSlug(pm),
    machine: pm.machine,
  });
  const src = blobUrl || localSrc;

  if (isImg && src) {
    return (
      <button
        type="button"
        onClick={() =>
          setLightboxImage({
            src,
            path: filePath,
            machine: pm.machine ?? null,
            alt: fileName(filePath),
          })
        }
        style={{
          padding: 0,
          borderRadius: 'var(--radius-card)',
          overflow: 'hidden',
          border: '1px solid var(--m-line)',
          backgroundColor: 'var(--m-surface)',
          display: 'block',
        }}
      >
        <img
          src={src}
          alt={fileName(filePath)}
          style={{
            maxWidth: 196,
            maxHeight: 136,
            display: 'block',
            objectFit: 'cover',
          }}
        />
      </button>
    );
  }

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '5px 9px',
        borderRadius: 'var(--radius-pill)',
        backgroundColor: 'var(--m-surface-2)',
        fontSize: 12,
        color: 'var(--m-ink)',
      }}
    >
      <FileIcon size={13} style={{ color: 'var(--m-ink-2)' }} />
      <span
        className="font-mono"
        style={{
          maxWidth: 170,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {fileName(filePath)}
      </span>
    </span>
  );
}

function MobilePmBlockedStrip({
  pmTerm,
  pm,
  modelSwitchReady,
  queuedCount,
  lang,
}: {
  pmTerm?: HcTerminal;
  pm: PmRecord;
  modelSwitchReady: boolean;
  queuedCount: number;
  lang: 'zh' | 'en';
}) {
  const app = useApp();
  const zh = lang === 'zh';

  const machine = pm.machine;
  const targetTermAddress = useMemo(
    () => (pmTerm?.address ? qualifyMobileTerminalAddress(machine, pmTerm.address) : ''),
    [machine, pmTerm?.address],
  );

  const isBlocked = useMemo(() => {
    if (!pmTerm || pmTerm.state !== 'live') return false;
    const raw = terminalRawStatus(pmTerm);
    return raw.state === 'blocked' || raw.state === 'error' || terminalLiveStatus(pmTerm) === 'blocked';
  }, [pmTerm]);

  const [screenText, setScreenText] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [sendingKeyId, setSendingKeyId] = useState<string | null>(null);
  const [doneKeyId, setDoneKeyId] = useState<string | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const fetchScreen = useCallback(async () => {
    if (!targetTermAddress || !isBlocked) return;
    try {
      const res = await tauriBridge.hcRead(targetTermAddress, 26);
      if (typeof res?.text === 'string') {
        setScreenText(res.text);
      }
    } catch {
      /* ignore */
    }
  }, [targetTermAddress, isBlocked]);

  useEffect(() => {
    if (!isBlocked || !targetTermAddress) {
      setScreenText('');
      setExpanded(false);
      setDismissedKey(null);
      return;
    }
    void fetchScreen();
    const id = window.setInterval(() => void fetchScreen(), 3000);
    return () => window.clearInterval(id);
  }, [isBlocked, targetTermAddress, pmTerm?.status_ms, app.ledgerTick, fetchScreen]);

  const dialog = useMemo(() => {
    if (!isBlocked || !pmTerm) return null;
    const rawState = terminalRawStatus(pmTerm).state;
    return (
      classifyPmDialog(pmTerm, screenText) ??
      (rawState === 'error'
        ? {
            kind: 'api_error' as const,
            labelKey: 'pmBlockedApiError',
            excerpt: '',
            quickActions: [],
          }
        : {
            kind: 'unknown' as const,
            labelKey: 'pmBlockedUnknown',
            excerpt: '',
            quickActions: [],
          })
    );
  }, [isBlocked, pmTerm, screenText]);

  const sendQuickKeys = useCallback(
    async (actionId: string, rawKeys: string | string[]) => {
      if (!targetTermAddress || sendingKeyId) return;
      const keys = normalizeHcKeySequence(rawKeys);
      if (!keys.length) return;
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(10);
        } catch {
          /* ignore */
        }
      }
      setSendingKeyId(actionId);
      try {
        await tauriBridge.hcKeys(targetTermAddress, keys);
        setDoneKeyId(actionId);
        window.setTimeout(() => setDoneKeyId((cur) => (cur === actionId ? null : cur)), 1200);
        window.setTimeout(() => {
          void app.refreshTerminals();
          void fetchScreen();
        }, 280);
      } finally {
        setSendingKeyId(null);
      }
    },
    [targetTermAddress, sendingKeyId, app, fetchScreen],
  );

  const modelSwitch = modelSwitchReady && (!isBlocked || dialog?.kind === 'auth') && <PmModelSwitch mobile pm={pm} pmTerm={pmTerm} lang={lang} banner={!isBlocked}
    profiles={resolveMachineProfiles(app.mergedState, machine)}
    onRefresh={() => Promise.all([app.refreshAll(), machine && app.refreshRemote()])} />;
  if (!isBlocked || !pmTerm || !dialog) return modelSwitch;

  const isApiError = dialog.kind === 'api_error';
  const isNonDialogError = isNonDialogPmErrorKind(dialog.kind);
  const errorDismissKey = isNonDialogError
    ? `${pm.name}::${targetTermAddress}::${pmTerm.status_ms ?? ''}::${dialog.kind}`
    : null;
  if (errorDismissKey && dismissedKey === errorDismissKey) return modelSwitch;

  const titleText =
    t(lang, dialog.labelKey) || t(lang, isApiError ? 'pmBlockedApiError' : 'pmBlockedUnknown');
  const queuedSubtitle = queuedCount > 0 ? t(lang, 'queuedSummary', queuedCount) : '';
  const opt1 = dialog.quickActions.find((a) => a.id === 'opt-1');
  const opt2 = dialog.quickActions.find((a) => a.id === 'opt-2');
  const tailLines = stripTerminalEnvAnchors(screenText)
    .split('\n')
    .filter((l) => l.trim())
    .slice(-16);

  const pills: Array<{ id: string; label: string; keys: string | string[]; primary?: boolean }> = [
    {
      id: 'allow-enter',
      label: zh ? '允许 Enter' : 'Allow Enter',
      keys: ['enter'],
      primary: true,
    },
    { id: 'yes-y', label: 'Yes (y)', keys: ['y', 'enter'] },
    {
      id: 'opt-1',
      label: opt1?.label ? opt1.label.slice(0, 20) : zh ? '选项 1' : 'Option 1',
      keys: opt1?.keys ?? ['1', 'enter'],
    },
    {
      id: 'opt-2',
      label: opt2?.label ? opt2.label.slice(0, 20) : zh ? '选项 2' : 'Option 2',
      keys: opt2?.keys ?? ['2', 'enter'],
    },
    { id: 'esc', label: 'Esc', keys: ['esc'] },
  ];

  return (
    <div
      data-testid="mobile-pm-blocked-strip"
      data-dialog-kind={dialog.kind}
      style={{
        margin: '0 16px 6px',
        padding: '10px 13px',
        borderRadius: 'var(--radius-2xl)',
        backgroundColor: 'var(--m-surface)',
        border: isApiError
          ? '1px solid color-mix(in srgb, var(--m-dot-warn) 38%, var(--m-line-strong))'
          : '1px solid var(--m-line-strong)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        flexShrink: 0,
      }}
    >
      <div
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 8,
            flex: 1,
            minWidth: 0,
            textAlign: 'left',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, minWidth: 0, flex: 1 }}>
            {isApiError ? (
              <AlertCircle size={14} style={{ color: 'var(--m-dot-warn)', flexShrink: 0, marginTop: 2 }} />
            ) : (
              <AlertTriangle size={14} style={{ color: 'var(--m-dot-wait)', flexShrink: 0, marginTop: 2 }} />
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
              <span
                data-testid="mobile-pm-blocked-title"
                style={{
                  fontSize: 12.5,
                  fontWeight: 600,
                  lineHeight: 1.35,
                  color: 'var(--m-ink)',
                  whiteSpace: 'normal',
                  wordBreak: 'break-word',
                }}
              >
                {titleText}
              </span>
              {queuedSubtitle ? (
                <span
                  style={{
                    fontSize: 11.5,
                    lineHeight: 1.35,
                    color: 'var(--m-ink-2)',
                    whiteSpace: 'normal',
                    wordBreak: 'break-word',
                  }}
                >
                  {queuedSubtitle}
                </span>
              ) : null}
            </div>
          </div>
          {tailLines.length > 0 || dialog.excerpt ? (
            expanded ? (
              <ChevronUp size={14} style={{ color: 'var(--m-ink-2)', flexShrink: 0, marginTop: 2 }} />
            ) : (
              <ChevronDown size={14} style={{ color: 'var(--m-ink-2)', flexShrink: 0, marginTop: 2 }} />
            )
          ) : null}
        </button>

        {errorDismissKey ? (
          <button
            type="button"
            data-testid="mobile-pm-blocked-dismiss"
            aria-label={t(lang, 'pmBlockedDismiss')}
            onClick={() => setDismissedKey(errorDismissKey)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: 24,
              padding: '0 8px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              color: 'var(--m-ink-2)',
              fontSize: 11.5,
              fontWeight: 500,
              gap: 3,
              flexShrink: 0,
            }}
          >
            <X size={12} />
            <span>{t(lang, 'pmBlockedDismiss')}</span>
          </button>
        ) : null}
      </div>

      {expanded && tailLines.length > 0 ? (
        <pre
          data-testid="mobile-pm-blocked-preview"
          className="font-mono selectable-text"
          style={{
            margin: 0,
            padding: '8px 10px',
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--m-code-bg)',
            border: '1px solid var(--m-line)',
            color: 'var(--m-ink-2)',
            fontSize: 11.5,
            lineHeight: 1.45,
            maxHeight: 150,
            overflowY: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {tailLines.join('\n')}
        </pre>
      ) : isNonDialogError && dialog.excerpt ? (
        <div
          data-testid="mobile-pm-blocked-excerpt"
          onClick={() => setExpanded(true)}
          className="font-mono"
          style={{
            padding: '6px 9px',
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--m-code-bg)',
            border: '1px solid var(--m-line)',
            color: 'var(--m-ink)',
            fontSize: 11.5,
            lineHeight: 1.4,
            whiteSpace: 'normal',
            wordBreak: 'break-word',
          }}
        >
          {dialog.excerpt}
        </div>
      ) : null}

      {modelSwitch}

      {!isNonDialogError && (
        <div
          className="scrollbar-hidden"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            overflowX: 'auto',
            WebkitOverflowScrolling: 'touch',
          }}
        >
          {pills.map((pill) => {
            const busy = sendingKeyId === pill.id;
            const done = doneKeyId === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                data-testid={`mobile-quick-key-${pill.id}`}
                disabled={busy}
                onClick={() => void sendQuickKeys(pill.id, pill.keys)}
                style={{
                  height: 36,
                  padding: '0 12px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: pill.primary ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                  color: pill.primary ? 'var(--m-cta-ink)' : 'var(--m-ink)',
                  fontSize: 12.5,
                  fontWeight: pill.primary ? 600 : 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  flexShrink: 0,
                }}
              >
                {busy ? (
                  <Loader2 size={13} className="spinner" />
                ) : done ? (
                  <Check size={13} />
                ) : pill.primary ? (
                  <CornerDownLeft size={13} />
                ) : null}
                <span>{pill.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface MessageActionMenuState {
  eventKey: string;
  author: string;
  time: string;
  rawMarkdown: string;
  paragraphText: string;
  hasDistinctParagraph: boolean;
  clientX: number;
  clientY: number;
}

interface MobileSwipeableMessageProps {
  eventKey: string;
  author: string;
  time: string;
  disabled?: boolean;
  testId?: string;
  children: React.ReactNode;
}

/**
 * Pure presentational wrapper for swipe-to-quote & long-press message rows.
 * All touch handling is delegated once at the scroll container with `{ passive: true }`
 * so long conversations never register per-message non-passive `touchmove` listeners.
 */
const MobileSwipeableMessage: React.FC<MobileSwipeableMessageProps> = ({
  eventKey,
  author,
  time,
  disabled = false,
  testId,
  children,
}) => (
  <div
    data-testid={testId}
    data-swipe-msg-key={disabled ? undefined : eventKey}
    data-swipe-msg-author={author}
    data-swipe-msg-time={time}
    className="m-swipe-msg-row"
  >
    <div
      aria-hidden="true"
      data-testid={testId ? `${testId}-swipe-indicator` : undefined}
      data-armed="false"
      className="m-swipe-msg-indicator"
    >
      <Reply size={14} strokeWidth={2.2} />
    </div>
    <div className="m-swipe-msg-content">{children}</div>
  </div>
);

export const MobileConversationView: React.FC<MobileConversationViewProps> = props => {
  const { hostId, activePm } = useApp();
  return <MobileConversation key={draftKey('pm', activePm?.name, hostId)} {...props} />;
};

const MobileConversation: React.FC<MobileConversationViewProps> = ({
  onBackToProjects,
  focusRequest = null,
  portalContainer = null,
  onWorkbenchOpenChange,
  onActionMenuOpenChange,
  onOpenProjectInfo,
  onStatusReadyChange,
  onOpenAdvisorConfig,
  onOpenTokens,
  onOpenQuickSession,
  onNewProjectQuickSession,
  onRegisterBackHandler,
}) => {
  const app = useApp();
  const {
    activePm: pm,
    mergedState,
    terminals,
    lang,
    sidePanel,
  } = app;

  const zh = lang === 'zh';
  const today = todayDateString();
  const keyboard = useMobileKeyboard();

  const projectSlug = useMemo(() => resolveMobilePmSlug(pm), [pm]);
  const { chat, windowState, liveTurnMeta, clockOffsetMs, projectTasks, combinedEvents, latestEventsReady } =
    useProjectConversation(projectSlug);
  const { hasEarlier, earlierCount, loadingEarlier, loadingInitial, readError } = windowState;
  const fetchEventsWindow = chat.refresh;

  useEffect(() => {
    const onAnnotationSent = (ev: Event) => {
      const detail = (ev as CustomEvent<AnnotationSentEventDetail>).detail;
      if (!detail) return;
      if (detail.projectSlug === projectSlug || (pm && detail.pmName === pm.name)) {
        void fetchEventsWindow();
      }
    };
    window.addEventListener(WORKBENCH_ANNOTATION_SENT_EVENT, onAnnotationSent);
    return () => window.removeEventListener(WORKBENCH_ANNOTATION_SENT_EVENT, onAnnotationSent);
  }, [projectSlug, pm, fetchEventsWindow]);

  const [libraryDocs, setLibraryDocs] = useState<LibraryFileEntry[]>(() =>
    pm?.name ? mobileMentionSourcesCache.get(pm.name)?.libraryDocs ?? [] : [],
  );
  const [memories, setMemories] = useState<MemoryFileEntry[]>(() =>
    pm?.name ? mobileMentionSourcesCache.get(pm.name)?.memories ?? [] : [],
  );

  const [optimisticChosenByKey, setOptimisticChosenByKey] = useState<Record<string, number>>({});
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [answeringQuestion, setAnsweringQuestion] = useState<QuestionCardPart | null>(null);
  const [composerQuotesPush, setComposerQuotesPush] = useState<IncomingQuotePush | null>(null);
  const [inlineRemark, setInlineRemark] = useState<InlineRemarkRequest | null>(null);

  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const [bellCursor, setBellCursor] = useState<BellCursorState | null>(null);

  // Inline Conversation History Search State
  const [convSearchOpen, setConvSearchOpen] = useState<boolean>(false);
  const [convSearchQuery, setConvSearchQuery] = useState<string>('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>('');
  const [searchScanning, setSearchScanning] = useState<boolean>(false);
  const [activeSearchHitKey, setActiveSearchHitKey] = useState<string | null>(null);
  const convRootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchGenRef = useRef<number>(0);
  const searchActiveRef = useRef<boolean>(false);

  // Workbench Bottom Sheet & Mobile Native Terminal State
  const [workbenchOpen, setWorkbenchOpen] = useState<boolean>(false);
  const [terminalOpen, setTerminalOpen] = useState<boolean>(false);
  const [workbenchTab, setWorkbenchTab] = useState<IndexTab>('threads');
  const [workbenchTarget, setWorkbenchTarget] = useState<WorkbenchInitialTarget | null>(null);

  // Restrained Message Action Menu & Copy Feedback State
  const [actionMenu, setActionMenu] = useState<MessageActionMenuState | null>(null);
  const [copiedFeedback, setCopiedFeedback] = useState<boolean>(false);
  const [copiedMsgKey, setCopiedMsgKey] = useState<string | null>(null);
  const cancelGestureOnSelectionRef = useRef<(() => void) | null>(null);
  const workbenchBackHandlerRef = useRef<(() => boolean) | null>(null);
  const registerWorkbenchBackHandler = useCallback((handler: (() => boolean) | null) => {
    workbenchBackHandlerRef.current = handler;
  }, []);

  useEffect(() => {
    onWorkbenchOpenChange?.(workbenchOpen || terminalOpen);
  }, [workbenchOpen, terminalOpen, onWorkbenchOpenChange]);

  useEffect(() => {
    onActionMenuOpenChange?.(Boolean(actionMenu || inlineRemark || convSearchOpen));
    return () => {
      onActionMenuOpenChange?.(false);
    };
  }, [actionMenu, inlineRemark, convSearchOpen, onActionMenuOpenChange]);

  const msgSeqRef = useRef<number>(1);
  const remoteUploadCacheRef = useRef<Map<string, string>>(new Map());
  const handledFocusNonceRef = useRef<number>(0);

  // Watch `sidePanel` active tab updates triggered from `MarkdownContent` (`#12`, `thread:`, `@doc`, `@file`, helper chips)
  const lastSideTabStampRef = useRef<number | null>(null);
  useEffect(() => {
    const activeTab = sidePanel.activeTabKey
      ? sidePanel.tabs.find((tb) => tb.key === sidePanel.activeTabKey)
      : null;
    if (lastSideTabStampRef.current === null) {
      lastSideTabStampRef.current = activeTab?.lastActiveAt ?? 0;
      return;
    }
    if (!activeTab) return;
    if (activeTab.lastActiveAt > lastSideTabStampRef.current) {
      lastSideTabStampRef.current = activeTab.lastActiveAt;
      if (activeTab.kind === 'thread' || activeTab.kind === 'diff') {
        setWorkbenchTab('threads');
        setWorkbenchTarget({
          kind: activeTab.kind === 'diff' ? 'diff' : 'thread',
          taskId: String(activeTab.payload?.taskId || activeTab.id),
          nonce: activeTab.lastActiveAt,
        });
        setWorkbenchOpen(true);
      } else if (activeTab.kind === 'helper') {
        // Helper chips in chat (e.g. a bare `hc:t70` terminal id) open the helper detail
        setWorkbenchTab('threads');
        setWorkbenchTarget({
          kind: 'helper',
          helperKey: String(activeTab.payload?.helperKey || activeTab.id),
          nonce: activeTab.lastActiveAt,
        });
        setWorkbenchOpen(true);
      } else if (
        activeTab.kind === 'doc' ||
        activeTab.kind === 'memory' ||
        activeTab.kind === 'repo-file'
      ) {
        const isMem = activeTab.kind === 'memory';
        setWorkbenchTab(isMem ? 'memory' : 'library');
        const rawId = activeTab.id;
        const slash = rawId.indexOf('/');
        const rawRoot =
          typeof activeTab.payload?.root === 'string'
            ? activeTab.payload.root
            : slash > 0
              ? rawId.slice(0, slash)
              : isMem
                ? 'memory'
                : activeTab.kind === 'repo-file'
                  ? 'repo'
                  : 'docs';
        const root = rawRoot === 'repo_docs' || rawRoot === 'instructions' ? 'repo' : rawRoot;
        const path =
          typeof activeTab.payload?.path === 'string'
            ? activeTab.payload.path
            : slash > 0
              ? rawId.slice(slash + 1)
              : rawId;
        setWorkbenchTarget({
          kind: 'doc',
          root,
          path,
          title: activeTab.title,
          nonce: activeTab.lastActiveAt,
        });
        setWorkbenchOpen(true);
      }
    }
  }, [sidePanel.activeTabKey, sidePanel.tabs]);

  const effectivePm: PmRecord | null = useMemo(() => {
    if (!pm) return null;
    if (!liveTurnMeta.turn && !liveTurnMeta.turn2) return pm;
    return {
      ...pm,
      ...(liveTurnMeta.turn ? { turn: liveTurnMeta.turn } : {}),
      ...(liveTurnMeta.turn2 ? { turn2: liveTurnMeta.turn2 } : {}),
    };
  }, [pm, liveTurnMeta]);

  const pmTerm = useMemo(
    () =>
      effectivePm
        ? terminalFor({ ...effectivePm, type: 'pm' }, terminals, effectivePm.machine)
        : undefined,
    [effectivePm, terminals],
  );

  const pmTarget = useMemo(
    () =>
      effectivePm
        ? terminalTargetFor({ ...effectivePm, type: 'pm' }, terminals, effectivePm.machine)
        : { terminal: undefined, exact: false },
    [effectivePm, terminals],
  );

  const pmTermAddress = useMemo(
    () =>
      effectivePm
        ? qualifyMobileTerminalAddress(
            effectivePm.machine,
            pmTerm?.address ||
              pmTarget.terminal?.address ||
              effectivePm.terminal ||
              effectivePm.pane,
          ) || null
        : null,
    [effectivePm, pmTerm?.address, pmTarget.terminal?.address],
  );

  const liveStatus = useMemo(
    () => pmLiveStatus(effectivePm, terminals, projectTasks),
    [effectivePm, terminals, projectTasks],
  );

  const threadNodes = useMemo(() => {
    const rows = new Map<string, TaskTreeNode>();
    function index(node: TaskTreeNode) {
      rows.set(node.id, node);
      node.children.forEach(index);
    }
    buildTaskTree(projectTasks, terminals, effectivePm, { lang }).roots.forEach(index);
    return rows;
  }, [projectTasks, terminals, effectivePm, lang]);

  const projectHelpers = useMemo(
    () =>
      collectProjectHelpers(effectivePm, projectTasks, terminals, {
        lang,
        clockOffsetMs,
      }),
    [effectivePm, projectTasks, terminals, lang, clockOffsetMs],
  );

  const pmStop = usePmStop(app.hostId, projectSlug, effectivePm, pmTerm, lang, app.refreshTerminals);

  const isTurnWorking = useMemo(
    () => pmTurnWorking(pmTerm, effectivePm),
    [pmTerm, effectivePm],
  );

  const pmRef = useRef(pm);
  pmRef.current = pm;
  const mentionFetchInflightRef = useRef<string | null>(null);

  const clearPrependAnchorRef = useRef<() => void>(() => {});
  const capturePrependAnchorRef = useRef<(count?: number) => void>(() => {});

  // Restore mention sources and reset interactions when switching conversations.
  useEffect(() => {
    const key = pm?.name || '';
    const cachedMentions = key ? mobileMentionSourcesCache.get(key) : undefined;
    if (cachedMentions) {
      setLibraryDocs(cachedMentions.libraryDocs);
      setMemories(cachedMentions.memories);
    } else {
      setLibraryDocs([]);
      setMemories([]);
    }
    clearPrependAnchorRef.current();
    setExpandedKeys(new Set());
    setAnsweringQuestion(null);
    setBellCursor(null);
    setHighlightedKey(null);
    setActionMenu(null);
    setInlineRemark(null);
    searchGenRef.current += 1;
    setConvSearchOpen(false);
    setConvSearchQuery('');
    setDebouncedSearchQuery('');
    setSearchScanning(false);
    setActiveSearchHitKey(null);
  }, [pm?.name]);

  const handleLoadEarlier = useCallback(() => {
    if (!hasEarlier || loadingEarlier) return;
    capturePrependAnchorRef.current(earlierCount);
    void chat.loadEarlier();
  }, [chat, earlierCount, hasEarlier, loadingEarlier]);

  // Lazy-fetch Library & Memory index ONLY when user triggers `@` mention in composer (0 bytes on project open)
  const ensureMentionSources = useCallback(() => {
    if (!pm || !projectSlug) return;
    const targetKey = pm.name;
    const cached = mobileMentionSourcesCache.get(targetKey);
    if (cached && Date.now() - cached.fetchedAt < MENTION_CACHE_TTL_MS) {
      setLibraryDocs(cached.libraryDocs);
      setMemories(cached.memories);
      return;
    }
    if (mentionFetchInflightRef.current === targetKey) return;
    mentionFetchInflightRef.current = targetKey;
    void Promise.all([
      tauriBridge.pmProjectQuery<{ files?: LibraryFileEntry[] } | LibraryFileEntry[]>(
        'library',
        [projectSlug],
        pm.machine ?? null,
      ),
      tauriBridge.pmProjectQuery<{ files?: MemoryFileEntry[] } | MemoryFileEntry[]>(
        'memory',
        [projectSlug],
        pm.machine ?? null,
      ),
    ])
      .then(([libRes, memRes]) => {
        const nextLib = Array.isArray(libRes)
          ? libRes
          : Array.isArray(libRes?.files)
            ? libRes.files
            : [];
        const nextMem = Array.isArray(memRes)
          ? memRes
          : Array.isArray(memRes?.files)
            ? memRes.files
            : [];
        mobileMentionSourcesCache.set(targetKey, {
          libraryDocs: nextLib,
          memories: nextMem,
          fetchedAt: Date.now(),
        });
        if (pmRef.current?.name === targetKey) {
          setLibraryDocs(nextLib);
          setMemories(nextMem);
        }
      })
      .catch(() => {
        /* optional */
      })
      .finally(() => {
        if (mentionFetchInflightRef.current === targetKey) {
          mentionFetchInflightRef.current = null;
        }
      });
  }, [pm, projectSlug]);

  const {
    pending: currentPending, deliveryById, legacyIdsByKey, queuedCount,
    beginSend, patchSend, dismissSend, isThinking, waitingForReply, notice, failures, dismissFailure,
  } = usePmConversationSends(
    chat, effectivePm, pmTerm, combinedEvents, liveStatus, isTurnWorking || liveStatus === 'working', lang, clockOffsetMs,
  );

  const ledgerHome = mergedState.home || app.bootstrap?.ledgerHome || '~/.dudu';
  const refContext = useMemo<RefLinkContext | null>(
    () =>
      pm
        ? {
            repo: pm.repo,
            ledgerHome,
            slug: projectSlug,
            conversation: pm.conversation,
          }
        : null,
    [pm, ledgerHome, projectSlug],
  );

  const timelineBlocks = useMemo(() => {
    if (!effectivePm) return [];
    return timeline(combinedEvents, projectTasks, effectivePm, {
      pending: currentPending, deliveryById, legacyIdsByKey,
      lang,
      pmPane: pmTerm?.address ? `hc:${pmTerm.address}` : effectivePm.pane,
      clockOffsetMs,
      expandedKeys,
      refContext,
    });
  }, [
    effectivePm,
    combinedEvents,
    projectTasks,
    currentPending, deliveryById, legacyIdsByKey,
    lang,
    pmTerm?.address,
    clockOffsetMs,
    expandedKeys,
    refContext,
  ]);

  // Auto-follow bottom on initial load & new messages via shared useMobileConversationScroll
  const tailSig = useMemo(() => {
    const last = timelineBlocks[timelineBlocks.length - 1];
    if (!last) return isThinking ? 'thinking' : 'empty';
    if (last.kind === 'turn') return `${last.key}:${last.parts.length}:${last.activities.length}:${last.reply?.text.length ?? 0}:${isThinking}`;
    if (last.kind === 'user') return `${last.key}:${last.pending ? 'p' : 's'}:${last.failed}:${isThinking}`;
    return `${last.key}:${isThinking}`;
  }, [timelineBlocks, isThinking]);

  const lastTimelineBlock = timelineBlocks[timelineBlocks.length - 1];
  const justSentBlock = Boolean(
    lastTimelineBlock?.kind === 'user' && lastTimelineBlock.key.startsWith('pending:'),
  );

  const mobileScroll = useMobileConversationScroll({
    scopeKey: pm?.name ?? '',
    tailSig,
    justSent: justSentBlock,
    earlierCount,
    itemCount: timelineBlocks.length,
    keyboard,
    suppressAutoPin: convSearchOpen,
    hasInitialFocusTarget: Boolean(focusRequest),
  });
  const {
    scrollRef,
    streamContentRef,
    showJumpToBottom,
    handleScroll,
    handleStreamTouchStart,
    handleStreamTouchMove,
    handleStreamTouchEnd,
  } = mobileScroll;
  clearPrependAnchorRef.current = mobileScroll.clearPrependAnchor;
  capturePrependAnchorRef.current = mobileScroll.capturePrependAnchor;

  const scrollToItemKey = useCallback(
    (targetKey: string, opts?: { flash?: boolean }) => {
      if (!targetKey) return;
      const shouldFlash = opts?.flash !== false;
      mobileScroll.scrollToItemKey(targetKey, {
        onBeforeScroll: () => {
          setExpandedKeys((prev) => {
            if (prev.has(targetKey)) return prev;
            const next = new Set(prev);
            next.add(targetKey);
            return next;
          });
          if (shouldFlash) {
            setHighlightedKey(targetKey);
          }
        },
      });
      if (shouldFlash) {
        window.setTimeout(() => {
          setHighlightedKey((cur) => (cur === targetKey ? null : cur));
        }, 1800);
      }
    },
    [mobileScroll],
  );

  const closeConvSearch = useCallback(() => {
    searchGenRef.current += 1;
    setConvSearchOpen(false);
    setConvSearchQuery('');
    setDebouncedSearchQuery('');
    setSearchScanning(false);
    setActiveSearchHitKey(null);
    if (typeof document !== 'undefined' && document.activeElement === searchInputRef.current) {
      searchInputRef.current?.blur();
    }
  }, []);

  const openConvSearch = useCallback(() => {
    setActionMenu(null);
    setInlineRemark(null);
    setConvSearchOpen(true);
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
  }, []);

  // Debounce conversation search input (clear immediately on empty / close)
  useEffect(() => {
    if (!convSearchOpen) {
      setDebouncedSearchQuery('');
      return;
    }
    const trimmed = convSearchQuery.trim();
    if (!trimmed) {
      setDebouncedSearchQuery('');
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearchQuery(trimmed);
    }, CONV_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [convSearchOpen, convSearchQuery]);

  const convSearchResult = useMemo(
    () =>
      convSearchOpen && debouncedSearchQuery
        ? searchConversationMessages(debouncedSearchQuery, timelineBlocks)
        : { query: '', terms: [], hits: [] },
    [convSearchOpen, debouncedSearchQuery, timelineBlocks],
  );
  const convSearchHits = convSearchResult.hits;
  const searchHighlightTerms = convSearchOpen && convSearchResult.terms.length > 0
    ? convSearchResult.terms
    : undefined;
  searchActiveRef.current = Boolean(convSearchOpen && debouncedSearchQuery);

  const activeSearchIndex = useMemo(() => {
    if (!activeSearchHitKey || !convSearchHits.length) return -1;
    return convSearchHits.findIndex((h) => h.itemKey === activeSearchHitKey);
  }, [activeSearchHitKey, convSearchHits]);

  // Progressively scan unloaded earlier history pages (`--before`) with cancellation on query/close/switch
  useEffect(() => {
    const gen = ++searchGenRef.current;
    if (!convSearchOpen || !debouncedSearchQuery || !projectSlug) {
      setSearchScanning(false);
      return;
    }
    if (!chat.getSnapshot().hasEarlier) {
      setSearchScanning(false);
      return;
    }

    let cancelled = false;
    setSearchScanning(true);

    void (async () => {
      let pages = 0;
      try {
        while (!cancelled && searchGenRef.current === gen && pages < MAX_SEARCH_HISTORY_PAGES) {
          const snap = chat.getSnapshot();
          if (!snap.hasEarlier) break;
          if (snap.loadingEarlier) {
            await new Promise<void>((resolve) => window.setTimeout(resolve, 40));
            continue;
          }
          capturePrependAnchorRef.current(snap.earlierCount);
          const ok = await chat.loadEarlier();
          pages += 1;
          if (!ok) break;
        }
      } finally {
        if (!cancelled && searchGenRef.current === gen) {
          setSearchScanning(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      searchGenRef.current += 1;
    };
  }, [convSearchOpen, debouncedSearchQuery, projectSlug, chat]);

  // Keep focused hit pinned when earlier history loads; auto-jump to newest hit on fresh query
  useEffect(() => {
    if (!convSearchOpen || !debouncedSearchQuery) {
      setActiveSearchHitKey(null);
      return;
    }
    if (!convSearchHits.length) {
      setActiveSearchHitKey(null);
      return;
    }
    if (activeSearchHitKey && convSearchHits.some((h) => h.itemKey === activeSearchHitKey)) {
      return;
    }
    const target = convSearchHits[convSearchHits.length - 1];
    setActiveSearchHitKey(target.itemKey);
    scrollToItemKey(target.itemKey, { flash: false });
  }, [convSearchOpen, debouncedSearchQuery, convSearchHits, activeSearchHitKey, scrollToItemKey]);

  const stepSearchMatch = useCallback(
    (delta: 1 | -1) => {
      if (!convSearchHits.length) return;
      const base = activeSearchIndex >= 0 ? activeSearchIndex : convSearchHits.length - 1;
      const nextIdx = (((base + delta) % convSearchHits.length) + convSearchHits.length) % convSearchHits.length;
      const nextHit = convSearchHits[nextIdx];
      if (!nextHit) return;
      setActiveSearchHitKey(nextHit.itemKey);
      scrollToItemKey(nextHit.itemKey, { flash: false });
    },
    [convSearchHits, activeSearchIndex, scrollToItemKey],
  );

  // Left-edge swipe back prioritizes closing conversation search before popping back to Inbox
  useEffect(() => {
    if (!convSearchOpen) return;
    const rootEl = convRootRef.current;
    if (!rootEl) return;

    const tracker = new VelocityTracker(100);
    let startX = 0;
    let startY = 0;
    let width = 390;
    let tracking = false;
    let lastDx = 0;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || hasActiveTextSelection()) {
        tracking = false;
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;
      const rect = rootEl.getBoundingClientRect();
      const relX = touch.clientX - rect.left;
      if (relX > EDGE_SWIPE_ZONE_PX) {
        tracking = false;
        return;
      }
      startX = touch.clientX;
      startY = touch.clientY;
      width = rect.width || window.innerWidth || 390;
      lastDx = 0;
      tracker.reset(startX, startY, e.timeStamp || Date.now());
      tracking = true;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > GESTURE_LOCK_SLOP_PX) {
        tracking = false;
        return;
      }
      lastDx = Math.max(0, dx);
      tracker.add(touch.clientX, touch.clientY, e.timeStamp || Date.now());
    };

    const onTouchEnd = () => {
      if (!tracking) return;
      tracking = false;
      const { vx } = tracker.velocity();
      if (shouldCommitEdgePop(lastDx, width, vx)) {
        closeConvSearch();
      }
    };

    const onTouchCancel = () => {
      tracking = false;
    };

    rootEl.addEventListener('touchstart', onTouchStart, { passive: true });
    rootEl.addEventListener('touchmove', onTouchMove, { passive: true });
    rootEl.addEventListener('touchend', onTouchEnd, { passive: true });
    rootEl.addEventListener('touchcancel', onTouchCancel, { passive: true });
    return () => {
      rootEl.removeEventListener('touchstart', onTouchStart);
      rootEl.removeEventListener('touchmove', onTouchMove);
      rootEl.removeEventListener('touchend', onTouchEnd);
      rootEl.removeEventListener('touchcancel', onTouchCancel);
    };
  }, [convSearchOpen, closeConvSearch]);

  // Handle triage / deep-link focus request -> scroll straight to & highlight Question Card (or open Thread)
  useEffect(() => {
    if (!focusRequest || focusRequest.nonce === handledFocusNonceRef.current) return;

    const targetTaskId = focusRequest.taskId;
    const targetQuestionKey = focusRequest.questionKey;

    if (focusRequest.openThreadSheet) {
      handledFocusNonceRef.current = focusRequest.nonce;
      setWorkbenchTab('threads');
      setWorkbenchTarget(
        targetTaskId ? { kind: 'thread', taskId: targetTaskId, nonce: focusRequest.nonce } : null,
      );
      setWorkbenchOpen(true);
      return;
    }

    if (!timelineBlocks.length && loadingInitial) return;

    let matchedQuestionKey = targetQuestionKey || '';
    if (!matchedQuestionKey && targetTaskId) {
      for (let i = timelineBlocks.length - 1; i >= 0; i--) {
        const blk = timelineBlocks[i];
        if (blk.kind !== 'turn') continue;
        for (const act of blk.activities) {
          if (
            act.kind === 'question' &&
            (act.task === targetTaskId || act.task.endsWith(`/${targetTaskId}`))
          ) {
            matchedQuestionKey = act.key;
            break;
          }
        }
        if (matchedQuestionKey) break;
      }
    }

    if (matchedQuestionKey) {
      handledFocusNonceRef.current = focusRequest.nonce;
      scrollToItemKey(matchedQuestionKey);
    } else if (targetTaskId && timelineBlocks.length > 0) {
      handledFocusNonceRef.current = focusRequest.nonce;
      scrollToItemKey(`thread:${targetTaskId}`);
    }
  }, [focusRequest, timelineBlocks, loadingInitial, scrollToItemKey]);

  // Selection-based quote detection (`selectionchange` — covers PM replies, User bubbles, & Question cards, and auto-clears on collapse)
  const turns = useMemo(() => buildConversationTurns(timelineBlocks), [timelineBlocks]);
  const rawMarkdownByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const blk of timelineBlocks) {
      if (blk.kind === 'user' && blk.text) {
        map.set(blk.key, blk.text);
      }
    }
    for (const tr of turns) {
      if (tr.reply) map.set(tr.reply.key, tr.reply.text);
      for (const act of tr.activities) {
        if (act.kind === 'question') {
          const qText = (act.text || act.title || '').trim();
          if (qText) map.set(act.key, qText);
        }
      }
    }
    return map;
  }, [timelineBlocks, turns]);
  const rawMarkdownByKeyRef = useRef(rawMarkdownByKey);
  rawMarkdownByKeyRef.current = rawMarkdownByKey;

  const handleSelectionActive = useCallback(() => {
    cancelGestureOnSelectionRef.current?.();
    setActionMenu((prev) => (prev ? null : prev));
  }, []);

  const {
    selectionQuote,
    getLatestSelection,
    beginBarInteraction,
    consumeSelection,
    dismissSelection,
  } = useMobileTextSelection({
    containerRef: scrollRef,
    rawMarkdownByKey,
    disabled: Boolean(inlineRemark),
    onSelectionActive: handleSelectionActive,
  });

  useEffect(() => {
    dismissSelection();
  }, [pm?.name, dismissSelection]);

  // Register Android / system back handler in strict LIFO order:
  // inlineRemark -> actionMenu -> selectionQuote -> terminalOpen -> workbenchSheet -> convSearchOpen
  useEffect(() => {
    if (!onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      if (inlineRemark) {
        setInlineRemark(null);
        return true;
      }
      if (actionMenu) {
        setActionMenu(null);
        return true;
      }
      if (selectionQuote) {
        dismissSelection();
        return true;
      }
      if (terminalOpen) {
        setTerminalOpen(false);
        return true;
      }
      if (workbenchOpen) {
        if (workbenchBackHandlerRef.current?.()) {
          return true;
        }
        setWorkbenchOpen(false);
        return true;
      }
      if (convSearchOpen) {
        closeConvSearch();
        return true;
      }
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [
    onRegisterBackHandler,
    inlineRemark,
    actionMenu,
    selectionQuote,
    dismissSelection,
    terminalOpen,
    workbenchOpen,
    convSearchOpen,
    closeConvSearch,
  ]);

  const openInlineRemark = useCallback(
    (input: {
      eventKey: string;
      author: string;
      time: string;
      rawMarkdown: string;
      text: string;
      scope: 'message' | 'paragraph' | 'selection';
    }) => {
      const range =
        input.scope === 'message'
          ? undefined
          : locateQuoteRange(input.rawMarkdown, input.text);
      const built = normalizeQuote(
        {
          id: `${input.eventKey}#${input.scope}#${Date.now().toString(36)}`,
          sourceEventKey: input.eventKey,
          author: input.author,
          time: input.time,
          fullText: input.text,
          scope: input.scope,
          scopeLabel: formatQuoteScopeLabel(input.scope, range, lang),
          range,
        },
        lang,
      );
      if (built) {
        setActionMenu(null);
        dismissSelection();
        setInlineRemark({
          quote: built,
          anchorKey: inlineRemarkAnchorKey(built),
        });
      }
    },
    [lang, dismissSelection],
  );

  const handleOpenMessageMenu = useCallback(
    (payload: MessageActionMenuState) => {
      if (hasActiveTextSelection()) return;
      clearNativeTextSelection();
      setCopiedFeedback(false);
      dismissSelection();
      setInlineRemark(null);
      setActionMenu(payload);
    },
    [dismissSelection],
  );

  const openInlineRemarkRef = useRef(openInlineRemark);
  openInlineRemarkRef.current = openInlineRemark;
  const handleOpenMessageMenuRef = useRef(handleOpenMessageMenu);
  handleOpenMessageMenuRef.current = handleOpenMessageMenu;

  const hasActivePm = Boolean(pm && effectivePm);

  // Single delegated passive touch handler on the conversation scroll container
  // (0 per-message listeners, 0 non-passive touchmove listeners -> locked 60/120fps vertical scrolling)
  useEffect(() => {
    if (!hasActivePm) return;
    const scroller = scrollRef.current;
    if (!scroller) return;

    let startScrollTop = 0;
    let startX = 0;
    let startY = 0;
    let phase: 'idle' | 'pending' | 'swiping' | 'ignored' = 'idle';
    let armed = false;
    let longPressTimer: number | null = null;
    let resetTimer: number | null = null;
    let suppressClickUntil = 0;
    let activeRowEl: HTMLElement | null = null;
    let activeContentEl: HTMLElement | null = null;
    let activeIndicatorEl: HTMLElement | null = null;
    let snappingContentEl: HTMLElement | null = null;
    let snappingIndicatorEl: HTMLElement | null = null;
    let activeMeta: { eventKey: string; author: string; time: string; rawMarkdown: string } | null = null;

    const clearLongPress = () => {
      if (longPressTimer !== null) {
        window.clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const flushSnapStyles = () => {
      if (snappingContentEl) {
        snappingContentEl.style.transition = '';
        snappingContentEl.style.transform = '';
        snappingContentEl.style.willChange = '';
        snappingContentEl = null;
      }
      if (snappingIndicatorEl) {
        snappingIndicatorEl.style.transition = '';
        snappingIndicatorEl = null;
      }
    };

    const clearResetTimer = (flushPrevious = false) => {
      if (resetTimer !== null) {
        window.clearTimeout(resetTimer);
        resetTimer = null;
      }
      if (flushPrevious) {
        flushSnapStyles();
      }
    };

    const snapBack = (contentEl: HTMLElement, indicatorEl: HTMLElement) => {
      const sameRow = snappingContentEl === contentEl;
      clearResetTimer(!sameRow);
      snappingContentEl = contentEl;
      snappingIndicatorEl = indicatorEl;
      const reduced = prefersReducedMotion();
      contentEl.style.transition = reduced ? 'none' : `transform 240ms ${IOS_BOUNCE_EASE}`;
      contentEl.style.transform = 'translate3d(0, 0, 0)';
      indicatorEl.dataset.armed = 'false';
      indicatorEl.style.transition = reduced
        ? 'none'
        : 'opacity 160ms ease, transform 200ms ease, background-color 140ms ease, color 140ms ease';
      indicatorEl.style.opacity = '0';
      indicatorEl.style.transform = 'translate3d(-4px, -50%, 0) scale(0.68)';

      if (reduced) {
        flushSnapStyles();
      } else {
        resetTimer = window.setTimeout(() => {
          resetTimer = null;
          flushSnapStyles();
        }, 260);
      }
    };

    const finishTouch = (cancelled: boolean) => {
      clearLongPress();
      const wasSwiping = phase === 'swiping';
      const shouldFire = wasSwiping && !cancelled && armed;
      const rowEl = activeRowEl;
      const contentEl = activeContentEl;
      const indicatorEl = activeIndicatorEl;
      const meta = activeMeta;

      phase = 'idle';
      armed = false;
      activeRowEl = null;
      activeContentEl = null;
      activeIndicatorEl = null;
      activeMeta = null;

      if (rowEl) {
        delete rowEl.dataset.swipingQuote;
      }

      if (wasSwiping && contentEl && indicatorEl) {
        suppressClickUntil = Date.now() + 260;
        snapBack(contentEl, indicatorEl);
        if (shouldFire && meta) {
          openInlineRemarkRef.current({
            eventKey: meta.eventKey,
            author: meta.author,
            time: meta.time,
            rawMarkdown: meta.rawMarkdown,
            text: meta.rawMarkdown,
            scope: 'message',
          });
        }
      }
    };

    const cancelActiveGesture = () => {
      clearLongPress();
      suppressClickUntil = 0;
      if (phase === 'swiping') {
        finishTouch(true);
        phase = 'ignored';
      } else if (phase === 'pending') {
        phase = 'ignored';
      }
    };

    cancelGestureOnSelectionRef.current = cancelActiveGesture;

    const onDocSelectionChange = () => {
      if (hasActiveTextSelection()) {
        cancelActiveGesture();
        setActionMenu((prev) => (prev ? null : prev));
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      clearLongPress();
      // Never hijack touch when a native iOS text selection is active (protects blue selection handles!)
      if (e.touches.length !== 1 || hasActiveTextSelection()) {
        phase = 'ignored';
        activeRowEl = null;
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;

      const targetEl =
        e.target instanceof HTMLElement ? e.target : (e.target as Node | null)?.parentElement ?? null;
      const rowEl = targetEl?.closest<HTMLElement>('[data-swipe-msg-key]') ?? null;
      if (!rowEl || !scroller.contains(rowEl)) {
        phase = 'ignored';
        activeRowEl = null;
        return;
      }

      const eventKey = rowEl.dataset.swipeMsgKey || '';
      const rawMarkdown = (rawMarkdownByKeyRef.current.get(eventKey) || '').replace(/\r\n?/g, '\n').trim();
      if (!eventKey || !rawMarkdown) {
        phase = 'ignored';
        activeRowEl = null;
        return;
      }

      const contentEl = rowEl.querySelector<HTMLElement>('.m-swipe-msg-content');
      const indicatorEl = rowEl.querySelector<HTMLElement>('.m-swipe-msg-indicator');
      if (!contentEl || !indicatorEl) {
        phase = 'ignored';
        activeRowEl = null;
        return;
      }

      startScrollTop = scroller.scrollTop;
      startX = touch.clientX;
      startY = touch.clientY;
      armed = false;

      // Reserve left-edge zone strictly for Interactive Edge-Swipe Back
      if (startX <= EDGE_SWIPE_ZONE_PX) {
        phase = 'ignored';
        activeRowEl = null;
        return;
      }

      const author = rowEl.dataset.swipeMsgAuthor || 'PM';
      const time = rowEl.dataset.swipeMsgTime || '';
      activeRowEl = rowEl;
      activeContentEl = contentEl;
      activeIndicatorEl = indicatorEl;
      activeMeta = { eventKey, author, time, rawMarkdown };

      // Clear gesture separation on iOS:
      // - Selectable message prose (`.selectable-text`) belongs 100% to native iOS long-press
      //   word selection + blue drag handles (NEVER hijack with a JS long-press modal!).
      // - Non-prose card chrome (outside `.selectable-text` and interactive buttons) may open
      //   the restrained message menu on long-press, still yielding immediately on any selection.
      if (
        !isInteractiveTouchTarget(e.target) &&
        !isTextInputTarget(e.target) &&
        !isSelectableProseTarget(e.target)
      ) {
        const paraEl = targetEl?.closest('p, li, blockquote, pre, h1, h2, h3, h4');
        const paraText = (paraEl?.textContent || '').replace(/\r\n?/g, '\n').trim();
        const capturedStartX = startX;
        const capturedStartY = startY;
        const capturedMeta = activeMeta;

        longPressTimer = window.setTimeout(() => {
          longPressTimer = null;
          if (hasActiveTextSelection()) {
            return;
          }
          const paras = splitMarkdownParagraphs(capturedMeta.rawMarkdown).filter((p) => p.quotable);
          const hasDistinctParagraph = Boolean(
            paras.length >= 2 && paraText && paraText.length < capturedMeta.rawMarkdown.length * 0.92,
          );
          suppressClickUntil = Date.now() + 320;
          triggerHaptic(12);
          handleOpenMessageMenuRef.current({
            eventKey: capturedMeta.eventKey,
            author: capturedMeta.author,
            time: capturedMeta.time,
            rawMarkdown: capturedMeta.rawMarkdown,
            paragraphText: hasDistinctParagraph ? paraText : capturedMeta.rawMarkdown,
            hasDistinctParagraph,
            clientX: capturedStartX,
            clientY: capturedStartY,
          });
        }, LONG_PRESS_DELAY_MS);
      }

      // Never hijack horizontal scrolling inside `<pre>`, `<table>`, or horizontal strips
      if (
        isTextInputTarget(e.target) ||
        isInteractiveTouchTarget(e.target) ||
        hasScrollableHorizontalAncestor(e.target, rowEl, 'message-swipe')
      ) {
        phase = 'ignored';
        return;
      }

      phase = 'pending';
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length !== 1 || hasActiveTextSelection()) {
        cancelActiveGesture();
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;

      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);

      if (absX > LONG_PRESS_SLOP_PX || absY > LONG_PRESS_SLOP_PX) {
        clearLongPress();
      }

      if (phase === 'idle' || phase === 'ignored' || !activeRowEl || !activeContentEl || !activeIndicatorEl) {
        return;
      }

      if (phase === 'pending') {
        if (absX < GESTURE_LOCK_SLOP_PX && absY < GESTURE_LOCK_SLOP_PX) return;
        if (dx > 0 && dx > absY * 1.35) {
          phase = 'swiping';
          clearLongPress();
          clearResetTimer(snappingContentEl !== activeContentEl);
          activeContentEl.style.willChange = 'transform';
          activeRowEl.dataset.swipingQuote = 'true';
        } else {
          phase = 'ignored';
          return;
        }
      }

      if (phase === 'swiping') {
        const clampedDx = Math.max(0, dx);
        const visualOffset = rubberBand(
          clampedDx,
          SWIPE_QUOTE_MAX_OFFSET_PX,
          SWIPE_QUOTE_LINEAR_KNEE_PX,
        );
        const progress = Math.min(1, clampedDx / SWIPE_QUOTE_THRESHOLD_PX);
        const nowArmed = clampedDx >= SWIPE_QUOTE_THRESHOLD_PX;
        if (nowArmed && !armed) {
          armed = true;
          triggerHaptic(10);
        } else if (!nowArmed && armed) {
          armed = false;
        }

        activeContentEl.style.transition = 'none';
        activeContentEl.style.transform = `translate3d(${visualOffset.toFixed(1)}px, 0, 0)`;

        activeIndicatorEl.dataset.armed = nowArmed ? 'true' : 'false';
        activeIndicatorEl.style.transition = 'background-color 140ms ease, color 140ms ease';
        activeIndicatorEl.style.opacity = String(Math.min(1, progress * 1.15).toFixed(3));
        const iconScale = nowArmed ? 1.08 : 0.68 + 0.32 * progress;
        const iconX = Math.max(-4, Math.min(10, visualOffset * 0.25 - 2));
        activeIndicatorEl.style.transform = `translate3d(${iconX.toFixed(1)}px, -50%, 0) scale(${iconScale.toFixed(3)})`;
      }
    };

    const onTouchEnd = () => finishTouch(false);
    const onTouchCancel = () => finishTouch(true);
    const onScrollCancel = () => {
      if (Math.abs(scroller.scrollTop - startScrollTop) > GESTURE_LOCK_SLOP_PX) cancelActiveGesture();
    };
    const onClickCapture = (e: MouseEvent) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onContextMenu = (e: MouseEvent) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
      }
    };

    scroller.addEventListener('touchstart', onTouchStart, { passive: true });
    scroller.addEventListener('touchmove', onTouchMove, { passive: true });
    scroller.addEventListener('touchend', onTouchEnd, { passive: true });
    scroller.addEventListener('touchcancel', onTouchCancel, { passive: true });
    scroller.addEventListener('scroll', onScrollCancel, { passive: true });
    scroller.addEventListener('click', onClickCapture, true);
    scroller.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('selectionchange', onDocSelectionChange);

    return () => {
      cancelGestureOnSelectionRef.current = null;
      clearLongPress();
      clearResetTimer(true);
      if (activeRowEl) delete activeRowEl.dataset.swipingQuote;
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchmove', onTouchMove);
      scroller.removeEventListener('touchend', onTouchEnd);
      scroller.removeEventListener('touchcancel', onTouchCancel);
      scroller.removeEventListener('scroll', onScrollCancel);
      scroller.removeEventListener('click', onClickCapture, true);
      scroller.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('selectionchange', onDocSelectionChange);
    };
  }, [hasActivePm]);

  const handleConfirmSelectionQuote = useCallback(() => {
    const snap = consumeSelection();
    if (!snap) return;
    openInlineRemark({
      eventKey: snap.eventKey,
      author: snap.author,
      time: snap.time,
      rawMarkdown: snap.rawMarkdown,
      text: snap.text,
      scope: 'selection',
    });
  }, [consumeSelection, openInlineRemark]);

  const handleCopyText = useCallback(async (textToCopy: string, closeAfter: () => void) => {
    const ok = await copyTextToClipboard(textToCopy);
    if (!ok) {
      closeAfter();
      return;
    }
    setCopiedFeedback(true);
    window.setTimeout(() => {
      setCopiedFeedback(false);
      closeAfter();
    }, 650);
  }, []);

  const handleCopySelectionQuote = useCallback(() => {
    const snap = getLatestSelection();
    if (!snap) return;
    void handleCopyText(snap.text, () => {
      dismissSelection();
    });
  }, [getLatestSelection, handleCopyText, dismissSelection]);

  const handleQuickCopyMessage = useCallback(async (msgKey: string, textToCopy: string) => {
    const clean = String(textToCopy ?? '').trim();
    if (!clean) return;
    const ok = await copyTextToClipboard(clean);
    if (!ok) return;
    setCopiedMsgKey(msgKey);
    window.setTimeout(() => {
      setCopiedMsgKey((cur) => (cur === msgKey ? null : cur));
    }, 1200);
  }, []);

  // Bell count & cycling
  const resolvedTaskSet = useMemo(
    () => resolvedTasksFromBlocks(timelineBlocks),
    [timelineBlocks],
  );

  const optimisticAnsweredSet = useMemo(() => {
    const base = answeredTasks(timelineBlocks, currentPending, projectTasks);
    for (const blk of timelineBlocks) {
      if (blk.kind !== 'turn') continue;
      for (const act of blk.activities) {
        if (act.kind === 'question' && optimisticChosenByKey[act.key] !== undefined) {
          base.add(act.task);
        }
      }
    }
    return base;
  }, [timelineBlocks, currentPending, projectTasks, optimisticChosenByKey]);

  const bellBadgeCount = useMemo(() => {
    const settled = new Set<string>(optimisticAnsweredSet);
    for (const id of resolvedTaskSet) settled.add(id);
    for (const tk of projectTasks) {
      if (typeof tk.review_of === 'string' && tk.review_of && resolvedTaskSet.has(tk.review_of)) {
        settled.add(tk.id);
      }
    }
    return bellCount(effectivePm, projectTasks, settled, currentPending);
  }, [effectivePm, projectTasks, optimisticAnsweredSet, resolvedTaskSet, currentPending]);

  const handleBellTap = useCallback(() => {
    if (!effectivePm) return;
    const stops = bellStops(timelineBlocks, projectTasks, effectivePm, currentPending).filter(
      (s) => optimisticChosenByKey[s.key] === undefined,
    );
    if (!stops.length) return;
    const stepped = bellNext(stops, bellCursor);
    setBellCursor(stepped.cursor);
    if (!stepped.stop) return;
    scrollToItemKey(stepped.stop.key);
    if (stepped.stop.kind === 'thread') {
      setWorkbenchTab('threads');
      setWorkbenchTarget({ kind: 'thread', taskId: stepped.stop.task, nonce: Date.now() });
      setWorkbenchOpen(true);
    }
  }, [
    effectivePm,
    timelineBlocks,
    projectTasks,
    currentPending,
    optimisticChosenByKey,
    bellCursor,
    scrollToItemKey,
  ]);

  // Outgoing message delivery (`pmExec project send` + `hcSend` fallback)
  const deliverOutgoing = useCallback(
    async (opts: {
      onPending?: () => void;
      existingId?: string | number;
      excludedEchoes?: ReadonlySet<string>;
      clientMsgId: string;
      rawText: string;
      quotes?: QuoteItem[];
      pendingQuotes?: PendingQuoteEntry[];
      localAttachments?: Array<{ path: string } | string>;
      alreadyFormattedWire?: string;
      attachmentsUploaded?: boolean;
      answeringTitle?: string;
      questionKey?: string;
    }): Promise<boolean> => {
      if (!pm) return false;
      const now = Date.now();
      const rawTargetTerm = qualifyMobileTerminalAddress(
        pm.machine,
        pmTerm?.address || pmTarget.terminal?.address || pm.terminal || pm.pane,
      );
      const pendingEntries: PendingQuoteEntry[] = opts.pendingQuotes?.length
        ? opts.pendingQuotes
        : (opts.quotes ?? []).map((q) => ({ quote: q, reply: '' }));
      const hasPerQuoteReply = pendingEntries.some((entry) => entry.reply.trim().length > 0);

      const initialFiles = (opts.localAttachments ?? []).map((a) =>
        typeof a === 'string' ? a : a.path,
      );
      const initialWire =
        opts.alreadyFormattedWire ??
        (hasPerQuoteReply
          ? buildMultiQuoteOutgoingMessage(opts.rawText, pendingEntries, initialFiles, {
              lang,
              to: opts.answeringTitle,
            })
          : buildOutgoingMessage(opts.rawText, opts.quotes ?? [], initialFiles, {
              lang,
              to: opts.answeringTitle,
            }));

      const alreadyUploaded = Boolean(
        opts.attachmentsUploaded ||
          !pm.machine ||
          initialFiles.length === 0 ||
          !tauriBridge.isTauri() ||
          tauriBridge.isRemoteModeActive(),
      );

      const optimisticEntry: PendingMessage = {
        id: opts.existingId ?? opts.clientMsgId,
        clientMsgId: opts.clientMsgId,
        msgId: opts.clientMsgId,
        excludedEchoes: snapshotLegacyEchoes(combinedEvents, opts.excludedEchoes),
        text: initialWire,
        quotes: hasPerQuoteReply ? undefined : opts.quotes,
        files: initialFiles,
        attachmentsUploaded: alreadyUploaded,
        status: 'sending',
        inFlight: true,
        inFlightAt: now,
        sentAt: now,
        questionKey: opts.questionKey,
      };

      beginSend(optimisticEntry);
      const updatePendingEntry = (patch: Partial<PendingMessage>) => patchSend(opts.clientMsgId, patch);

      try {
        opts.onPending?.();
        app.projectChats.assertCurrentHost();
        let finalPaths = initialFiles;
        const uploadedMapping: Array<[string, string]> = [];
        if (
          pm.machine &&
          initialFiles.length > 0 &&
          !alreadyUploaded &&
          tauriBridge.isTauri() &&
          !tauriBridge.isRemoteModeActive()
        ) {
          if (!rawTargetTerm) {
            const errMsg = t(lang, 'pmOfflineFailed');
            updatePendingEntry({
              status: 'failed',
              queued: false,
              inFlight: false,
              inFlightAt: undefined,
              failed: errMsg,
              error: errMsg,
              failedAt: Date.now(),
            });
            return false;
          }
          const remoteTarget = qualifyMobileTerminalAddress(pm.machine, rawTargetTerm);
          const uploaded: string[] = [];
          for (const localPath of initialFiles) {
            const cacheKey = `${remoteTarget}::${localPath}`;
            const cached = remoteUploadCacheRef.current.get(cacheKey);
            if (cached) {
              uploaded.push(cached);
              uploadedMapping.push([localPath, cached]);
              continue;
            }
            chat.assertCurrentHost();
            const putRes = await tauriBridge.hcPut(remoteTarget, localPath);
            app.projectChats.assertCurrentHost();
            const rPath = String(putRes?.path || localPath);
            remoteUploadCacheRef.current.set(cacheKey, rPath);
            uploaded.push(rPath);
            uploadedMapping.push([localPath, rPath]);
          }
          finalPaths = uploaded;
          updatePendingEntry({ files: uploaded, attachmentsUploaded: true });
        }

        let finalWire: string;
        if (opts.alreadyFormattedWire !== undefined) {
          finalWire = opts.alreadyFormattedWire;
          for (const [localPath, remotePath] of uploadedMapping) {
            if (localPath && remotePath && localPath !== remotePath) {
              finalWire = finalWire.split(localPath).join(remotePath);
            }
          }
        } else {
          finalWire = hasPerQuoteReply
            ? buildMultiQuoteOutgoingMessage(opts.rawText, pendingEntries, finalPaths, {
                lang,
                to: opts.answeringTitle,
              })
            : buildOutgoingMessage(opts.rawText, opts.quotes ?? [], finalPaths, {
                lang,
                to: opts.answeringTitle,
              });
        }
        if (finalWire !== initialWire) {
          updatePendingEntry({ text: finalWire });
        }

        if (projectSlug) {
          const remoteQuestionKey =
            pm.machine && opts.questionKey
              ? opts.questionKey.replace(
                  new RegExp(
                    `^(ask:)?${pm.machine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`,
                  ),
                  '$1',
                )
              : opts.questionKey;

          chat.assertCurrentHost();
          let sendRes = await tauriBridge.pmExec(
            [
              'project',
              'send',
              projectSlug,
              '--msg-id',
              opts.clientMsgId,
              ...(remoteQuestionKey ? ['--question', remoteQuestionKey] : []),
              `--text=${finalWire}`,
            ],
            pm.machine ?? null,
            pm.repo || null,
          );

          app.projectChats.assertCurrentHost();
          if (sendRes.code !== 0 && /unrecognized arguments.*--msg-id/i.test(sendRes.stderr)) {
            chat.assertCurrentHost();
            sendRes = await tauriBridge.pmExec(
              ['project', 'send', projectSlug, '--client-msg-id', opts.clientMsgId, '--', finalWire],
              pm.machine ?? null,
              pm.repo || null,
            );
            app.projectChats.assertCurrentHost();
          }

          if (sendRes.code === 0) {
            updatePendingEntry(pmSendAck(opts.clientMsgId, rawTargetTerm, sendRes.stdout));
            void fetchEventsWindow();
            return true;
          }

          if (pmEndpointGone(sendRes.stderr) || pmEndpointGone(sendRes.stdout)) {
            throw new Error(t(lang, 'pmEndpointGone'));
          }
          if (/offline/i.test(sendRes.stderr || sendRes.stdout) && !rawTargetTerm) {
            const errMsg = t(lang, 'pmOfflineFailed');
            updatePendingEntry({
              status: 'failed',
              queued: false,
              inFlight: false,
              inFlightAt: undefined,
              failed: errMsg,
              error: errMsg,
              failedAt: Date.now(),
            });
            return false;
          }
        }

        if (rawTargetTerm) {
          chat.assertCurrentHost();
          const hcRes = await tauriBridge.hcSend(rawTargetTerm, finalWire);
          app.projectChats.assertCurrentHost();
          if (hcRes.code === 0) {
            updatePendingEntry(pmSendAck(opts.clientMsgId, rawTargetTerm));
            void fetchEventsWindow();
            void app.refreshTerminals();
            return true;
          }
          const errMsg = pmEndpointGone(hcRes.stderr) || pmEndpointGone(hcRes.stdout)
            ? t(lang, 'pmEndpointGone') : formatHcErrorMessage(hcRes, t(lang, 'unsureSend'));
          updatePendingEntry({
            status: 'failed',
            queued: false,
            inFlight: false,
            inFlightAt: undefined,
            failed: errMsg,
            error: errMsg,
            failedAt: Date.now(),
          });
          return false;
        }

        const offlineErr = t(lang, 'pmOfflineFailed');
        updatePendingEntry({
          status: 'failed',
          queued: false,
          inFlight: false,
          inFlightAt: undefined,
          failed: offlineErr,
          error: offlineErr,
          failedAt: Date.now(),
        });
        return false;
      } catch (err) {
        const errMsg = pmEndpointGone(err) ? t(lang, 'pmEndpointGone') : formatHcErrorMessage(err, t(lang, 'unsureSend'));
        updatePendingEntry({
          status: 'failed',
          queued: false,
          inFlight: false,
          inFlightAt: undefined,
          failed: errMsg,
          error: errMsg,
          failedAt: Date.now(),
        });
        return false;
      }
    },
    [
      pm,
      beginSend,
      chat,
      patchSend,
      combinedEvents,
      pmTerm?.address,
      pmTarget.terminal?.address,
      lang,
      projectSlug,
      fetchEventsWindow,
      app,
    ],
  );

  const handleComposerSubmit = useCallback(
    async (payload: MobileComposerSubmitPayload, onPending: () => void): Promise<boolean> => {
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      return deliverOutgoing({
        clientMsgId: msgId,
        onPending,
        rawText: payload.text,
        quotes: payload.quotes,
        pendingQuotes: payload.pendingQuotes,
        localAttachments: payload.attachments,
        answeringTitle: payload.answeringQuestion?.title,
        questionKey: payload.answeringQuestion?.key,
      });
    },
    [deliverOutgoing],
  );

  const handleQueueInlineQuote = useCallback((quote: QuoteItem, replyText: string) => {
    setComposerQuotesPush({
      entries: [{ quote, reply: replyText }],
      nonce: Date.now() + Math.random(),
    });
  }, []);

  const handleAnswerQuestionOption = useCallback(
    (q: QuestionCardPart, option: string, optIdx: number) => {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(10);
        } catch {
          /* ignore */
        }
      }
      setOptimisticChosenByKey((prev) => ({ ...prev, [q.key]: optIdx }));
      const msgId = makeClientMsgId(Date.now(), msgSeqRef.current++);
      const wire = answerText(q.title, option);
      void deliverOutgoing({
        clientMsgId: msgId,
        rawText: wire,
        alreadyFormattedWire: wire,
        questionKey: q.key,
      });
    },
    [deliverOutgoing],
  );

  const handleRetryPending = useCallback(
    (userBlock: UserMessageBlock) => {
      if (!pm) return;
      const found = currentPending.find((p) => `pending:${p.id}` === userBlock.key);
      if (found?.inFlight) return;
      if (found && settlePending([found], combinedEvents, { clockOffsetMs }).length === 0) {
        dismissSend(userBlock.key);
        return;
      }
      const msgId =
        found?.clientMsgId || userBlock.msgId || makeClientMsgId(Date.now(), msgSeqRef.current++);
      void deliverOutgoing({
        existingId: found?.id ?? msgId,
        excludedEchoes: found?.excludedEchoes,
        clientMsgId: msgId,
        rawText: userBlock.text,
        quotes: userBlock.quotes,
        localAttachments: found?.files ?? userBlock.files,
        alreadyFormattedWire: found?.text || userBlock.rawText,
        attachmentsUploaded: found?.attachmentsUploaded ?? false,
        questionKey: found?.questionKey || userBlock.answers,
      });
    },
    [pm, currentPending, combinedEvents, clockOffsetMs, dismissSend, deliverOutgoing],
  );

  const openThreadInSheet = useCallback((taskId: string) => {
    setWorkbenchTab('threads');
    setWorkbenchTarget({ kind: 'thread', taskId, nonce: Date.now() });
    setWorkbenchOpen(true);
  }, []);

  const openThreadsIndexSheet = useCallback(() => {
    setWorkbenchTab('threads');
    setWorkbenchTarget(null);
    setWorkbenchOpen(true);
  }, []);

  const openHelperPillTarget = useCallback(() => {
    setWorkbenchTab('threads');
    if (projectHelpers.activeCount === 1 && projectHelpers.active[0]) {
      setWorkbenchTarget({
        kind: 'helper',
        helperKey: projectHelpers.active[0].key,
        nonce: Date.now(),
      });
    } else {
      setWorkbenchTarget({
        kind: 'helpers',
        nonce: Date.now(),
      });
    }
    setWorkbenchOpen(true);
  }, [projectHelpers.active, projectHelpers.activeCount]);

  const currentPmRow = useMemo(
    () =>
      effectivePm
        ? allPmRows(mergedState, terminals).find((r) => r.key === effectivePm.name) ?? null
        : null,
    [effectivePm, mergedState, terminals],
  );

  const effectiveHeaderWaiting =
    optimisticAnsweredSet.size > 0 || resolvedTaskSet.size > 0
      ? bellBadgeCount
      : Math.max(bellBadgeCount, currentPmRow?.waiting ?? 0);

  const headerDotOpts = useMemo(
    () => ({
      waitingOverride: effectiveHeaderWaiting,
      forceWorking: isThinking,
      statusOverride: liveStatus,
    }),
    [effectiveHeaderWaiting, isThinking, liveStatus],
  );

  const headerDotState = useMemo(
    () => getMobileProjectDotState(currentPmRow, headerDotOpts),
    [currentPmRow, headerDotOpts],
  );

  const headerDotStyle = useMemo(
    () => getMobileProjectDotStyle(currentPmRow, headerDotOpts),
    [currentPmRow, headerDotOpts],
  );

  const pmStatusReady = !app.loading && app.terminalsLoaded && latestEventsReady;
  const hydratedProject = pm?.name ?? null;
  useLayoutEffect(() => {
    onStatusReadyChange?.(pmStatusReady ? hydratedProject : null);
    return () => onStatusReadyChange?.(null);
  }, [onStatusReadyChange, pmStatusReady, hydratedProject]);

  if (!pm && (app.loading || !app.projectsLoaded || (app.activeProjectKey?.includes('/') && !app.remoteLoaded))) {
    return <ConversationLoading lang={lang} />;
  }
  if (!pm || !effectivePm) {
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          backgroundColor: 'var(--m-bg)',
          color: 'var(--m-ink-2)',
        }}
      >
        <div>{t(lang, 'noProjects')}</div>
        <button
          type="button"
          onClick={onBackToProjects}
          style={{
            padding: '8px 16px',
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--m-surface-2)',
            color: 'var(--m-ink)',
            fontWeight: 600,
          }}
        >
          ‹ {t(lang, 'projects')}
        </button>
      </div>
    );
  }

  const pmDisplayTitle =
    projectDisplayName(effectivePm) ||
    effectivePm.name;

  const openThreadCount = projectTasks.filter(
    (tk) => !['merged', 'released', 'done', 'abandoned'].includes(tk.status),
  ).length;

  const visibleBlocks = timelineBlocks.filter((b) => b.kind !== 'typing');
  let lastUserIdx = -1;
  let lastPmReplyIdx = -1;
  for (let i = 0; i < visibleBlocks.length; i++) {
    const blk = visibleBlocks[i];
    if (blk.kind === 'user' && !blk.pending && !blk.key.startsWith('pending:')) lastUserIdx = i;
    else if (blk.kind === 'turn' && blk.reply) lastPmReplyIdx = i;
  }

  const renderHighlightedText = (text: string, isActive: boolean) => {
    if (!text || !searchHighlightTerms?.length) return text;
    const segs = highlightSegments(text, searchHighlightTerms);
    if (segs.length === 1 && !segs[0].match) return text;
    const markClass = isActive ? 'm-search-mark m-search-mark--active' : 'm-search-mark';
    const markAttr = isActive ? 'active' : 'match';
    return segs.map((seg, i) =>
      seg.match ? (
        <mark key={i} data-search-mark={markAttr} className={markClass}>
          {seg.text}
        </mark>
      ) : (
        <React.Fragment key={i}>{seg.text}</React.Fragment>
      ),
    );
  };

  const renderQuestionCard = (q: QuestionCardPart) => {
    const isActiveSearchHit = Boolean(convSearchOpen && activeSearchHitKey === q.key);
    const isHighlighted = highlightedKey === q.key || isActiveSearchHit || actionMenu?.eventKey === q.key;
    const qTimeStr = q.at ? clock(q.at, today) : '';
    const qRawText = (q.text || q.title || '').trim();

    return (
      <MobileSwipeableMessage
        key={q.key}
        eventKey={q.key}
        author={q.title || 'Question'}
        time={qTimeStr}
        disabled={!qRawText}
        testId={`mobile-question-swipe-${q.task}`}
      >
        <QuestionCard
          question={q}
          pm={effectivePm}
          tasks={projectTasks}
          lang={lang}
          variant="mobile"
          highlighted={isHighlighted}
          optimisticChosen={optimisticChosenByKey[q.key]}
          today={today}
          onSelectOption={handleAnswerQuestionOption}
          onStartCustomAnswer={setAnsweringQuestion}
          onOpenThread={(taskId) => openThreadInSheet(taskId)}
          onJumpToEvent={scrollToItemKey}
          highlightTerms={searchHighlightTerms}
          activeHighlight={isActiveSearchHit}
        />
      </MobileSwipeableMessage>
    );
  };

  // Whisper single-line inline trace row (zero heavy 44px rectangle!)
  const renderThreadRow = (row: ThreadSpawnRow) => {
    const itemKey = `thread:${row.task}`;
    const isHighlighted = highlightedKey === itemKey || highlightedKey === row.task;
    const node = threadNodes.get(row.task);
    const status = node && threadDotStatus(node);
    const liveWorking = node ? node.working || node.reviewWorking : row.tone === 'running';
    const dotColor = status === 'review' || row.tone === 'review' ? 'var(--status-review-fg)'
      : status === 'blocked' || row.tone === 'blocked' ? 'var(--m-dot-wait)'
      : liveWorking || row.closed ? 'var(--m-dot-work)' : 'var(--m-ink-3)';

    return (
      <button
        key={row.task}
        type="button"
        data-testid={`mobile-thread-chip-${row.task}`}
        data-thread-id={row.task}
        data-item-key={itemKey}
        onClick={() => openThreadInSheet(row.task)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: isHighlighted ? '4px 8px' : '2px 0',
          borderRadius: 'var(--radius-lg)',
          backgroundColor: isHighlighted ? 'var(--m-surface-2)' : 'transparent',
          fontSize: 13,
          color: 'var(--m-ink-3)',
          width: 'fit-content',
          maxWidth: '100%',
          textAlign: 'left',
        }}
      >
        <CornerDownRight size={13} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
        {row.numTag && (
          <b className="font-mono tabular-nums" style={{ fontWeight: 600, color: 'var(--m-ink-2)', flexShrink: 0 }}>
            {row.numTag}
          </b>
        )}
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: row.closed ? 'var(--m-ink-3)' : 'var(--m-ink-2)',
          }}
        >
          {row.title}
        </span>
        {node?.agents.active.filter(a => a.role !== 'worker').map(a => (
          <small
            key={a.key}
            style={{
              fontSize: 11,
              fontWeight: 500,
              color: 'var(--m-ink-3)',
              backgroundColor: 'var(--m-surface-2)',
              padding: '1px 6px',
              borderRadius: 'var(--radius-pill)',
              flexShrink: 0,
              whiteSpace: 'nowrap',
              lineHeight: 1.4,
            }}
          >
            {a.roleLabel} · {threadAgentStateLabel(a, lang)}
          </small>
        ))}
        {liveWorking ? (
          <span className="breathing-dots" style={{ color: dotColor, flexShrink: 0 }}>
            <span />
            <span />
            <span />
          </span>
        ) : (
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: dotColor,
              flexShrink: 0,
            }}
          />
        )}
        <ChevronRight size={13} style={{ opacity: 0.65, flexShrink: 0 }} />
      </button>
    );
  };

  const renderUserBubble = (
    b: UserMessageBlock,
    isLatestUser: boolean,
    hasFollowingPmReply: boolean,
  ) => {
    const isActiveSearchHit = Boolean(convSearchOpen && activeSearchHitKey === b.key);
    const isHighlighted = highlightedKey === b.key || isActiveSearchHit || actionMenu?.eventKey === b.key;
    const stage = visibleUserDeliveryStage(b, isLatestUser, hasFollowingPmReply);
    const userTimeStr = b.at ? clock(b.at, today) : '';
    const userAuthor = t(lang, 'you');
    const quotableUserText = (b.text || '').trim();
    const annotated = parseAnnotatedQuoteMessage(b.rawText);

    const renderMobileQuoteCard = (q: QuoteItem) => (
      <button
        key={q.id}
        type="button"
        data-testid="mobile-bubble-quote-card"
        className="m-press-row"
        onClick={() => q.sourceEventKey && scrollToItemKey(q.sourceEventKey)}
        style={{
          textAlign: 'left',
          padding: '7px 10px 7px 9px',
          borderRadius: 'var(--radius-card)',
          backgroundColor: 'var(--m-quote-bg-in-bubble)',
          border: '1px solid var(--m-quote-border)',
          display: 'flex',
          alignItems: 'stretch',
          gap: 8,
          width: '100%',
          minWidth: 0,
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 2.5,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--m-quote-bar)',
            flexShrink: 0,
          }}
        />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          <span
            style={{
              fontSize: 11,
              color: 'var(--m-ink-2)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              lineHeight: 1.25,
            }}
          >
            <Reply size={10.5} style={{ flexShrink: 0 }} />
            <span
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {[q.author || 'PM', q.time, q.scopeLabel].filter(Boolean).join(' · ')}
            </span>
          </span>
          <span
            style={{
              fontSize: 12.5,
              lineHeight: 1.38,
              color: 'var(--m-ink)',
              opacity: 0.92,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
          >
            {q.preview || q.fullText}
          </span>
        </span>
      </button>
    );

    return (
      <MobileSwipeableMessage
        key={b.key}
        eventKey={b.key}
        author={userAuthor}
        time={userTimeStr}
        disabled={!quotableUserText || Boolean(b.failed)}
        testId={`mobile-user-bubble-${b.key}`}
      >
        <div
          data-item-key={b.key}
          data-event-key={b.key}
          data-quote-author={userAuthor}
          data-quote-time={userTimeStr}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 4,
            width: '100%',
          }}
        >
          <div
            style={{
              maxWidth: '82%',
              minWidth: 0,
              overflowWrap: 'anywhere',
              borderRadius: 'var(--radius-sheet)',
              backgroundColor: 'var(--m-user-bubble)',
              border: b.failed
                ? '1px solid var(--m-dot-warn)'
                : isHighlighted
                  ? '1px solid var(--m-line-strong)'
                  : '1px solid transparent',
              padding: '10px 15px',
              opacity: b.pending ? 0.68 : (stage === 'queued' || stage === 'pmWaitingPickup') ? 0.82 : 1,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              color: 'var(--m-ink)',
              fontSize: 15,
              lineHeight: 1.48,
              transition: 'border-color 180ms ease',
            }}
          >
            {annotated.isAnnotated ? (
              <div
                data-testid={`mobile-annotated-quotes-${b.key}`}
                style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}
              >
                {annotated.answerPrefix && (
                  <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--m-ink-2)' }}>
                    {annotated.answerPrefix}
                  </div>
                )}
                {annotated.segments.map((seg) => (
                  <div
                    key={seg.quote.id}
                    data-testid="mobile-annotated-quote-segment"
                    style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}
                  >
                    {renderMobileQuoteCard(seg.quote)}
                    {seg.reply && (
                      <div className="mobile-markdown-prose selectable-text">
                        <ChatMarkdown
                          markdown={seg.reply}
                          pm={effectivePm}
                          tasks={projectTasks}
                          lang={lang}
                          onJumpToEvent={scrollToItemKey}
                          highlightTerms={searchHighlightTerms}
                          activeHighlight={isActiveSearchHit}
                        />
                      </div>
                    )}
                  </div>
                ))}
                {annotated.overallText && (
                  <div
                    className="mobile-markdown-prose selectable-text"
                    style={{ paddingTop: 8, borderTop: '1px solid var(--m-line)' }}
                  >
                    <ChatMarkdown
                      markdown={annotated.overallText}
                      pm={effectivePm}
                      tasks={projectTasks}
                      lang={lang}
                      onJumpToEvent={scrollToItemKey}
                      highlightTerms={searchHighlightTerms}
                      activeHighlight={isActiveSearchHit}
                    />
                  </div>
                )}
              </div>
            ) : (
              <>
                {b.quotes.length > 0 && (
                  <div
                    data-testid={`mobile-bubble-quotes-${b.key}`}
                    style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}
                  >
                    {b.quotes.map((q) => renderMobileQuoteCard(q))}
                  </div>
                )}

                {b.text && (
                  <div className="mobile-markdown-prose selectable-text">
                    <ChatMarkdown
                      markdown={b.text}
                      pm={effectivePm}
                      tasks={projectTasks}
                      lang={lang}
                      onJumpToEvent={scrollToItemKey}
                      highlightTerms={searchHighlightTerms}
                      activeHighlight={isActiveSearchHit}
                    />
                  </div>
                )}
              </>
            )}

            {b.files.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {b.files.map((fp) => (
                  <MobileUserAttachmentThumb key={fp} filePath={fp} pm={effectivePm} />
                ))}
              </div>
            )}
          </div>

          {b.failed ? (
            <div
              data-testid={`mobile-failed-bar-${b.key}`}
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: '6px 8px',
                width: '100%',
                maxWidth: '100%',
                fontSize: 12,
                lineHeight: 1.4,
                color: 'var(--m-dot-warn)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 5,
                  flex: '1 1 180px',
                  minWidth: 0,
                }}
              >
                <AlertCircle size={13} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  {formatHcErrorMessage(b.failed, b.failed)}
                </span>
              </div>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  flexShrink: 0,
                  marginLeft: 'auto',
                }}
              >
                <button
                  type="button"
                  data-testid={`mobile-retry-${b.key}`}
                  onClick={() => handleRetryPending(b)}
                  style={{
                    minHeight: 28,
                    padding: '4px 10px',
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--m-surface-2)',
                    color: 'var(--m-ink)',
                    fontWeight: 600,
                    fontSize: 11.5,
                    lineHeight: 1.2,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 4,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <RotateCcw size={11} style={{ flexShrink: 0 }} aria-hidden="true" />
                  <span>{t(lang, 'retrySend')}</span>
                </button>
                <button
                  type="button"
                  data-testid={`mobile-dismiss-${b.key}`}
                  onClick={() => dismissSend(b.key)}
                  aria-label={t(lang, 'close')}
                  title={t(lang, 'close')}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--m-surface-2)',
                    color: 'var(--m-ink-3)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : stage ? (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                alignSelf: 'flex-end',
                gap: 4,
                fontSize: 11,
                lineHeight: 1.35,
                textAlign: 'right',
                paddingRight: 2,
                color: stage === 'pmEndpointGone' ? 'var(--m-dot-warn)' : 'var(--m-ink-3)',
              }}
            >
              <span>{t(lang, stage)}</span>
            </div>
          ) : b.pending ? (
            <span
              style={{
                fontSize: 11,
                lineHeight: 1.35,
                textAlign: 'right',
                alignSelf: 'flex-end',
                paddingRight: 2,
                color: 'var(--m-ink-3)',
              }}
            >
              {t(lang, 'sending')}
            </span>
          ) : null}
        </div>
      </MobileSwipeableMessage>
    );
  };

  const renderTurn = (turn: ConversationTurn) => {
    const reply = turn.reply;
    const firstTime = reply?.atMs ?? turn.activities[0]?.atMs ?? reply?.at ?? turn.activities[0]?.at ?? '';
    const timeStr = clock(firstTime, today);
    const isReplyActiveSearchHit = Boolean(reply && convSearchOpen && activeSearchHitKey === reply.key);
    const isReplyHighlighted = Boolean(reply && (highlightedKey === reply.key || isReplyActiveSearchHit));

    return (
      <div
        key={turn.key}
        data-item-key={turn.key}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          width: '100%',
        }}
      >
        {/* Whisper Upward Thread Hooks (`↱ #12`) */}
        {turn.aboutThreads.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            {turn.aboutThreads.map((ref) => (
              <button
                key={ref.key}
                type="button"
                onClick={() => openThreadInSheet(ref.task)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 12.5,
                  color: 'var(--m-ink-3)',
                }}
              >
                <CornerRightUp size={12} />
                {ref.numTag && (
                  <b className="font-mono" style={{ color: 'var(--m-ink-2)', fontWeight: 600 }}>
                    {ref.numTag}
                  </b>
                )}
                <span
                  style={{
                    maxWidth: 200,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {ref.title}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Unboxed Full-Width Coordinator Prose (Swipe right to quote / Long-press for menu) */}
        {reply && (
          <MobileSwipeableMessage
            eventKey={reply.key}
            author="PM"
            time={timeStr}
            testId={`mobile-pm-reply-swipe-${reply.key}`}
          >
            <div
              data-testid={`mobile-pm-reply-${reply.key}`}
              data-event-key={reply.key}
              data-item-key={reply.key}
              data-quote-author="PM"
              data-quote-time={timeStr}
              style={{
                borderRadius: 'var(--radius-card)',
                padding: isReplyHighlighted || actionMenu?.eventKey === reply.key ? '8px 10px' : 0,
                backgroundColor:
                  isReplyHighlighted || actionMenu?.eventKey === reply.key
                    ? 'var(--m-surface-2)'
                    : 'transparent',
                transition: 'background-color 180ms ease',
              }}
            >
              {reply.folded && !isApiErrorMessageText(reply.text) ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <p
                    className="selectable-text"
                    style={{ margin: 0, fontSize: 15, lineHeight: 1.6, color: 'var(--m-ink-2)' }}
                  >
                    {renderHighlightedText(reply.lead, isReplyActiveSearchHit)}
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedKeys((prev) => {
                        const next = new Set(prev);
                        next.add(reply.key);
                        return next;
                      })
                    }
                    style={{
                      alignSelf: 'flex-start',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '3px 9px',
                      borderRadius: 'var(--radius-pill)',
                      fontSize: 12,
                      color: 'var(--m-ink-2)',
                      backgroundColor: 'var(--m-surface-2)',
                    }}
                  >
                    <ChevronDown size={13} />
                    <span>{t(lang, 'unfold')}</span>
                  </button>
                </div>
              ) : (
                <>
                  {isApiErrorMessageText(reply.text) ? (
                    <ApiErrorMessageCard
                      text={reply.text}
                      variant="mobile"
                      highlightTerms={searchHighlightTerms}
                      activeHighlight={isReplyActiveSearchHit}
                    />
                  ) : (
                    <div className="mobile-markdown-prose selectable-text">
                      <ChatMarkdown
                        markdown={reply.decoratedText || reply.text}
                        pm={effectivePm}
                        tasks={projectTasks}
                        lang={lang}
                        alreadyDecorated={Boolean(reply.decoratedText)}
                        onJumpToEvent={scrollToItemKey}
                        highlightTerms={searchHighlightTerms}
                        activeHighlight={isReplyActiveSearchHit}
                      />
                    </div>
                  )}
                  <div
                    data-testid={`mobile-pm-actions-${reply.key}`}
                    data-no-gesture="true"
                    data-no-select="true"
                    className="m-no-select m-msg-action-row"
                  >
                    <button
                      type="button"
                      data-testid={`mobile-pm-copy-${reply.key}`}
                      className="m-msg-action-btn"
                      aria-label={copiedMsgKey === reply.key ? (zh ? '已复制' : 'Copied') : zh ? '复制消息' : 'Copy message'}
                      title={copiedMsgKey === reply.key ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}
                      onClick={() => void handleQuickCopyMessage(reply.key, reply.text)}
                      style={{
                        color: copiedMsgKey === reply.key ? 'var(--m-dot-work)' : 'var(--m-ink-3)',
                      }}
                    >
                      {copiedMsgKey === reply.key ? <Check size={14.5} /> : <Copy size={14} />}
                    </button>
                    <button
                      type="button"
                      data-testid={`mobile-pm-quote-${reply.key}`}
                      className="m-msg-action-btn"
                      aria-label={t(lang, 'quoteMessage')}
                      title={t(lang, 'quoteMessage')}
                      onClick={() =>
                        openInlineRemark({
                          eventKey: reply.key,
                          author: 'PM',
                          time: timeStr,
                          rawMarkdown: reply.text,
                          text: reply.text,
                          scope: 'message',
                        })
                      }
                      style={{
                        color: 'var(--m-ink-3)',
                      }}
                    >
                      <Quote size={14} />
                    </button>
                  </div>
                </>
              )}
            </div>
          </MobileSwipeableMessage>
        )}

        {/* Activities: Whisper Thread Spawn Rows, Calm Question Cards, Decisions */}
        {turn.activities.map((act) => {
          if (act.kind === 'threads') {
            return (
              <div key={act.key} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {act.rows.map(renderThreadRow)}
              </div>
            );
          }
          if (act.kind === 'question') {
            return renderQuestionCard(act);
          }
          if (act.kind === 'decision') {
            const dec = act as DecisionPart;
            const isDecActive = Boolean(convSearchOpen && activeSearchHitKey === dec.key);
            return (
              <div
                key={dec.key}
                data-item-key={dec.key}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: isDecActive ? '4px 8px' : 0,
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: isDecActive ? 'var(--m-surface-2)' : 'transparent',
                  fontSize: 13,
                  color: 'var(--m-ink-2)',
                }}
              >
                <CheckCircle2 size={14} style={{ color: 'var(--m-dot-work)', flexShrink: 0 }} />
                <span>
                  <b style={{ color: 'var(--m-ink)', marginRight: 5 }}>{t(lang, 'decision')}</b>
                  {renderHighlightedText(dec.text, isDecActive)}
                </span>
              </div>
            );
          }
          return null;
        })}
      </div>
    );
  };

  const renderIncident = (inc: IncidentTimelineBlock) => (
    <div
      key={inc.key}
      data-item-key={inc.key}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 12.5,
        color: 'var(--m-ink-3)',
      }}
    >
      <AlertCircle size={13} style={{ color: 'var(--m-dot-wait)', flexShrink: 0 }} />
      <span>{inc.label}</span>
    </div>
  );

  // Floating Threads Chip sitting cleanly above the left edge of MobileComposer
  const threadsFloatChip = (
    <button
      type="button"
      data-testid="mobile-workbench-btn"
      className="m-press-pill m-float-pill"
      onClick={openThreadsIndexSheet}
    >
      <GitBranch size={13.5} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} aria-hidden="true" />
      <span className="m-float-pill-label">
        {zh ? `${openThreadCount} 线程` : `${openThreadCount} Threads`}
        {bellBadgeCount > 0
          ? zh
            ? ` · ${bellBadgeCount} 待拍板`
            : ` · ${bellBadgeCount} waiting`
          : ''}
      </span>
    </button>
  );

  // Restrained Helper Chip directly to the right of the Threads chip (hidden when no active/recent helpers)
  const helperDisplayCount =
    projectHelpers.activeCount > 0
      ? projectHelpers.activeCount
      : projectHelpers.recentEnded.length;
  const helperPillDotStyle =
    projectHelpers.pillStatus === 'blocked'
      ? {
          ...getMobileDotStyle('blocked'),
          boxShadow: '0 0 0 3px var(--status-blocked-bg)',
        }
      : projectHelpers.pillStatus === 'working'
        ? getMobileDotStyle('working')
        : projectHelpers.pillStatus === 'idle'
          ? getMobileDotStyle('idle')
          : null;

  const helperFloatChip =
    projectHelpers.all.length > 0 ? (
      <button
        type="button"
        data-testid="mobile-helper-pill-btn"
        data-status={projectHelpers.pillStatus ?? 'none'}
        data-active-count={projectHelpers.activeCount}
        className="m-press-pill m-float-pill m-helper-pill"
        onClick={openHelperPillTarget}
        aria-label={t(
          lang,
          'helperPillAria',
          projectHelpers.activeCount,
          projectHelpers.all.length,
          projectHelpers.blockedCount,
        )}
      >
        {helperPillDotStyle ? (
          <span
            data-testid="mobile-helper-pill-dot"
            data-status={projectHelpers.pillStatus ?? 'none'}
            data-pulse={projectHelpers.pillStatus === 'working' ? 'true' : 'false'}
            className={projectHelpers.pillStatus === 'working' ? 'm-dot-working' : undefined}
            style={helperPillDotStyle}
            aria-hidden="true"
          />
        ) : (
          <Wrench size={12.5} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} aria-hidden="true" />
        )}
        <span className="m-float-pill-label tabular-nums">
          {t(lang, 'helperPillLabel', helperDisplayCount)}
        </span>
      </button>
    ) : null;

  const leadingFloatingChips = helperFloatChip ? (
    <div data-testid="mobile-floating-pills-left" className="m-float-pill-group">
      {threadsFloatChip}
      {helperFloatChip}
    </div>
  ) : (
    threadsFloatChip
  );

  const jumpToBottomChip = showJumpToBottom ? (
    <button
      type="button"
      data-testid="mobile-jump-bottom-btn"
      className="m-press-pill m-jump-bottom"
      onClick={() => mobileScroll.scrollToBottom()}
    >
      <ArrowDown size={13.5} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} aria-hidden="true" />
      <span>{zh ? '回到底部' : 'Jump to latest'}</span>
    </button>
  ) : null;

  const workbenchSheetElement = (
    <MobileWorkbenchSheet
      open={workbenchOpen}
      onClose={() => setWorkbenchOpen(false)}
      initialTab={workbenchTab}
      initialTarget={workbenchTarget}
      onOpenTerminal={() => {
        setWorkbenchOpen(false);
        setTerminalOpen(true);
      }}
      onOpenQuickSession={
        onOpenQuickSession
          ? (qId, rec) => {
              setWorkbenchOpen(false);
              onOpenQuickSession(qId, rec);
            }
          : undefined
      }
      onNewProjectQuickSession={
        onNewProjectQuickSession
          ? (targetSlug, targetMachine) => {
              setWorkbenchOpen(false);
              onNewProjectQuickSession(targetSlug, targetMachine);
            }
          : undefined
      }
      onRegisterBackHandler={registerWorkbenchBackHandler}
    />
  );

  const mobileTerminalElement = (
    <MobileTerminalView open={terminalOpen} onClose={() => setTerminalOpen(false)} />
  );

  return (
    <div
      ref={convRootRef}
      data-testid="mobile-conversation-view"
      data-keyboard-open={keyboard.isOpen ? 'true' : 'false'}
      data-conv-search-open={convSearchOpen ? 'true' : 'false'}
      style={{
        marginTop: keyboard.viewportTop,
        marginBottom: keyboard.bottomOffset,
        flex: 1,
        minHeight: 0,
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--m-bg)',
        color: 'var(--m-ink)',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* Top Floating Navigation Header: left-aligned Back + Project Pill, right-aligned utility actions */}
      <header
        data-testid="mobile-conversation-header"
        style={{
          paddingTop: 'calc(4px + var(--mobile-header-safe-top, env(safe-area-inset-top)))',
          paddingLeft: 14,
          paddingRight: 14,
          paddingBottom: 8,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
          zIndex: 20,
        }}
      >
        {/* Leading group: 36px circle `‹` + 8px gap + compact `--m-surface-2` Project Pill */}
        <div
          data-testid="mobile-conv-header-leading"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            minWidth: 0,
            flex: '1 1 auto',
          }}
        >
          <button
            type="button"
            data-testid="mobile-back-btn"
            className="mobile-circle-btn"
            onClick={onBackToProjects}
            aria-label={t(lang, 'projects')}
          >
            <ChevronLeft size={19} />
          </button>

          <button
            type="button"
            data-testid="mobile-conv-project-pill"
            className="m-press-pill"
            onClick={() => onOpenProjectInfo?.()}
            style={{
              height: 36,
              padding: '0 13px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--m-surface-2)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
              fontSize: 14.5,
              fontWeight: 600,
              color: 'var(--m-ink)',
              maxWidth: '100%',
              minWidth: 0,
              flex: '0 1 auto',
              overflow: 'hidden',
            }}
          >
            <span
              data-testid="mobile-conv-project-dot"
              data-status={headerDotState}
              data-pulse={headerDotState === 'working' ? 'true' : 'false'}
              className={getMobileProjectDotClassName(headerDotState) || undefined}
              style={headerDotStyle}
            />
            <span
              data-testid="mobile-conv-project-title"
              style={{
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {pmDisplayTitle}
            </span>
          </button>
        </div>

        {/* Trailing group: Conditional Bell Badge + Restrained Search + Terminal + Token Chart */}
        <div
          data-testid="mobile-conv-header-actions"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
        >
          {bellBadgeCount > 0 && (
            <button
              type="button"
              data-testid="mobile-bell-btn"
              className="m-press-pill"
              onClick={handleBellTap}
              aria-label={t(lang, 'waiting')}
              style={{
                height: 36,
                padding: '0 10px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                color: 'var(--m-dot-wait)',
              }}
            >
              <Bell size={14} />
              <span
                data-testid="mobile-bell-badge"
                className="font-mono tabular-nums"
                style={{ fontSize: 12, fontWeight: 700 }}
              >
                {bellBadgeCount}
              </span>
            </button>
          )}

          <button
            type="button"
            data-testid="mobile-conv-search-btn"
            className="mobile-circle-btn"
            aria-label={t(lang, 'mobileConvSearchLabel')}
            aria-expanded={convSearchOpen}
            title={t(lang, 'mobileConvSearchLabel')}
            onClick={() => (convSearchOpen ? closeConvSearch() : openConvSearch())}
            style={
              convSearchOpen
                ? {
                    backgroundColor: 'var(--m-cta-bg)',
                    color: 'var(--m-cta-ink)',
                  }
                : undefined
            }
          >
            <Search size={15} />
          </button>

          <button
            type="button"
            data-testid="mobile-terminal-btn"
            className="mobile-circle-btn"
            aria-label={zh ? '项目终端' : 'Project Terminal'}
            title={zh ? '打开项目独立终端' : 'Open project terminal'}
            onClick={() => setTerminalOpen(true)}
          >
            <Terminal size={15} />
          </button>

          <button
            type="button"
            data-testid="mobile-tokens-btn"
            className="mobile-circle-btn"
            aria-label={zh ? 'Token 用量' : 'Token Usage'}
            title={zh ? '本项目 Token 用量' : 'Project Token Usage'}
            onClick={() => onOpenTokens?.(effectivePm.name || projectSlug)}
          >
            <BarChart3 size={15} />
          </button>
        </div>
      </header>

      {/* Smooth Inline Conversation History Search Bar (strict 16px input font-size) */}
      {convSearchOpen && (
        <div
          data-testid="mobile-conv-search-bar"
          data-no-gesture="true"
          className="m-conv-search-bar"
          style={{
            padding: '0 14px 8px',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexShrink: 0,
            zIndex: 19,
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: 0,
              height: 38,
              padding: '0 10px',
              borderRadius: 'var(--radius-xl)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line-strong)',
              display: 'flex',
              alignItems: 'center',
              gap: 7,
            }}
          >
            {searchScanning ? (
              <Loader2
                size={14.5}
                className="spinner"
                aria-label={t(lang, 'mobileConvSearchScanning')}
                style={{ color: 'var(--m-ink-3)', flexShrink: 0 }}
              />
            ) : (
              <Search size={14.5} aria-hidden="true" style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
            )}

            <input
              ref={searchInputRef}
              data-testid="mobile-conv-search-input"
              className="m-search-input"
              type="search"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              value={convSearchQuery}
              onChange={(e) => setConvSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  closeConvSearch();
                } else if (e.key === 'Enter' && convSearchHits.length > 0) {
                  e.preventDefault();
                  stepSearchMatch(e.shiftKey ? 1 : -1);
                }
              }}
              placeholder={t(lang, 'mobileConvSearchPlaceholder')}
              aria-label={t(lang, 'mobileConvSearchLabel')}
              style={{
                flex: 1,
                minWidth: 0,
                border: 'none',
                outline: 'none',
                background: 'transparent',
                fontSize: 16,
                lineHeight: 1.3,
                color: 'var(--m-ink)',
              }}
            />

            {convSearchQuery && (
              <button
                type="button"
                data-testid="mobile-conv-search-clear"
                aria-label={t(lang, 'mobileHomeSearchClear')}
                onClick={() => {
                  setConvSearchQuery('');
                  setDebouncedSearchQuery('');
                  setActiveSearchHitKey(null);
                  searchInputRef.current?.focus();
                }}
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  color: 'var(--m-ink-2)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <X size={12.5} />
              </button>
            )}

            {debouncedSearchQuery && (
              <span
                data-testid="mobile-conv-search-count"
                aria-live="polite"
                className="font-mono tabular-nums"
                style={{
                  fontSize: 12,
                  fontWeight: 500,
                  color: convSearchHits.length > 0 ? 'var(--m-ink-2)' : 'var(--m-ink-3)',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {convSearchHits.length > 0
                  ? `${(activeSearchIndex >= 0 ? activeSearchIndex : convSearchHits.length - 1) + 1}/${convSearchHits.length}`
                  : searchScanning
                    ? '…'
                    : '0/0'}
              </span>
            )}
          </div>

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            <button
              type="button"
              data-testid="mobile-conv-search-prev"
              className="m-press-pill"
              disabled={convSearchHits.length === 0}
              aria-label={t(lang, 'mobileConvSearchPrev')}
              onClick={() => stepSearchMatch(-1)}
              style={{
                width: 34,
                height: 34,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                color: convSearchHits.length > 0 ? 'var(--m-ink)' : 'var(--m-ink-3)',
                opacity: convSearchHits.length > 0 ? 1 : 0.45,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <ChevronUp size={16} />
            </button>

            <button
              type="button"
              data-testid="mobile-conv-search-next"
              className="m-press-pill"
              disabled={convSearchHits.length === 0}
              aria-label={t(lang, 'mobileConvSearchNext')}
              onClick={() => stepSearchMatch(1)}
              style={{
                width: 34,
                height: 34,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                color: convSearchHits.length > 0 ? 'var(--m-ink)' : 'var(--m-ink-3)',
                opacity: convSearchHits.length > 0 ? 1 : 0.45,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <ChevronDown size={16} />
            </button>

            <button
              type="button"
              data-testid="mobile-conv-search-close"
              className="m-press-pill"
              aria-label={t(lang, 'mobileConvSearchClose')}
              onClick={closeConvSearch}
              style={{
                width: 34,
                height: 34,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                color: 'var(--m-ink-2)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {/* PM CLI Blocked Quick-Key Strip */}
      <MobilePmBlockedStrip
        key={effectivePm.name}
        pmTerm={pmTerm}
        pm={effectivePm}
        modelSwitchReady={pmStatusReady}
        queuedCount={queuedCount}
        lang={lang}
      />

      {/* Scrollable Conversation Stream */}
      <div
        ref={scrollRef}
        data-message-stream=""
        data-testid="mobile-conversation-scroll"
        data-text-selection-active={selectionQuote ? 'true' : 'false'}
        className="scrollbar-hidden"
        onScroll={handleScroll}
        onTouchStart={handleStreamTouchStart}
        onTouchMove={handleStreamTouchMove}
        onTouchEnd={handleStreamTouchEnd}
        style={{
          flex: 1,
          minHeight: 0,
          width: '100%',
          overflowY: 'auto',
          overflowX: 'hidden',
          overscrollBehaviorY: 'contain',
          WebkitOverflowScrolling: 'touch',
          padding: '8px 18px 20px',
        }}
      >
        <div ref={streamContentRef} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Load Earlier Pagination */}
          {hasEarlier && (
            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <button
                type="button"
                data-testid="mobile-load-earlier-btn"
                disabled={loadingEarlier}
                onClick={() => void handleLoadEarlier()}
                style={{
                  height: 30,
                  padding: '0 13px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  fontSize: 12,
                  color: 'var(--m-ink-2)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {loadingEarlier && <Loader2 size={12.5} className="spinner" />}
                <span>{zh ? '加载更早记录' : 'Load earlier'}</span>
              </button>
            </div>
          )}

          {readError && visibleBlocks.length === 0 && (
            <div
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line)',
                color: 'var(--m-ink-2)',
                fontSize: 13,
                textAlign: 'center',
              }}
            >
              {t(lang, 'readError')}: {readError}
            </div>
          )}

          {loadingInitial && visibleBlocks.length === 0 && !readError && <ConversationLoading lang={lang} />}
          {!loadingInitial && !hasEarlier && visibleBlocks.length === 0 && !isThinking && !readError && (
            <div
              style={{
                padding: '56px 20px 28px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
                textAlign: 'center',
                color: 'var(--m-ink-2)',
              }}
            >
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-surface-2)',
                  border: '1px solid var(--m-line)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--m-ink)',
                }}
              >
                <DuduSmileGlyph size={19} />
              </div>
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--m-ink)' }}>
                {pmDisplayTitle}
              </div>
              <div style={{ fontSize: 13.5, color: 'var(--m-ink-3)' }}>{t(lang, 'empty')}</div>
            </div>
          )}

          {visibleBlocks.map((blk, idx) => {
            if (blk.kind === 'day') {
              return (
                <div
                  key={blk.key}
                  style={{
                    textAlign: 'center',
                    fontSize: 11.5,
                    color: 'var(--m-ink-3)',
                    margin: '2px 0',
                  }}
                >
                  {blk.label}
                </div>
              );
            }
            if (blk.kind === 'user') {
              return renderUserBubble(blk, idx === lastUserIdx, lastPmReplyIdx > idx);
            }
            if (blk.kind === 'turn') return renderTurn(blk);
            if (blk.kind === 'incident') return renderIncident(blk);
            if (blk.kind === 'system_notice') {
              return <SystemNoticePill key={blk.key} notice={blk} variant="mobile" />;
            }
            if (blk.kind === 'reminder') {
              const rem: ReminderTimelineBlock = blk;
              return (
                <ReminderCard
                  key={rem.key}
                  reminder={rem}
                  projectSlug={projectSlug}
                  machine={effectivePm.machine || null}
                  lang={lang}
                  variant="mobile"
                  onContinueQuick={
                    onOpenQuickSession
                      ? (qId) => {
                          const found =
                            (mergedState.quick_sessions ?? []).find((q) => q.id === qId) ?? null;
                          onOpenQuickSession(qId, found);
                        }
                      : undefined
                  }
                  onOpenThread={(taskId) => {
                    setWorkbenchTab('threads');
                    setWorkbenchTarget({ kind: 'thread', taskId, nonce: Date.now() });
                    setWorkbenchOpen(true);
                  }}
                  onMutated={() => {
                    void app.refreshAll();
                  }}
                />
              );
            }
            return null;
          })}

          {/* Whisper Live Working Indicator */}
          <PmReplyNotices lang={lang} notice={notice} failures={failures} onDismiss={dismissFailure} mobile />
          {isThinking && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '2px 0',
                fontSize: 13,
                color: 'var(--m-ink-3)',
              }}
            >
              <span className="breathing-dots" style={{ color: 'var(--m-dot-work)' }}>
                <span />
                <span />
                <span />
              </span>
              <span>
                {(() => {
                  const turnObj = (liveTurnMeta.turn ?? effectivePm.turn) as
                    | Record<string, unknown>
                    | undefined;
                  const startedMs = !waitingForReply && isTurnWorking ? Number(turnObj?.started_ms ?? 0) : 0;
                  const dur =
                    startedMs > 0 && Date.now() - startedMs >= 4000
                      ? age(Date.now() - startedMs, lang)
                      : '';
                  return dur ? t(lang, 'pmTurnThinking', dur) : t(lang, waitingForReply ? 'pmAwaitingReply' : 'workingNow');
                })()}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* iOS Fixed-Dock Selection Quote Bar (100% avoids native iOS black callout menu) */}
      <MobileSelectionQuoteBar
        selection={selectionQuote}
        lang={lang}
        copied={copiedFeedback}
        onBeginInteraction={beginBarInteraction}
        onQuote={handleConfirmSelectionQuote}
        onCopy={handleCopySelectionQuote}
        onDismiss={dismissSelection}
      />

      {/* Restrained Long-Press Message Action Menu (Quote / Copy) */}
      <MobileSheetFrame
        open={Boolean(actionMenu)}
        onClose={() => setActionMenu(null)}
        variant="floating"
        zIndex={180}
        maxWidth={340}
        padding={0}
        backgroundColor="var(--m-sheet)"
        testId="mobile-message-menu-overlay"
        backdropTestId="mobile-message-menu-backdrop"
        surfaceTestId="mobile-message-menu"
        surfaceClassName="m-context-menu"
        surfaceStyle={{ borderRadius: 'var(--radius-sheet)', color: 'var(--m-ink)' }}
      >
        {actionMenu && (
          <div role="menu">
            {/* Compact Quoted Excerpt Preview Header */}
            <div
              style={{
                padding: '11px 14px 10px',
                borderBottom: '1px solid var(--m-line)',
                display: 'flex',
                alignItems: 'stretch',
                gap: 8,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 2.5,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--m-quote-bar)',
                  flexShrink: 0,
                }}
              />
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--m-ink-2)' }}>
                  {[actionMenu.author, actionMenu.time].filter(Boolean).join(' · ')}
                </span>
                <span
                  style={{
                    fontSize: 12.5,
                    color: 'var(--m-ink-3)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {actionMenu.paragraphText}
                </span>
              </div>
            </div>

            {actionMenu.hasDistinctParagraph && (
              <button
                type="button"
                role="menuitem"
                data-testid="mobile-menu-quote-paragraph"
                className="m-press-row"
                onClick={() => {
                  openInlineRemark({
                    eventKey: actionMenu.eventKey,
                    author: actionMenu.author,
                    time: actionMenu.time,
                    rawMarkdown: actionMenu.rawMarkdown,
                    text: actionMenu.paragraphText,
                    scope: 'paragraph',
                  });
                }}
                style={{
                  width: '100%',
                  height: 46,
                  padding: '0 16px',
                  borderBottom: '1px solid var(--m-line)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  fontSize: 14.5,
                  fontWeight: 500,
                  color: 'var(--m-ink)',
                }}
              >
                <span>{t(lang, 'quoteParagraph')}</span>
                <Quote size={15} style={{ color: 'var(--m-ink-2)' }} />
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              data-testid="mobile-menu-quote-message"
              className="m-press-row"
              onClick={() => {
                openInlineRemark({
                  eventKey: actionMenu.eventKey,
                  author: actionMenu.author,
                  time: actionMenu.time,
                  rawMarkdown: actionMenu.rawMarkdown,
                  text: actionMenu.rawMarkdown,
                  scope: 'message',
                });
              }}
              style={{
                width: '100%',
                height: 46,
                padding: '0 16px',
                borderBottom: '1px solid var(--m-line)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 14.5,
                fontWeight: 500,
                color: 'var(--m-ink)',
              }}
            >
              <span>
                {actionMenu.hasDistinctParagraph
                  ? t(lang, 'quoteWholeMessage')
                  : t(lang, 'quoteMessage')}
              </span>
              <Reply size={15.5} style={{ color: 'var(--m-ink-2)' }} />
            </button>

            <button
              type="button"
              role="menuitem"
              data-testid="mobile-menu-copy"
              className="m-press-row"
              onClick={() =>
                void handleCopyText(actionMenu.paragraphText || actionMenu.rawMarkdown, () =>
                  setActionMenu(null),
                )
              }
              style={{
                width: '100%',
                height: 46,
                padding: '0 16px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 14.5,
                fontWeight: 500,
                color: copiedFeedback ? 'var(--m-dot-work)' : 'var(--m-ink)',
              }}
            >
              <span>{copiedFeedback ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}</span>
              {copiedFeedback ? (
                <Check size={15.5} style={{ color: 'var(--m-dot-work)' }} />
              ) : (
                <Copy size={15} style={{ color: 'var(--m-ink-2)' }} />
              )}
            </button>
          </div>
        )}
      </MobileSheetFrame>

      {/* Claude-Style Floating Inline Quote Remark Popover (keyboard & safe-area aware) */}
      <InlineQuoteRemarkPopover
        request={inlineRemark}
        variant="mobile"
        lang={lang}
        onClose={() => setInlineRemark(null)}
        onQueueQuote={handleQueueInlineQuote}
      />

      {/* Floating Threads Chip + Dual-Mode Glass Composer */}
      <MobileComposer
        pm={effectivePm}
        projectSlug={projectSlug}
        pmTermAddress={pmTermAddress}
        tasks={projectTasks}
        libraryDocs={libraryDocs}
        memories={memories}
        incomingQuotes={composerQuotesPush}
        answeringQuestion={answeringQuestion}
        {...pmStop}
        leadingFloatingSlot={selectionQuote ? null : leadingFloatingChips}
        trailingFloatingSlot={selectionQuote ? null : jumpToBottomChip}
        onMentionOpen={ensureMentionSources}
        onClearAnsweringQuestion={() => setAnsweringQuestion(null)}
        onJumpToEvent={scrollToItemKey}
        onOpenAdvisorConfig={onOpenAdvisorConfig ?? onOpenProjectInfo}
        onSubmit={handleComposerSubmit}
        lang={lang}
      />

      {/* Multi-Detent Bottom Workbench Sheet & Native Mobile Terminal (portaled outside .mobile-app-canvas when available) */}
      {portalContainer
        ? createPortal(workbenchSheetElement, portalContainer)
        : workbenchSheetElement}
      {portalContainer
        ? createPortal(mobileTerminalElement, portalContainer)
        : mobileTerminalElement}
    </div>
  );
};

export default MobileConversationView;
