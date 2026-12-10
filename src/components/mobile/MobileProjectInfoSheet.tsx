import { useMobileKeyboard } from './useMobileKeyboard';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, ChevronRight, GitBranch, Moon, RefreshCw, Sun, X } from 'lucide-react';
import type { AdvisorConfig, HcTerminal, PmAdvisorState, PmRecord, ProfileSummary } from '../../bridge/types';
import { contextShort, type Lang, modelName, pmSessionModel, projectDisplayName, type ThemeName } from '../../domain';
import { AdvisorConfigSection, PmModelSwitch } from '../shared';
import { attachMobileSheetDrag } from './mobileGestures';
import {
  isHostReachable,
  type MobileConnectionStatus,
  type RemoteHostRecord,
  resolveMobilePmSlug,
} from './mobileHostAdapter';
import {
  filterTokenSlice,
  formatPct,
  formatTokens,
  formatUsd,
  selectTokenScope,
  type TokenAnalyticsPayload,
} from './MobileTokensSheet';
import { DuduLogo } from '../ui';

export function DuduSmileGlyph({ size = 17 }: { size?: number }) {
  return <DuduLogo size={size} />;
}

export interface MobileProjectInfoSheetProps {
  open: boolean;
  pm: PmRecord | null;
  pms?: PmRecord[];
  pmTerm?: HcTerminal;
  pmStatusReady?: boolean;
  activeHost: RemoteHostRecord | null;
  connectionStatus: MobileConnectionStatus;
  lang: Lang;
  theme: ThemeName;
  tokenData?: TokenAnalyticsPayload | null;
  globalAdvisor?: AdvisorConfig | null;
  profiles?: ProfileSummary[];
  focusSection?: 'default' | 'advisor';
  focusNonce?: number;
  onClose: () => void;
  onToggleTheme: () => void;
  onToggleLang: () => void;
  onOpenTokens: (scope: string) => void;
  onOpenHostSwitcher: () => void;
  onRefresh: () => Promise<void> | void;
  onRefreshAdvisorState?: () => Promise<void> | void;
  onPatchedPmAdvisor?: (next: PmAdvisorState) => void;
  onOpenThreads?: () => void;
}

export const MobileProjectInfoSheet: React.FC<MobileProjectInfoSheetProps> = ({
  open,
  pm,
  pms = [],
  pmTerm,
  pmStatusReady = true,
  activeHost,
  connectionStatus,
  lang,
  theme,
  tokenData = null,
  globalAdvisor = null,
  profiles = [],
  focusSection = 'default',
  focusNonce = 0,
  onClose,
  onToggleTheme,
  onToggleLang,
  onOpenTokens,
  onOpenHostSwitcher,
  onRefresh,
  onRefreshAdvisorState,
  onPatchedPmAdvisor,
  onOpenThreads,
}) => {
  const zh = lang === 'zh';
  const isLight = theme === 'paper';
  const [refreshing, setRefreshing] = useState(false);
  const keyboard = useMobileKeyboard(open);
  const [advisorHighlighted, setAdvisorHighlighted] = useState(false);
  const [advisorFocusNonce, setAdvisorFocusNonce] = useState(0);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const advisorSectionRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) {
      setAdvisorHighlighted(false);
      return;
    }
    const surfaceEl = surfaceRef.current;
    if (!surfaceEl) return;
    return attachMobileSheetDrag({
      surfaceEl,
      backdropEl: backdropRef.current,
      multiDetent: false,
      onDismiss: () => onCloseRef.current(),
    });
  }, [open]);

  useEffect(() => {
    if (!open || focusSection !== 'advisor') return;
    setAdvisorHighlighted(true);
    setAdvisorFocusNonce((n) => n + 1);
    const raf = window.requestAnimationFrame(() => {
      advisorSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    });
    const timer = window.setTimeout(() => {
      setAdvisorHighlighted(false);
    }, 1800);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [open, focusSection, focusNonce]);

  const pmTitle = useMemo(
    () => (pm ? projectDisplayName(pm) || pm.name : ''),
    [pm],
  );

  const targetTokenScope = useMemo(
    () => (pm ? pm.name || resolveMobilePmSlug(pm) : '__all__'),
    [pm],
  );

  const todaySummary = useMemo(() => {
    const scoped = selectTokenScope(tokenData, targetTokenScope, pms);
    const todaySlice = scoped?.ranges?.today ?? null;
    const filtered = filterTokenSlice(todaySlice, { agent: 'all', metric: 'tokens', dim: 'task' });
    return filtered.kpi;
  }, [tokenData, targetTokenScope, pms]);

  if (!open) return null;

  const engine = pm && pmSessionModel(pm, pmTerm);
  const coordModel = engine ? modelName(engine.model) || engine.kind : '—';
  const hostGatewayLabel = pm?.machine
    ? `ssh:${pm.machine}${activeHost?.name ? ` (${activeHost.name})` : ''}`
    : activeHost?.name || (isHostReachable(connectionStatus) ? 'Local' : '—');
  const ctxValue = pm?.context_tokens
    ? `${contextShort(pm.context_tokens)}${pm.compact_tokens ? ` / ${contextShort(pm.compact_tokens)}` : ''}`
    : '—';

  const handleTriggerRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div
      data-testid="mobile-project-info-sheet"
      style={{
        position: 'fixed',
        insetInline: 0,
        top: keyboard.viewportTop,
        bottom: keyboard.bottomOffset,
        zIndex: 210,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'flex-end',
      }}
    >
      <div
        ref={backdropRef}
        data-testid="info-sheet-backdrop"
        className="m-scrim--entering"
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          backgroundColor: 'var(--m-scrim)',
        }}
      />

      <div
        ref={surfaceRef}
        data-testid="info-sheet-surface"
        className="m-sheet--entering"
        style={{
          position: 'relative',
          zIndex: 1,
          width: '100%',
          maxHeight: 'calc(100% - max(24px, var(--mobile-safe-top, env(safe-area-inset-top))) - 12px)',
          borderRadius: '30px 30px 0 0',
          backgroundColor: 'var(--m-sheet)',
          borderTop: '1px solid var(--m-line-strong)',
          boxShadow: 'var(--shadow-sheet)',
          paddingBottom: keyboard.isOpen
            ? '12px'
            : 'calc(20px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          color: 'var(--m-ink)',
        }}
      >
        {/* Draggable Grabber + Top Bar */}
        <div
          data-sheet-drag-zone="header"
          style={{ display: 'flex', flexDirection: 'column', flexShrink: 0, touchAction: 'none' }}
        >
        <div
          style={{
            width: 36,
            height: 4,
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--m-ink-3)',
            opacity: 0.4,
            margin: '9px auto 2px',
            flexShrink: 0,
          }}
        />

        {/* Top Bar */}
        <div
          style={{
            padding: '6px 18px 10px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            data-testid="info-sheet-close"
            className="mobile-circle-btn"
            aria-label={zh ? '关闭' : 'Close'}
            onClick={onClose}
          >
            <X size={16} />
          </button>

          <span style={{ fontSize: 15.5, fontWeight: 600, color: 'var(--m-ink)' }}>
            {zh ? '项目与主机' : 'Project & Host'}
          </span>

          <span style={{ width: 36 }} />
        </div>
        </div>

        {/* Body */}
        <div
          className="scrollbar-hidden"
          style={{
            padding: '4px 18px 14px',
            overflowY: 'auto',
            overscrollBehaviorY: 'contain',
            WebkitOverflowScrolling: 'touch',
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
          }}
        >
          {/* Centered Orb + Title + Circular Quick Actions */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 10,
              padding: '4px 0 6px',
            }}
          >
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                border: '1px solid var(--m-line)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--m-ink)',
              }}
            >
              <DuduSmileGlyph size={20} />
            </div>

            <div style={{ fontSize: 18, fontWeight: 600, color: 'var(--m-ink)' }}>
              {pmTitle || activeHost?.name || 'dudu'}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {onOpenThreads && (
                <button
                  type="button"
                  className="mobile-circle-btn"
                  title={zh ? '工作线程' : 'Threads'}
                  onClick={() => {
                    onClose();
                    onOpenThreads();
                  }}
                >
                  <GitBranch size={15} />
                </button>
              )}

              <button
                type="button"
                data-testid="mobile-theme-toggle"
                className="mobile-circle-btn"
                aria-label={zh ? '切换外观模式' : 'Toggle theme'}
                title={isLight ? 'Switch to Dark' : 'Switch to Light'}
                onClick={onToggleTheme}
              >
                {isLight ? <Moon size={15} /> : <Sun size={15} />}
              </button>

              <button
                type="button"
                data-testid="mobile-lang-toggle"
                className="mobile-circle-btn"
                aria-label={zh ? '切换语言' : 'Switch language'}
                onClick={onToggleLang}
                style={{ fontSize: 12, fontWeight: 600 }}
              >
                {zh ? 'EN' : '中'}
              </button>

              <button
                type="button"
                data-testid="info-open-tokens-btn"
                className="mobile-circle-btn"
                aria-label={zh ? 'Token 用量' : 'Token Usage'}
                onClick={() => {
                  onClose();
                  onOpenTokens(targetTokenScope);
                }}
              >
                <BarChart3 size={15} />
              </button>

              <button
                type="button"
                data-testid="mobile-refresh-btn"
                className="mobile-circle-btn"
                aria-label={zh ? '刷新同步' : 'Refresh'}
                onClick={() => void handleTriggerRefresh()}
              >
                <RefreshCw size={15} className={refreshing ? 'spinner' : ''} />
              </button>
            </div>
          </div>

          {/* 44px Key-Value Hairline Rows */}
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <div
              style={{
                fontSize: 12.5,
                fontWeight: 500,
                color: 'var(--m-ink-3)',
                paddingBottom: 6,
              }}
            >
              {zh ? '运行与外观' : 'Runtime & Appearance'}
            </div>

            {pm && <div
              style={{
                height: 44,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: '1px solid var(--m-line)',
                fontSize: 14,
              }}
            >
              <span style={{ color: 'var(--m-ink-2)' }}>
                {zh ? '协调模型' : 'Coordinator Model'}
              </span>
              <span className="font-mono" style={{ color: 'var(--m-ink)', fontWeight: 500 }}>
                {coordModel}
              </span>
            </div>}
            {pm && pmStatusReady && (
              <div
                style={{
                  padding: '12px 0',
                  borderBottom: '1px solid var(--m-line)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <PmModelSwitch
                  mobile
                  pm={pm}
                  pmTerm={pmTerm}
                  profiles={profiles}
                  lang={lang}
                  onRefresh={onRefreshAdvisorState ?? onRefresh}
                />
              </div>
            )}

            <div
              style={{
                height: 44,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: '1px solid var(--m-line)',
                fontSize: 14,
              }}
            >
              <span style={{ color: 'var(--m-ink-2)' }}>
                {zh ? '连接网关' : 'Connected Gateway'}
              </span>
              <span style={{ color: 'var(--m-ink)', fontWeight: 500 }}>{hostGatewayLabel}</span>
            </div>

            {pm && <div
              style={{
                height: 44,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: '1px solid var(--m-line)',
                fontSize: 14,
              }}
            >
              <span style={{ color: 'var(--m-ink-2)' }}>
                {zh ? '当前上下文' : 'Context Window'}
              </span>
              <span
                className="font-mono tabular-nums"
                style={{ color: 'var(--m-ink)', fontWeight: 500 }}
              >
                {ctxValue}
              </span>
            </div>}

            <button
              type="button"
              className="m-press-row"
              onClick={onToggleTheme}
              style={{
                height: 44,
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: '1px solid var(--m-line)',
                fontSize: 14,
              }}
            >
              <span style={{ color: 'var(--m-ink-2)' }}>
                {zh ? '外观模式' : 'Appearance'}
              </span>
              <span style={{ color: 'var(--m-ink)', fontWeight: 500 }}>
                {isLight
                  ? zh
                    ? '浅色 (Light)'
                    : 'Light'
                  : zh
                    ? '深色 (Dark)'
                    : 'Dark'}
              </span>
            </button>

            <button
              type="button"
              data-testid="info-switch-host-btn"
              className="m-press-row"
              onClick={() => {
                onClose();
                onOpenHostSwitcher();
              }}
              style={{
                height: 44,
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: '1px solid var(--m-line)',
                fontSize: 14,
              }}
            >
              <span style={{ color: 'var(--m-ink-2)' }}>
                {zh ? '切换或配对主机' : 'Switch or Pair Host'}
              </span>
              <span
                style={{
                  color: 'var(--m-ink)',
                  fontWeight: 500,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                }}
              >
                <span>{activeHost?.name || (zh ? '去配对' : 'Pair')}</span>
                <ChevronRight size={15} style={{ color: 'var(--m-ink-3)' }} />
              </span>
            </button>
          </div>

          {/* Advisor Configuration Section (Project / Global Parity with Desktop) */}
          <div ref={advisorSectionRef}>
            <AdvisorConfigSection
              pm={pm}
              projectSlug={pm ? resolveMobilePmSlug(pm) : undefined}
              globalAdvisor={globalAdvisor}
              profiles={profiles}
              lang={lang}
              variant="mobile"
              highlighted={advisorHighlighted}
              focusSelectNonce={advisorFocusNonce}
              onRefreshState={onRefreshAdvisorState ?? onRefresh}
              onPatchedPmAdvisor={onPatchedPmAdvisor}
            />
          </div>

          {/* Compact Today Token Summary Card -> Drills into MobileTokensSheet */}
          <button
            type="button"
            data-testid="info-token-summary-card"
            className="m-press-card"
            onClick={() => {
              onClose();
              onOpenTokens(targetTokenScope);
            }}
            style={{
              padding: '13px 14px',
              borderRadius: 'var(--radius-2xl)',
              backgroundColor: 'var(--m-surface)',
              border: '1px solid var(--m-line-strong)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              textAlign: 'left',
              width: '100%',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
              <span style={{ fontSize: 12, color: 'var(--m-ink-2)' }}>
                {zh
                  ? `今日估算费用与用量${pmTitle ? ` (${pmTitle})` : ''}`
                  : `Today's Est. Cost & Usage${pmTitle ? ` (${pmTitle})` : ''}`}
              </span>
              <span
                className="font-mono tabular-nums"
                style={{ fontSize: 15.5, fontWeight: 600, color: 'var(--m-ink)' }}
              >
                {formatUsd(todaySummary.estimated_cost_usd)} ·{' '}
                {formatTokens(todaySummary.weighted_tokens)} {zh ? '有效' : 'eff'}
              </span>
              <span
                className="font-mono tabular-nums"
                style={{ fontSize: 11.5, color: 'var(--m-ink-2)' }}
              >
                {zh ? '原始' : 'Raw'} {formatTokens(todaySummary.total_tokens)} ·{' '}
                {formatPct(todaySummary.cache_hit_rate, 1)} {zh ? '缓存命中' : 'cache hit'}
              </span>
            </div>

            <span
              style={{
                fontSize: 12.5,
                color: 'var(--m-ink-2)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 2,
                flexShrink: 0,
              }}
            >
              <span>{zh ? '明细' : 'Details'}</span>
              <ChevronRight size={14} />
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};

export default MobileProjectInfoSheet;
