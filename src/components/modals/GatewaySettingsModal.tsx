import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Bell,
  Check,
  Copy,
  Eye,
  EyeOff,
  Globe,
  Laptop,
  Loader2,
  Minus,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Send,
  ShieldAlert,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Wifi,
  X,
} from 'lucide-react';
import tauriBridge, {
  type GatewayUrlValidationErrorCode,
  validateAndNormalizeGatewayUrl,
} from '../../bridge/tauri';
import {
  DEFAULT_PUSH_CONFIG,
  classifyGatewayClientActivity,
  formatGatewayDateTime,
  formatGatewayListenEndpoint,
  normalizeGatewayStatusPayload,
} from '../../bridge/gatewayStatus';
import type {
  GatewayStatusPayload,
  PairCodeInfo,
  PushChannelKind,
  PushConfig,
  PushConfigSaveInput,
  PushSecretFieldUpdate,
  RemoteConnectionStatus,
  RemoteHostProfile,
} from '../../bridge/types';
import {
  APP_ZOOM_DEFAULT,
  APP_ZOOM_MAX,
  APP_ZOOM_MIN,
  formatAppZoomPercent,
  formatAppZoomShortcuts,
  formatWorkbenchShortcut,
  isMacDesktopPlatform,
  t,
} from '../../domain';
import { isLoopbackHost, ot } from '../../domain/onboarding';
import { useApp } from '../../state/AppContext';
import { buildQrSvgPath, encodeQrMatrix } from './qrCodeSvg';

export interface GatewaySettingsModalProps {
  open: boolean;
  onClose: () => void;
  initialTab?: 'pairing' | 'push' | 'preferences';
}

type SettingsTab = 'pairing' | 'push' | 'preferences';

function useOptionalAppContext() {
  try {
    return useApp();
  } catch {
    return null;
  }
}

function formatPairCodeDisplay(code: string): string {
  const clean = String(code ?? '').replace(/\s+/g, '');
  if (clean.length === 8) {
    return `${clean.slice(0, 4)} ${clean.slice(4)}`;
  }
  return code;
}

function redactPushSecretFromError(message: string, drafts: Array<string | null | undefined>): string {
  let out = message;
  for (const secret of drafts) {
    const clean = secret?.trim();
    if (clean && clean.length >= 4) {
      out = out.split(clean).join('[redacted]');
    }
  }
  return out;
}

function formatRemainingTime(remainingMs: number, zh: boolean): string {
  if (remainingMs <= 0) {
    return zh ? '已过期' : 'Expired';
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function connectionStatusBadge(status: RemoteConnectionStatus, zh: boolean): {
  label: string;
  color: string;
  bg: string;
} {
  switch (status) {
    case 'local':
      return {
        label: zh ? '本机守护进程' : 'Local Host',
        color: 'var(--ansi2)',
        bg: 'color-mix(in srgb, var(--ansi2) 15%, transparent)',
      };
    case 'connected':
      return {
        label: zh ? '已连接远程网关' : 'Connected',
        color: 'var(--ansi2)',
        bg: 'color-mix(in srgb, var(--ansi2) 15%, transparent)',
      };
    case 'polling':
      return {
        label: zh ? '慢速同步中（轮询）' : 'Syncing (polling fallback)',
        color: 'var(--ansi3)',
        bg: 'color-mix(in srgb, var(--ansi3) 16%, transparent)',
      };
    case 'connecting':
    case 'reconnecting':
      return {
        label: status === 'connecting' ? (zh ? '连接中…' : 'Connecting…') : zh ? '重连中…' : 'Reconnecting…',
        color: 'var(--ansi3)',
        bg: 'color-mix(in srgb, var(--ansi3) 16%, transparent)',
      };
    case 'unauthorized':
      return {
        label: zh ? '凭证失效 · 需重新配对' : 'Unauthorized · Re-pair',
        color: 'var(--ansi1)',
        bg: 'color-mix(in srgb, var(--ansi1) 16%, transparent)',
      };
    case 'offline':
    default:
      return {
        label: zh ? '离线' : 'Offline',
        color: 'var(--dim)',
        bg: 'var(--raised)',
      };
  }
}

function QrCodeCanvas({ value, size = 164 }: { value: string; size?: number }) {
  const rendered = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(value, 'M');
      return buildQrSvgPath(matrix.modules, 3);
    } catch {
      return null;
    }
  }, [value]);

  if (!rendered) {
    return (
      <div
        style={{
          width: size,
          height: size,
          borderRadius: 'var(--radius-card)',
          backgroundColor: 'var(--qr-bg)',
          color: 'var(--qr-fg)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 11,
          padding: 12,
          textAlign: 'center',
        }}
      >
        QR payload exceeds capacity
      </div>
    );
  }

  return (
    <div
      style={{
        padding: 8,
        borderRadius: 'var(--radius-card)',
        backgroundColor: 'var(--qr-bg)',
        boxShadow: 'var(--qr-shadow)',
        display: 'inline-flex',
        flexShrink: 0,
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${rendered.viewBoxSize} ${rendered.viewBoxSize}`}
        shapeRendering="crispEdges"
        role="img"
        aria-label="dudu Pairing QR Code"
        style={{ display: 'block' }}
      >
        <rect width={rendered.viewBoxSize} height={rendered.viewBoxSize} fill="var(--qr-bg)" />
        <path d={rendered.pathData} fill="var(--qr-fg)" />
      </svg>
    </div>
  );
}

function ToggleSwitch({
  checked,
  onChange,
  disabled,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{
        width: 38,
        height: 22,
        borderRadius: 'var(--radius-pill)',
        padding: 2,
        backgroundColor: checked ? 'var(--accent)' : 'var(--raised)',
        border: `1px solid ${checked ? 'var(--accent)' : 'var(--border)'}`,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: checked ? 'flex-end' : 'flex-start',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
        transition: 'background-color 150ms ease, border-color 150ms ease',
        flexShrink: 0,
      }}
    >
      <span
        style={{
          width: 16,
          height: 16,
          borderRadius: '50%',
          backgroundColor: checked ? 'var(--accent-fg)' : 'var(--foreground)',
          boxShadow: 'var(--shadow-control)',
        }}
      />
    </button>
  );
}

export function GatewaySettingsModal({
  open,
  onClose,
  initialTab = 'pairing',
}: GatewaySettingsModalProps) {
  const appCtx = useOptionalAppContext();
  const zh = (appCtx?.lang ?? 'zh') === 'zh';

  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const isMobileRuntime = tauriBridge.isIosOrMobilePlatform();
  const canControlAppZoom = appCtx
    ? appCtx.appZoomSupported
    : tauriBridge.isDesktopAppZoomSupported();
  const currentAppZoom = appCtx?.appZoom ?? APP_ZOOM_DEFAULT;
  const appZoomPercentLabel = formatAppZoomPercent(currentAppZoom);
  const canZoomOut = currentAppZoom > APP_ZOOM_MIN + 0.005;
  const canZoomIn = currentAppZoom < APP_ZOOM_MAX - 0.005;
  const isDefaultZoom = Math.abs(currentAppZoom - APP_ZOOM_DEFAULT) < 0.005;
  // Quick setup drives this machine's agents and gateway: desktop host only.
  const canOpenQuickSetup =
    tauriBridge.isTauri() && !isMobileRuntime && !tauriBridge.isRemoteModeActive();
  const [status, setStatus] = useState<GatewayStatusPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  // Gateway form state
  const [enabled, setEnabled] = useState<boolean>(false);
  const [bindHost, setBindHost] = useState<string>('127.0.0.1');
  const [portInput, setPortInput] = useState<string>('7341');
  const [publicOrigin, setPublicOrigin] = useState<string>('');
  const [hostName, setHostName] = useState<string>('');
  const [savingGateway, setSavingGateway] = useState<boolean>(false);
  const [gatewaySavedHint, setGatewaySavedHint] = useState<string>('');

  // Pairing QR & countdown state
  const [pairCode, setPairCode] = useState<PairCodeInfo | null>(null);
  const [creatingCode, setCreatingCode] = useState<boolean>(false);
  const [copiedUri, setCopiedUri] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(null);
  const [confirmingRemoveHostId, setConfirmingRemoveHostId] = useState<string | null>(null);
  const [removingHostId, setRemovingHostId] = useState<string | null>(null);
  const [removeHostNotice, setRemoveHostNotice] = useState<string>('');

  // Remote host switcher & pairing client state
  const [remoteHosts, setRemoteHosts] = useState<RemoteHostProfile[]>(() =>
    tauriBridge.listRemoteHosts(),
  );
  const [activeHostId, setActiveHostIdState] = useState<string>(() =>
    tauriBridge.getActiveHostId(),
  );
  const [connStatus, setConnStatus] = useState<RemoteConnectionStatus>(() =>
    tauriBridge.getConnectionStatus(),
  );
  const [showAddRemote, setShowAddRemote] = useState<boolean>(false);
  const [remoteUrlOrLink, setRemoteUrlOrLink] = useState<string>('');
  const [remoteCodeInput, setRemoteCodeInput] = useState<string>('');
  const [remoteDeviceName, setRemoteDeviceName] = useState<string>('dudu Desktop');
  const [pairingRemote, setPairingRemote] = useState<boolean>(false);
  const [editingHostId, setEditingHostId] = useState<string | null>(null);
  const [editHostName, setEditHostName] = useState<string>('');
  const [editHostUrl, setEditHostUrl] = useState<string>('');
  const [editHostError, setEditHostError] = useState<string>('');

  // Push alerts state (explicit 3-state keep / replace / clear for secret URLs)
  const [pushForm, setPushForm] = useState<PushConfig>(DEFAULT_PUSH_CONFIG);
  const [barkSecretMode, setBarkSecretMode] = useState<'keep' | 'replace' | 'clear'>('keep');
  const [barkSecretDraft, setBarkSecretDraft] = useState<string>('');
  const [webhookSecretMode, setWebhookSecretMode] = useState<'keep' | 'replace' | 'clear'>('keep');
  const [webhookSecretDraft, setWebhookSecretDraft] = useState<string>('');
  const [showBarkUrl, setShowBarkUrl] = useState<boolean>(false);
  const [showWebhookUrl, setShowWebhookUrl] = useState<boolean>(false);
  const [savingPush, setSavingPush] = useState<boolean>(false);
  const [testingPush, setTestingPush] = useState<boolean>(false);
  const [pushFeedback, setPushFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const hydrateFromStatus = useCallback((rawNext: GatewayStatusPayload) => {
    const next = normalizeGatewayStatusPayload(rawNext);
    setStatus(next);
    setEnabled(next.enabled);
    setBindHost(next.bindHost || '127.0.0.1');
    setPortInput(String(next.port || 7341));
    setPublicOrigin(next.publicOrigin ?? '');
    setHostName(next.hostName ?? '');
    setPairCode(next.activePairCode ?? null);
    setNowMs(Date.now());
    if (next.pushConfig) {
      setPushForm({
        ...DEFAULT_PUSH_CONFIG,
        ...next.pushConfig,
      });
    }
    setBarkSecretMode('keep');
    setBarkSecretDraft('');
    setWebhookSecretMode('keep');
    setWebhookSecretDraft('');
  }, []);

  const loadGatewayStatus = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await tauriBridge.gatewayStatus();
      hydrateFromStatus(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [hydrateFromStatus]);

  useEffect(() => {
    setShowBarkUrl(false);
    setShowWebhookUrl(false);
    setBarkSecretMode('keep');
    setBarkSecretDraft('');
    setWebhookSecretMode('keep');
    setWebhookSecretDraft('');
    if (!open) return;
    setActiveTab(initialTab);
    setGatewaySavedHint('');
    setPushFeedback(null);
    setConfirmingRevokeId(null);
    setConfirmingRemoveHostId(null);
    setRemoveHostNotice('');
    setRemoteHosts(tauriBridge.listRemoteHosts());
    setActiveHostIdState(tauriBridge.getActiveHostId());
    setConnStatus(tauriBridge.getConnectionStatus());
    void loadGatewayStatus();
  }, [open, initialTab, loadGatewayStatus]);

  useEffect(() => {
    if (!open) return;
    const unsub = tauriBridge.onConnectionStatusChange((next) => {
      setConnStatus(next);
    });
    return unsub;
  }, [open]);

  // Live 1s countdown ticker while an active pairing code is displayed
  useEffect(() => {
    if (!open || !pairCode) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, pairCode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (confirmingRevokeId || confirmingRemoveHostId) {
          setConfirmingRevokeId(null);
          setConfirmingRemoveHostId(null);
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose, confirmingRevokeId, confirmingRemoveHostId]);

  const bindAddressOptions = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ value: string; label: string; tag?: string }> = [];
    const pushOpt = (value: string, label: string, tag?: string) => {
      if (!value || seen.has(value)) return;
      seen.add(value);
      items.push({ value, label, tag });
    };

    for (const iface of status?.interfaces ?? []) {
      if (iface.kind === 'tailscale' || iface.ip.startsWith('100.')) {
        pushOpt(
          iface.ip,
          `${iface.ip} (${iface.name} · Tailscale)`,
          'Tailscale',
        );
      } else if (iface.kind === 'lan') {
        pushOpt(
          iface.ip,
          `${iface.ip} (${iface.name} · ${zh ? '局域网' : 'LAN'})`,
          'LAN',
        );
      } else if (iface.ip !== '127.0.0.1') {
        pushOpt(iface.ip, `${iface.ip} (${iface.name})`, iface.kind);
      }
    }

    pushOpt(
      '127.0.0.1',
      zh ? '127.0.0.1（仅本机反代 / Cloudflare Tunnel）' : '127.0.0.1 (Reverse-Proxy-Only)',
      'Loopback',
    );
    pushOpt(
      '0.0.0.0',
      zh ? '0.0.0.0（监听全部网卡 · Tailscale + 局域网）' : '0.0.0.0 (All Interfaces)',
      'All',
    );

    if (bindHost && !seen.has(bindHost)) {
      pushOpt(bindHost, bindHost);
    }

    return items;
  }, [status?.interfaces, bindHost, zh]);

  const effectiveBindHost = bindHost.trim() || '127.0.0.1';
  const effectivePublicOrigin = publicOrigin.trim();
  const isLoopbackPairBlocked = isLoopbackHost(effectiveBindHost) && !effectivePublicOrigin;

  const quickSwitchCandidates = useMemo(() => {
    const out: Array<{ ip: string; kind: 'tailscale' | 'lan'; label: string }> = [];
    let hasTs = false;
    let hasLan = false;
    for (const iface of status?.interfaces ?? []) {
      if (!iface?.ip || isLoopbackHost(iface.ip)) continue;
      if (!hasTs && (iface.kind === 'tailscale' || iface.ip.startsWith('100.'))) {
        hasTs = true;
        out.push({
          ip: iface.ip,
          kind: 'tailscale',
          label: zh ? `切换至 Tailscale (${iface.ip})` : `Switch to Tailscale (${iface.ip})`,
        });
      } else if (!hasLan && iface.kind === 'lan') {
        hasLan = true;
        out.push({
          ip: iface.ip,
          kind: 'lan',
          label: zh ? `切换至局域网 (${iface.ip})` : `Switch to LAN (${iface.ip})`,
        });
      }
    }
    return out;
  }, [status?.interfaces, zh]);

  const handleSaveGateway = useCallback(
    async (overrideEnabled?: boolean, overrideBindHost?: string) => {
      const nextEnabled = overrideEnabled ?? enabled;
      const nextBindHost = (overrideBindHost ?? bindHost).trim() || '127.0.0.1';
      const parsedPort = Math.max(1024, Math.min(65535, Number(portInput) || 7341));
      setSavingGateway(true);
      setErrorMsg('');
      setGatewaySavedHint('');
      try {
        const updated = await tauriBridge.gatewayConfigure({
          enabled: nextEnabled,
          bindHost: nextBindHost,
          port: parsedPort,
          publicOrigin: publicOrigin.trim() || null,
          hostName: hostName.trim() || null,
        });
        hydrateFromStatus(updated);
        setGatewaySavedHint(zh ? '网关配置已生效' : 'Gateway configuration applied');
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingGateway(false);
      }
    },
    [enabled, portInput, bindHost, publicOrigin, hostName, hydrateFromStatus, zh],
  );

  const handleGeneratePairCode = useCallback(async () => {
    const cleanBind = bindHost.trim() || '127.0.0.1';
    const cleanOrigin = publicOrigin.trim();
    if (isLoopbackHost(cleanBind) && !cleanOrigin) {
      setErrorMsg(
        zh
          ? '当前网关仅监听 127.0.0.1 且未填写公网 / 隧道地址，手机无法连接。请先选择 Tailscale 或局域网地址（或填写公网隧道地址）后再生成配对码。'
          : 'Gateway is bound to 127.0.0.1 without a Public Origin URL, so phones cannot connect. Select a Tailscale or LAN bind address (or enter a Public Origin URL) first.',
      );
      return;
    }
    setCreatingCode(true);
    setErrorMsg('');
    try {
      const parsedPort = Math.max(1024, Math.min(65535, Number(portInput) || 7341));
      const cleanHostName = hostName.trim();
      const hasUnsavedConfig =
        !status ||
        !status.enabled ||
        cleanBind !== (status.bindHost || '127.0.0.1') ||
        parsedPort !== (status.port || 7341) ||
        (cleanOrigin || null) !== (status.publicOrigin?.trim() || null) ||
        cleanHostName !== (status.hostName?.trim() || '');
      if (!enabled || hasUnsavedConfig) {
        const updated = await tauriBridge.gatewayConfigure({
          enabled: true,
          bindHost: cleanBind,
          port: parsedPort,
          publicOrigin: cleanOrigin || null,
          hostName: cleanHostName || null,
        });
        hydrateFromStatus(updated);
      }
      const codeInfo = await tauriBridge.gatewayCreatePairCode(300);
      setPairCode(codeInfo);
      setNowMs(Date.now());
      setCopiedUri(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingCode(false);
    }
  }, [enabled, status, portInput, bindHost, publicOrigin, hostName, hydrateFromStatus, zh]);

  const handleCopyUri = useCallback(async () => {
    if (!pairCode?.uri) return;
    try {
      await navigator.clipboard?.writeText(pairCode.uri);
      setCopiedUri(true);
      window.setTimeout(() => setCopiedUri(false), 1800);
    } catch {
      // Clipboard blocked in non-secure context
    }
  }, [pairCode?.uri]);

  const handleRevokeDevice = useCallback(
    async (deviceId: string) => {
      setRevokingId(deviceId);
      setErrorMsg('');
      try {
        const updated = await tauriBridge.gatewayRevokeDevice(deviceId);
        hydrateFromStatus(updated);
        setConfirmingRevokeId((cur) => (cur === deviceId ? null : cur));
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setRevokingId(null);
      }
    },
    [hydrateFromStatus],
  );

  const handleSwitchHost = useCallback(
    (targetId: string) => {
      tauriBridge.setActiveHostId(targetId);
      setActiveHostIdState(tauriBridge.getActiveHostId());
      setConnStatus(tauriBridge.getConnectionStatus());
      void appCtx?.refreshAll();
      void appCtx?.refreshRemote({ reset: true });
    },
    [appCtx],
  );

  const handleStartEditRemoteHost = useCallback(
    (host: RemoteHostProfile) => {
      if (editingHostId === host.id) {
        setEditingHostId(null);
        setEditHostError('');
        return;
      }
      setConfirmingRemoveHostId(null);
      setEditingHostId(host.id);
      setEditHostName(host.name);
      setEditHostUrl(host.baseUrl);
      setEditHostError('');
    },
    [editingHostId],
  );

  const handleCancelEditRemoteHost = useCallback(() => {
    setEditingHostId(null);
    setEditHostError('');
  }, []);

  const handleSaveEditRemoteHost = useCallback(
    (host: RemoteHostProfile) => {
      const cleanName = editHostName.trim();
      if (!cleanName) {
        setEditHostError(zh ? '请输入主机展示名称' : 'Enter a display name for this host.');
        return;
      }
      const checked = validateAndNormalizeGatewayUrl(editHostUrl);
      if (!checked.ok) {
        const formatErr = (code: GatewayUrlValidationErrorCode) => {
          if (code === 'empty') return zh ? '请输入主机地址或 IP' : 'Enter a gateway address or IP.';
          if (code === 'invalid_scheme') {
            return zh ? '协议仅支持 http:// 或 https://' : 'Only http:// and https:// URLs are supported.';
          }
          if (code === 'invalid_port') {
            return zh ? '端口号必须在 1–65535 之间' : 'Port must be a number between 1 and 65535.';
          }
          return zh
            ? '主机地址格式无效（示例：100.64.2.10 或 http://192.168.1.8:7341）'
            : 'Invalid host or IP address (e.g. 100.64.2.10 or http://192.168.1.8:7341).';
        };
        setEditHostError(formatErr(checked.code));
        return;
      }

      try {
        const prevUrl = host.baseUrl;
        const updated = tauriBridge.updateRemoteHost(host.id, {
          name: cleanName,
          baseUrl: checked.url,
        });
        setRemoteHosts(tauriBridge.listRemoteHosts());
        const currentActive = tauriBridge.getActiveHostId();
        setActiveHostIdState(currentActive);
        setConnStatus(tauriBridge.getConnectionStatus());
        setEditingHostId(null);
        setEditHostError('');
        if (currentActive === host.id) {
          void appCtx?.refreshAll();
          void appCtx?.refreshRemote({ reset: updated.baseUrl !== prevUrl });
        }
      } catch (err) {
        setEditHostError(err instanceof Error ? err.message : String(err));
      }
    },
    [editHostName, editHostUrl, zh, appCtx],
  );

  const handleRemoveRemoteHost = useCallback(
    async (target: RemoteHostProfile) => {
      if (removingHostId) return;
      setRemovingHostId(target.id);
      setRemoveHostNotice('');
      if (editingHostId === target.id) {
        setEditingHostId(null);
        setEditHostError('');
      }
      try {
        const res = await tauriBridge.unpairAndRemoveRemoteHost(target.id);
        setConfirmingRemoveHostId((cur) => (cur === target.id ? null : cur));
        setRemoteHosts(tauriBridge.listRemoteHosts());
        setActiveHostIdState(tauriBridge.getActiveHostId());
        setConnStatus(tauriBridge.getConnectionStatus());
        if (!res.remoteRevoked && (res.reason === 'offline' || res.reason === 'unsupported')) {
          setRemoveHostNotice(
            zh
              ? `已移除「${target.name}」，但当前未能联系到主机吊销令牌，建议回到主机端手动吊销。`
              : `Removed "${target.name}" locally, but could not reach the host to revoke its token. Revoke this device on the host when online.`,
          );
        }
        void appCtx?.refreshAll();
      } finally {
        setRemovingHostId(null);
      }
    },
    [appCtx, editingHostId, removingHostId, zh],
  );

  const handleRemoteInputChange = useCallback((val: string) => {
    setRemoteUrlOrLink(val);
    if (/^dudu:/i.test(val.trim())) {
      const parsed = tauriBridge.parseDuduDeepLink(val.trim());
      if (parsed && parsed.kind === 'pair') {
        setRemoteUrlOrLink(parsed.url);
        setRemoteCodeInput(parsed.code);
        return;
      }
    }
  }, []);

  const handlePairRemoteHost = useCallback(async () => {
    setErrorMsg('');
    let url = remoteUrlOrLink.trim();
    let code = remoteCodeInput.replace(/\s+/g, '').trim();
    if (/^dudu:/i.test(url)) {
      const parsed = tauriBridge.parseDuduDeepLink(url);
      if (parsed && parsed.kind === 'pair') {
        url = parsed.url;
        code = code || parsed.code;
      }
    }
    if (!url || !code) {
      setErrorMsg(
        zh
          ? '请填写远程主机地址和 8 位配对码（或直接粘贴 dudu://pair?... 链接）'
          : 'Enter Gateway URL and 8-digit pairing code (or paste a dudu://pair?... link)',
      );
      return;
    }

    setPairingRemote(true);
    try {
      const profile = await tauriBridge.pairWithGateway(
        url,
        code,
        remoteDeviceName.trim() || 'dudu Desktop',
      );
      setRemoteHosts(tauriBridge.listRemoteHosts());
      setActiveHostIdState(profile.id);
      setConnStatus(tauriBridge.getConnectionStatus());
      setShowAddRemote(false);
      setRemoteUrlOrLink('');
      setRemoteCodeInput('');
      void appCtx?.refreshAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPairingRemote(false);
    }
  }, [remoteUrlOrLink, remoteCodeInput, remoteDeviceName, zh, appCtx]);

  const buildPushSaveInput = useCallback((): PushConfigSaveInput => {
    const toUpdate = (
      mode: 'keep' | 'replace' | 'clear',
      draft: string,
    ): PushSecretFieldUpdate => {
      if (mode === 'clear') return { mode: 'clear' };
      if (mode === 'replace') {
        const clean = draft.trim();
        return clean ? { mode: 'replace', value: clean } : { mode: 'keep' };
      }
      return { mode: 'keep' };
    };

    return {
      enabled: pushForm.enabled,
      quietWhenFocusedSecs: pushForm.quietWhenFocusedSecs,
      notifyBlocked: pushForm.notifyBlocked,
      notifyPmDialog: pushForm.notifyPmDialog,
      notifyPmReply: pushForm.notifyPmReply,
      channel: pushForm.channel,
      ntfyUrl: pushForm.ntfyUrl ?? null,
      ntfyTopic: pushForm.ntfyTopic ?? null,
      barkUrlUpdate: toUpdate(barkSecretMode, barkSecretDraft),
      webhookUrlUpdate: toUpdate(webhookSecretMode, webhookSecretDraft),
    };
  }, [pushForm, barkSecretMode, barkSecretDraft, webhookSecretMode, webhookSecretDraft]);

  const handleSavePush = useCallback(async () => {
    setSavingPush(true);
    setPushFeedback(null);
    const activeDrafts = [barkSecretDraft, webhookSecretDraft];
    try {
      const payload = buildPushSaveInput();
      const updated = await tauriBridge.gatewaySavePushConfig(payload);
      if (updated) {
        hydrateFromStatus(updated);
      }
      setShowBarkUrl(false);
      setShowWebhookUrl(false);
      setPushFeedback({
        ok: true,
        text: zh ? '离线推送配置已保存' : 'Push notification settings saved',
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      setPushFeedback({
        ok: false,
        text: redactPushSecretFromError(rawMsg, activeDrafts),
      });
    } finally {
      setSavingPush(false);
    }
  }, [buildPushSaveInput, barkSecretDraft, webhookSecretDraft, hydrateFromStatus, zh]);

  const handleTestPush = useCallback(async () => {
    setTestingPush(true);
    setPushFeedback(null);
    const activeDrafts = [barkSecretDraft, webhookSecretDraft];
    try {
      const payload = buildPushSaveInput();
      const updated = await tauriBridge.gatewaySavePushConfig(payload);
      if (updated) {
        hydrateFromStatus(updated);
      }
      setShowBarkUrl(false);
      setShowWebhookUrl(false);
      const res = await tauriBridge.gatewayTestPush();
      setPushFeedback({
        ok: res.ok,
        text: redactPushSecretFromError(
          res.message ||
            (res.ok
              ? zh
                ? '测试推送已发送，请检查手机通知'
                : 'Test push sent! Check your phone.'
              : zh
                ? '测试推送失败'
                : 'Test push failed'),
          activeDrafts,
        ),
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      setPushFeedback({
        ok: false,
        text: redactPushSecretFromError(rawMsg, activeDrafts),
      });
    } finally {
      setTestingPush(false);
    }
  }, [buildPushSaveInput, barkSecretDraft, webhookSecretDraft, hydrateFromStatus, zh]);

  if (!open) return null;

  const badge = connectionStatusBadge(connStatus, zh);
  const remainingPairMs = pairCode ? pairCode.expiresAtMs - nowMs : 0;
  const isPairExpired = Boolean(pairCode && remainingPairMs <= 0);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="dudu-gateway-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1050,
        backgroundColor: 'var(--scrim)',
        backdropFilter: 'blur(5px)',
        WebkitBackdropFilter: 'blur(5px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 18,
      }}
    >
      <div
        className="animate-fade-in"
        style={{
          width: '100%',
          maxWidth: 640,
          maxHeight: '88vh',
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-2xl)',
          boxShadow: 'var(--shadow-float)',
          color: 'var(--foreground)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '15px 20px 12px',
            borderBottom: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span
              style={{
                width: 32,
                height: 32,
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'var(--raised)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--accent)',
                flexShrink: 0,
              }}
            >
              <Smartphone size={16} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2
                  id="dudu-gateway-modal-title"
                  style={{ margin: 0, fontSize: 15.5, fontWeight: 600 }}
                >
                  {zh ? '远程网关与手机连接' : 'Mobile Gateway & Push Alerts'}
                </h2>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    padding: '2px 8px',
                    borderRadius: 'var(--radius-pill)',
                    color: badge.color,
                    backgroundColor: badge.bg,
                  }}
                >
                  {badge.label}
                </span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 2 }}>
                {zh
                  ? '通过 Tailscale / Cloudflare Tunnel 安全连接 iPhone，并在后台接收待拍板推送'
                  : 'Pair dudu iOS over Tailscale / Cloudflare Tunnel and receive background alerts'}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={zh ? '关闭' : 'Close'}
            style={{
              width: 28,
              height: 28,
              borderRadius: 'var(--radius-md)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--muted)',
              flexShrink: 0,
            }}
          >
            <X size={15} />
          </button>
        </div>

        {/* Tab Bar */}
        <div
          role="tablist"
          style={{
            display: 'flex',
            gap: 6,
            padding: '8px 20px',
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--background)',
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'pairing'}
            onClick={() => setActiveTab('pairing')}
            style={{
              height: 31,
              padding: '0 12px',
              borderRadius: 'var(--radius-lg)',
              fontSize: 12.5,
              fontWeight: activeTab === 'pairing' ? 600 : 500,
              backgroundColor: activeTab === 'pairing' ? 'var(--raised)' : 'transparent',
              color: activeTab === 'pairing' ? 'var(--foreground)' : 'var(--muted)',
              border:
                activeTab === 'pairing' ? '1px solid var(--border)' : '1px solid transparent',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <QrCode size={13.5} />
            <span>{zh ? '手机配对与网关' : 'Mobile Pairing & Gateway'}</span>
          </button>

          <button
            type="button"
            role="tab"
            data-testid="settings-tab-push"
            aria-selected={activeTab === 'push'}
            onClick={() => setActiveTab('push')}
            style={{
              height: 31,
              padding: '0 12px',
              borderRadius: 'var(--radius-lg)',
              fontSize: 12.5,
              fontWeight: activeTab === 'push' ? 600 : 500,
              backgroundColor: activeTab === 'push' ? 'var(--raised)' : 'transparent',
              color: activeTab === 'push' ? 'var(--foreground)' : 'var(--muted)',
              border: activeTab === 'push' ? '1px solid var(--border)' : '1px solid transparent',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Bell size={13.5} />
            <span>{zh ? '离线推送 (Bark · ntfy · Webhook)' : 'Push Alerts (Bark · ntfy · Webhook)'}</span>
          </button>

          <button
            type="button"
            role="tab"
            data-testid="settings-tab-preferences"
            aria-selected={activeTab === 'preferences'}
            onClick={() => setActiveTab('preferences')}
            style={{
              height: 31,
              padding: '0 12px',
              borderRadius: 'var(--radius-lg)',
              fontSize: 12.5,
              fontWeight: activeTab === 'preferences' ? 600 : 500,
              backgroundColor: activeTab === 'preferences' ? 'var(--raised)' : 'transparent',
              color: activeTab === 'preferences' ? 'var(--foreground)' : 'var(--muted)',
              border:
                activeTab === 'preferences' ? '1px solid var(--border)' : '1px solid transparent',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <SlidersHorizontal size={13.5} />
            <span>{t(appCtx?.lang ?? 'zh', 'workbenchSettingsTab')}</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div
          style={{
            padding: '16px 20px 20px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          {errorMsg && (
            <div
              role="alert"
              style={{
                padding: '8px 11px',
                borderRadius: 'var(--radius-lg)',
                backgroundColor: 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
                border: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
                color: 'var(--ansi1)',
                fontSize: 12.5,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <ShieldAlert size={14} style={{ flexShrink: 0 }} />
              <span style={{ flex: 1 }}>{errorMsg}</span>
            </div>
          )}

          {activeTab === 'pairing' ? (
            <>
              {/* Daemon & Connected Clients Summary Strip */}
              <div
                data-testid="gateway-daemon-summary"
                style={{
                  padding: '10px 14px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: status?.running ? 'var(--working)' : 'var(--dim)',
                      flexShrink: 0,
                    }}
                  />
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {status?.running
                      ? zh
                        ? 'Daemon 运行中'
                        : 'Daemon Running'
                      : zh
                        ? 'Daemon 未运行'
                        : 'Daemon Stopped'}
                  </span>
                  {(() => {
                    const endpoint = formatGatewayListenEndpoint(status);
                    return endpoint ? (
                      <span className="font-mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {endpoint}
                      </span>
                    ) : null;
                  })()}
                </div>

                <div
                  className="tabular-nums"
                  style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11.5, color: 'var(--muted)' }}
                >
                  {(() => {
                    const devices = status?.devices ?? [];
                    const onlineCount = devices.filter(
                      (dev) =>
                        classifyGatewayClientActivity(dev.lastSeenAt, dev.pairedAt, nowMs, zh)
                          .state === 'online',
                    ).length;
                    return (
                      <span>
                        {zh
                          ? `${onlineCount}/${devices.length} 客户端在线`
                          : `${onlineCount}/${devices.length} clients online`}
                      </span>
                    );
                  })()}
                </div>
              </div>

              {/* Section 1: Gateway Listener Configuration */}
              <section
                style={{
                  padding: '13px 14px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 11,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Wifi size={14} style={{ color: enabled ? 'var(--ansi2)' : 'var(--dim)' }} />
                      <span style={{ fontSize: 13.5, fontWeight: 600 }}>
                        {zh ? '启用本机远程网关服务' : 'Enable Desktop Remote Gateway'}
                      </span>
                      {status?.running && (
                        <span
                          className="font-mono"
                          style={{
                            fontSize: 11,
                            padding: '1px 6px',
                            borderRadius: 'var(--radius-sm)',
                            color: 'var(--ansi2)',
                            backgroundColor: 'color-mix(in srgb, var(--ansi2) 14%, transparent)',
                          }}
                        >
                          {zh ? '监听中' : 'Running'}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 2 }}>
                      {zh
                        ? '推荐绑定 Tailscale 100.x 地址，或绑定 127.0.0.1 配合 Cloudflare Tunnel 使用'
                        : 'Recommended: bind to Tailscale 100.x IP, or 127.0.0.1 behind Cloudflare Tunnel'}
                    </div>
                  </div>

                  <ToggleSwitch
                    checked={enabled}
                    disabled={savingGateway || loading}
                    ariaLabel={zh ? '启用网关' : 'Enable Gateway'}
                    onChange={(next) => {
                      setEnabled(next);
                      void handleSaveGateway(next);
                    }}
                  />
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1fr 110px',
                    gap: 10,
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      {zh ? '监听网卡 / Bind Address' : 'Bind Address'}
                    </span>
                    <select
                      value={bindHost}
                      onChange={(e) => setBindHost(e.target.value)}
                      style={{
                        height: 32,
                        padding: '0 9px',
                        borderRadius: 'var(--radius-lg)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 12.5,
                      }}
                    >
                      {bindAddressOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      {zh ? '端口 / Port' : 'Port'}
                    </span>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={portInput}
                      onChange={(e) => setPortInput(e.target.value)}
                      className="font-mono"
                      style={{
                        height: 32,
                        padding: '0 9px',
                        borderRadius: 'var(--radius-lg)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 12.5,
                      }}
                    />
                  </label>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: '1.35fr 1fr',
                    gap: 10,
                  }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      {zh
                        ? '公网 / 隧道地址（可选，如 Cloudflare Tunnel）'
                        : 'Public Origin URL (Optional, e.g. Cloudflare Tunnel)'}
                    </span>
                    <input
                      type="url"
                      placeholder="https://dudu.example.com"
                      value={publicOrigin}
                      onChange={(e) => setPublicOrigin(e.target.value)}
                      className="font-mono"
                      style={{
                        height: 32,
                        padding: '0 9px',
                        borderRadius: 'var(--radius-lg)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 12.5,
                      }}
                    />
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      {zh ? '主机显示名称 / Host Name' : 'Host Display Name'}
                    </span>
                    <input
                      type="text"
                      placeholder="MacStudio"
                      value={hostName}
                      onChange={(e) => setHostName(e.target.value)}
                      style={{
                        height: 32,
                        padding: '0 9px',
                        borderRadius: 'var(--radius-lg)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 12.5,
                      }}
                    />
                  </label>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div
                    className="font-mono"
                    style={{
                      fontSize: 11.5,
                      color: gatewaySavedHint ? 'var(--ansi2)' : 'var(--dim)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {gatewaySavedHint ||
                      (status?.listenUrls?.length
                        ? `${zh ? '当前地址：' : 'Listening: '}${status.listenUrls.join(', ')}`
                        : zh
                          ? '修改端口或隧道域名后点击保存生效'
                          : 'Save after changing port or public origin')}
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleSaveGateway()}
                    disabled={savingGateway}
                    style={{
                      height: 30,
                      padding: '0 12px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--raised)',
                      border: '1px solid var(--border)',
                      color: 'var(--foreground)',
                      fontSize: 12.5,
                      fontWeight: 500,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    {savingGateway && <Loader2 size={12.5} className="spinner" />}
                    <span>{zh ? '保存配置' : 'Apply'}</span>
                  </button>
                </div>
              </section>

              {/* Section 2: Pairing QR Code Card */}
              <section
                style={{
                  padding: '14px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                      {zh ? '生成配对二维码' : 'Generate Pairing Code'}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 1 }}>
                      {zh
                        ? '使用 iPhone 相机或 dudu iOS 端扫码，一次性短效配对码将在验证后立即销毁'
                        : 'Scan with iPhone Camera or dudu iOS. One-time code expires automatically.'}
                    </div>
                  </div>

                  <button
                    type="button"
                    data-testid="gateway-generate-pair-code-btn"
                    onClick={() => void handleGeneratePairCode()}
                    disabled={creatingCode || isLoopbackPairBlocked}
                    style={{
                      height: 32,
                      padding: '0 13px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--solid)',
                      color: 'var(--solid-fg)',
                      opacity: creatingCode || isLoopbackPairBlocked ? 0.45 : 1,
                      cursor: creatingCode || isLoopbackPairBlocked ? 'not-allowed' : 'pointer',
                      fontSize: 12.5,
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    {creatingCode ? (
                      <Loader2 size={13} className="spinner" />
                    ) : pairCode ? (
                      <RefreshCw size={13} />
                    ) : (
                      <QrCode size={13.5} />
                    )}
                    <span>
                      {pairCode
                        ? zh
                          ? '刷新配对码'
                          : 'Refresh Code'
                        : zh
                          ? '生成配对二维码'
                          : 'Generate Pairing Code'}
                    </span>
                  </button>
                </div>

                {isLoopbackPairBlocked && (
                  <div
                    role="alert"
                    data-testid="gateway-loopback-warning"
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      padding: '10px 12px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'color-mix(in srgb, var(--ansi3) 12%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--ansi3) 34%, transparent)',
                      color: 'var(--foreground)',
                      fontSize: 12,
                      lineHeight: 1.5,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 7 }}>
                      <ShieldAlert
                        size={15}
                        style={{ color: 'var(--ansi3)', flexShrink: 0, marginTop: 1 }}
                      />
                      <span>
                        {zh
                          ? '当前监听地址为 127.0.0.1（仅本机可访问）且未填写公网 / 隧道地址，生成的配对码手机无法连接。请先选择 Tailscale 或局域网地址，或填写公网隧道地址。'
                          : 'Gateway is bound to 127.0.0.1 (this machine only) with no Public Origin URL, so a phone cannot connect. Pick a Tailscale or LAN address, or set a Public Origin URL first.'}
                      </span>
                    </div>
                    {quickSwitchCandidates.length > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        {quickSwitchCandidates.map((cand) => (
                          <button
                            key={cand.ip}
                            type="button"
                            data-testid={`gateway-quick-switch-${cand.kind}`}
                            disabled={savingGateway}
                            onClick={() => {
                              setBindHost(cand.ip);
                              setEnabled(true);
                              void handleSaveGateway(true, cand.ip);
                            }}
                            style={{
                              height: 27,
                              padding: '0 10px',
                              borderRadius: 'var(--radius-md)',
                              backgroundColor: 'var(--surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--foreground)',
                              fontSize: 11.5,
                              fontWeight: 500,
                              cursor: 'pointer',
                            }}
                          >
                            {cand.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {pairCode && !isLoopbackPairBlocked && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 16,
                      padding: '12px',
                      borderRadius: 'var(--radius-xl)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ opacity: isPairExpired ? 0.32 : 1 }}>
                      <QrCodeCanvas value={pairCode.uri} size={152} />
                    </div>

                    <div
                      style={{
                        flex: 1,
                        minWidth: 210,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
                        <span
                          className="font-mono tabular-nums selectable-text"
                          style={{
                            fontSize: 24,
                            fontWeight: 700,
                            letterSpacing: '0.06em',
                            color: isPairExpired ? 'var(--dim)' : 'var(--foreground)',
                            textDecoration: isPairExpired ? 'line-through' : 'none',
                          }}
                        >
                          {formatPairCodeDisplay(pairCode.code)}
                        </span>
                        <span
                          className="font-mono tabular-nums"
                          style={{
                            fontSize: 11.5,
                            padding: '2px 7px',
                            borderRadius: 'var(--radius-pill)',
                            color: isPairExpired ? 'var(--ansi1)' : 'var(--ansi3)',
                            backgroundColor: isPairExpired
                              ? 'color-mix(in srgb, var(--ansi1) 14%, transparent)'
                              : 'color-mix(in srgb, var(--ansi3) 14%, transparent)',
                          }}
                        >
                          {isPairExpired
                            ? zh
                              ? '已过期'
                              : 'Expired'
                            : `${zh ? '剩余 ' : 'Expires in '}${formatRemainingTime(remainingPairMs, zh)}`}
                        </span>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '6px 8px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--background)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <code
                          className="font-mono selectable-text"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 11,
                            color: 'var(--muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {pairCode.uri}
                        </code>
                        <button
                          type="button"
                          onClick={() => void handleCopyUri()}
                          style={{
                            height: 24,
                            padding: '0 8px',
                            borderRadius: 'var(--radius-md)',
                            backgroundColor: 'var(--raised)',
                            color: copiedUri ? 'var(--ansi2)' : 'var(--foreground)',
                            fontSize: 11.5,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            flexShrink: 0,
                          }}
                        >
                          {copiedUri ? <Check size={12} /> : <Copy size={12} />}
                          <span>{copiedUri ? (zh ? '已复制' : 'Copied') : zh ? '复制链接' : 'Copy'}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </section>

              {/* Section 3: Connected Clients / Paired Devices List */}
              <section
                data-testid="gateway-clients-section"
                style={{
                  padding: '13px 14px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                    {zh
                      ? `已连接客户端 (${status?.devices?.length ?? 0})`
                      : `Connected Clients (${status?.devices?.length ?? 0})`}
                  </div>
                  {(status?.devices?.length ?? 0) > 0 && (
                    <span className="tabular-nums" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                      {(() => {
                        const devices = status?.devices ?? [];
                        const activeCount = devices.filter(
                          (d) =>
                            classifyGatewayClientActivity(d.lastSeenAt, d.pairedAt, nowMs, zh)
                              .state !== 'offline',
                        ).length;
                        return zh ? `${activeCount} 台近期活跃` : `${activeCount} active recently`;
                      })()}
                    </span>
                  )}
                </div>

                {!status?.devices?.length ? (
                  <div style={{ fontSize: 12.5, color: 'var(--dim)', padding: '4px 0' }}>
                    {zh ? '暂无已配对手机或远程客户端' : 'No paired phones or remote clients yet.'}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {status.devices.map((dev) => {
                      const act = classifyGatewayClientActivity(
                        dev.lastSeenAt,
                        dev.pairedAt,
                        nowMs,
                        zh,
                      );
                      const pairedLabel = formatGatewayDateTime(dev.pairedAt);
                      const pairedFull = formatGatewayDateTime(dev.pairedAt, true);
                      const tooltipParts = [
                        act.fullDateTime
                          ? `${zh ? '最近活跃：' : 'Last seen: '}${act.fullDateTime}`
                          : null,
                        pairedFull ? `${zh ? '配对于 ' : 'Paired '}${pairedFull}` : null,
                      ].filter(Boolean);
                      return (
                        <div
                          key={dev.id}
                          data-testid={`gateway-client-row-${dev.id}`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                            padding: '8px 10px',
                            borderRadius: 'var(--radius-lg)',
                            backgroundColor: 'var(--surface)',
                            border: '1px solid var(--border-subtle)',
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                              <span
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: 'var(--radius-pill)',
                                  backgroundColor: act.dotColor,
                                  flexShrink: 0,
                                }}
                              />
                              <span style={{ fontSize: 13, fontWeight: 500 }}>{dev.name}</span>
                              <span
                                style={{
                                  fontSize: 10.5,
                                  fontWeight: 600,
                                  padding: '1px 6px',
                                  borderRadius: 'var(--radius-pill)',
                                  backgroundColor: act.badgeBg,
                                  color: act.textColor,
                                }}
                              >
                                {act.label}
                              </span>
                            </div>
                            <div
                              className="font-mono"
                              title={tooltipParts.length ? tooltipParts.join(' · ') : undefined}
                              style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}
                            >
                              {zh ? '最近活跃：' : 'Last seen: '}
                              {act.relativeTime}
                              {pairedLabel ? ` · ${zh ? '配对于' : 'Paired'} ${pairedLabel}` : ''}
                            </div>
                          </div>

                          {confirmingRevokeId === dev.id ? (
                            <div
                              data-testid={`gateway-client-confirm-revoke-bar-${dev.id}`}
                              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
                            >
                              <button
                                type="button"
                                data-testid={`gateway-client-cancel-revoke-${dev.id}`}
                                disabled={revokingId === dev.id}
                                onClick={() => setConfirmingRevokeId(null)}
                                style={{
                                  height: 27,
                                  padding: '0 9px',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: 'var(--raised)',
                                  border: '1px solid var(--border)',
                                  color: 'var(--foreground)',
                                  fontSize: 11.5,
                                  fontWeight: 500,
                                }}
                              >
                                {zh ? '取消' : 'Cancel'}
                              </button>
                              <button
                                type="button"
                                data-testid={`gateway-client-confirm-revoke-${dev.id}`}
                                disabled={revokingId === dev.id}
                                onClick={() => void handleRevokeDevice(dev.id)}
                                style={{
                                  height: 27,
                                  padding: '0 10px',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: 'var(--ansi1)',
                                  color: 'var(--on-emphasis)',
                                  fontSize: 11.5,
                                  fontWeight: 600,
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                }}
                              >
                                {revokingId === dev.id && <Loader2 size={11.5} className="spinner" />}
                                <span>{zh ? '确认吊销' : 'Confirm Revoke'}</span>
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid={`gateway-client-revoke-${dev.id}`}
                              disabled={revokingId === dev.id}
                              onClick={() => setConfirmingRevokeId(dev.id)}
                              style={{
                                height: 27,
                                padding: '0 10px',
                                borderRadius: 'var(--radius-md)',
                                backgroundColor: 'color-mix(in srgb, var(--ansi1) 13%, transparent)',
                                color: 'var(--ansi1)',
                                fontSize: 12,
                                fontWeight: 500,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                flexShrink: 0,
                              }}
                            >
                              <Trash2 size={12} />
                              <span>{zh ? '吊销' : 'Revoke'}</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Section 4: Connect Desktop App to Another Remote dudu Host */}
              <section
                style={{
                  padding: '13px 14px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 9,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                      {zh ? '连接其他主机 / Connect to Remote Host' : 'Connect to Remote Host'}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                      {zh
                        ? '切换当前桌面端连接至本机守护进程，或直连另一台远程 dudu 网关'
                        : 'Switch this client between the local host and remote dudu gateways'}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowAddRemote((v) => !v)}
                    style={{
                      height: 28,
                      padding: '0 10px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--raised)',
                      border: '1px solid var(--border)',
                      color: 'var(--foreground)',
                      fontSize: 12,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      flexShrink: 0,
                    }}
                  >
                    <Plus size={12.5} />
                    <span>{zh ? '配对新主机' : 'Pair Host'}</span>
                  </button>
                </div>

                {removeHostNotice && (
                  <div
                    role="status"
                    data-testid="desktop-remove-host-notice"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'color-mix(in srgb, var(--ansi3) 12%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--ansi3) 34%, transparent)',
                      color: 'var(--foreground)',
                      fontSize: 11.5,
                      lineHeight: 1.45,
                    }}
                  >
                    {removeHostNotice}
                  </div>
                )}

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {!tauriBridge.isIosOrMobilePlatform() && (
                    <div
                      onClick={() => handleSwitchHost('local')}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '8px 10px',
                        borderRadius: 'var(--radius-lg)',
                        cursor: 'pointer',
                        backgroundColor:
                          activeHostId === 'local' ? 'var(--selected)' : 'var(--surface)',
                        border: `1px solid ${activeHostId === 'local' ? 'var(--accent)' : 'var(--border-subtle)'}`,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <Laptop size={14} style={{ color: 'var(--accent)' }} />
                        <span style={{ fontSize: 13, fontWeight: 500 }}>
                          {zh ? '本机 (Local macOS Host)' : 'This Mac (Local Host)'}
                        </span>
                      </div>
                      {activeHostId === 'local' && (
                        <span style={{ fontSize: 11.5, color: 'var(--accent)', fontWeight: 600 }}>
                          {zh ? '当前使用' : 'Active'}
                        </span>
                      )}
                    </div>
                  )}

                  {remoteHosts.map((host) => {
                    const isActive = activeHostId === host.id;
                    const isEditing = editingHostId === host.id;
                    return (
                      <div
                        key={host.id}
                        data-testid={`desktop-remote-host-${host.id}`}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 'var(--radius-lg)',
                          backgroundColor: isActive ? 'var(--selected)' : 'var(--surface)',
                          border: `1px solid ${isActive ? 'var(--accent)' : 'var(--border-subtle)'}`,
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                          }}
                        >
                          <div
                            onClick={() => handleSwitchHost(host.id)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              flex: 1,
                              minWidth: 0,
                              cursor: 'pointer',
                            }}
                          >
                            <Globe size={14} style={{ color: 'var(--ansi4)', flexShrink: 0 }} />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 13, fontWeight: 500 }}>{host.name}</div>
                              <div
                                className="font-mono"
                                style={{
                                  fontSize: 11,
                                  color: 'var(--dim)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {host.baseUrl}
                              </div>
                            </div>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {!isActive && (
                              <button
                                type="button"
                                onClick={() => handleSwitchHost(host.id)}
                                style={{
                                  height: 25,
                                  padding: '0 9px',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: 'var(--raised)',
                                  fontSize: 11.5,
                                  color: 'var(--foreground)',
                                }}
                              >
                                {zh ? '切换' : 'Connect'}
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`desktop-edit-host-${host.id}`}
                              onClick={() => handleStartEditRemoteHost(host)}
                              aria-label={zh ? '编辑主机' : 'Edit host'}
                              style={{
                                width: 25,
                                height: 25,
                                borderRadius: 'var(--radius-md)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                backgroundColor: isEditing ? 'var(--accent)' : 'transparent',
                                color: isEditing ? 'var(--on-emphasis)' : 'var(--dim)',
                              }}
                            >
                              <Pencil size={12.5} />
                            </button>
                            <button
                              type="button"
                              data-testid={`desktop-remove-host-${host.id}`}
                              onClick={() => {
                                if (isEditing) handleCancelEditRemoteHost();
                                setConfirmingRemoveHostId((cur) => (cur === host.id ? null : host.id));
                              }}
                              aria-label={zh ? '移除主机' : 'Remove host'}
                              style={{
                                width: 25,
                                height: 25,
                                borderRadius: 'var(--radius-md)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                backgroundColor:
                                  confirmingRemoveHostId === host.id
                                    ? 'color-mix(in srgb, var(--ansi1) 16%, transparent)'
                                    : 'transparent',
                                color: confirmingRemoveHostId === host.id ? 'var(--ansi1)' : 'var(--dim)',
                              }}
                            >
                              <Trash2 size={12.5} />
                            </button>
                          </div>
                        </div>

                        {confirmingRemoveHostId === host.id && (
                          <div
                            data-testid={`desktop-confirm-remove-host-panel-${host.id}`}
                            role="alert"
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              paddingTop: 8,
                              borderTop: '1px solid var(--border-subtle)',
                              flexWrap: 'wrap',
                            }}
                          >
                            <span style={{ fontSize: 11.5, color: 'var(--foreground)' }}>
                              {zh
                                ? `确定移除「${host.name}」？移除前会尝试吊销主机端令牌。`
                                : `Remove "${host.name}"? dudu will attempt to revoke this device's token on the host.`}
                            </span>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <button
                                type="button"
                                data-testid={`desktop-cancel-remove-host-${host.id}`}
                                disabled={removingHostId === host.id}
                                onClick={() => setConfirmingRemoveHostId(null)}
                                style={{
                                  height: 26,
                                  padding: '0 10px',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: 'var(--raised)',
                                  border: '1px solid var(--border)',
                                  color: 'var(--foreground)',
                                  fontSize: 11.5,
                                }}
                              >
                                {zh ? '取消' : 'Cancel'}
                              </button>
                              <button
                                type="button"
                                data-testid={`desktop-confirm-remove-host-${host.id}`}
                                disabled={removingHostId === host.id}
                                onClick={() => void handleRemoveRemoteHost(host)}
                                style={{
                                  height: 26,
                                  padding: '0 11px',
                                  borderRadius: 'var(--radius-md)',
                                  backgroundColor: 'var(--ansi1)',
                                  color: 'var(--on-emphasis)',
                                  fontSize: 11.5,
                                  fontWeight: 600,
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                }}
                              >
                                {removingHostId === host.id && <Loader2 size={11.5} className="spinner" />}
                                <span>{zh ? '确认移除' : 'Confirm Remove'}</span>
                              </button>
                            </div>
                          </div>
                        )}

                        {isEditing && (
                          <div
                            data-testid={`desktop-edit-host-form-${host.id}`}
                            style={{
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 8,
                              paddingTop: 8,
                              borderTop: '1px solid var(--border-subtle)',
                            }}
                          >
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: '1fr 1.3fr',
                                gap: 8,
                              }}
                            >
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                                  {zh ? '展示名称' : 'Display Name'}
                                </span>
                                <input
                                  type="text"
                                  data-testid={`desktop-edit-host-name-${host.id}`}
                                  value={editHostName}
                                  onChange={(e) => {
                                    setEditHostName(e.target.value);
                                    if (editHostError) setEditHostError('');
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      handleSaveEditRemoteHost(host);
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      handleCancelEditRemoteHost();
                                    }
                                  }}
                                  placeholder={zh ? '例如：办公室 Mac' : 'e.g. Office Mac'}
                                  style={{
                                    height: 30,
                                    padding: '0 9px',
                                    borderRadius: 'var(--radius-md)',
                                    backgroundColor: 'var(--background)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--foreground)',
                                    fontSize: 12,
                                  }}
                                />
                              </label>
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                                  {zh ? '主机地址 / IP' : 'Host Address / IP'}
                                </span>
                                <input
                                  type="text"
                                  data-testid={`desktop-edit-host-url-${host.id}`}
                                  value={editHostUrl}
                                  onChange={(e) => {
                                    setEditHostUrl(e.target.value);
                                    if (editHostError) setEditHostError('');
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      handleSaveEditRemoteHost(host);
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      handleCancelEditRemoteHost();
                                    }
                                  }}
                                  placeholder="100.64.2.10:7341"
                                  className="font-mono"
                                  style={{
                                    height: 30,
                                    padding: '0 9px',
                                    borderRadius: 'var(--radius-md)',
                                    backgroundColor: 'var(--background)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--foreground)',
                                    fontSize: 12,
                                  }}
                                />
                              </label>
                            </div>

                            {editHostError && (
                              <div
                                data-testid={`desktop-edit-host-error-${host.id}`}
                                role="alert"
                                style={{ fontSize: 11.5, color: 'var(--ansi1)' }}
                              >
                                {editHostError}
                              </div>
                            )}

                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 8,
                              }}
                            >
                              <span style={{ fontSize: 11, color: 'var(--dim)' }}>
                                {zh
                                  ? '保留原有配对密钥，未填端口自动补全 :7341'
                                  : 'Preserves pairing token; defaults to :7341 when port is omitted'}
                              </span>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <button
                                  type="button"
                                  data-testid={`desktop-cancel-edit-host-${host.id}`}
                                  onClick={handleCancelEditRemoteHost}
                                  style={{
                                    height: 26,
                                    padding: '0 10px',
                                    borderRadius: 'var(--radius-md)',
                                    backgroundColor: 'var(--raised)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--foreground)',
                                    fontSize: 11.5,
                                  }}
                                >
                                  {zh ? '取消' : 'Cancel'}
                                </button>
                                <button
                                  type="button"
                                  data-testid={`desktop-save-edit-host-${host.id}`}
                                  onClick={() => handleSaveEditRemoteHost(host)}
                                  style={{
                                    height: 26,
                                    padding: '0 11px',
                                    borderRadius: 'var(--radius-md)',
                                    backgroundColor: 'var(--accent)',
                                    color: 'var(--on-emphasis)',
                                    fontSize: 11.5,
                                    fontWeight: 600,
                                  }}
                                >
                                  {zh ? '保存' : 'Save'}
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {showAddRemote && (
                  <div
                    style={{
                      padding: '10px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--surface)',
                      border: '1px solid var(--border)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <input
                      type="text"
                      placeholder={
                        zh
                          ? '粘贴 dudu://pair?... 链接，或输入 100.x.y.z:7341 / https://...'
                          : 'Paste dudu://pair?... link or Gateway URL (100.x.y.z:7341)'
                      }
                      value={remoteUrlOrLink}
                      onChange={(e) => handleRemoteInputChange(e.target.value)}
                      className="font-mono"
                      style={{
                        height: 32,
                        padding: '0 9px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--background)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 12,
                      }}
                    />
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 8 }}>
                      <input
                        type="text"
                        placeholder={zh ? '8 位配对码' : '8-digit pair code'}
                        value={remoteCodeInput}
                        onChange={(e) => setRemoteCodeInput(e.target.value)}
                        className="font-mono"
                        style={{
                          height: 32,
                          padding: '0 9px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--background)',
                          border: '1px solid var(--border)',
                          color: 'var(--foreground)',
                          fontSize: 12,
                        }}
                      />
                      <input
                        type="text"
                        placeholder={zh ? '本机标识名' : 'Device name'}
                        value={remoteDeviceName}
                        onChange={(e) => setRemoteDeviceName(e.target.value)}
                        style={{
                          height: 32,
                          padding: '0 9px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--background)',
                          border: '1px solid var(--border)',
                          color: 'var(--foreground)',
                          fontSize: 12,
                        }}
                      />
                      <button
                        type="button"
                        disabled={pairingRemote}
                        onClick={() => void handlePairRemoteHost()}
                        style={{
                          height: 32,
                          padding: '0 12px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--solid)',
                          color: 'var(--solid-fg)',
                          fontSize: 12.5,
                          fontWeight: 600,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        {pairingRemote && <Loader2 size={12.5} className="spinner" />}
                        <span>{zh ? '配对并连接' : 'Pair & Connect'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </section>
            </>
          ) : activeTab === 'preferences' ? (
            /* Tab 3: Client Workbench Preferences */
            <section
              data-testid="settings-preferences-panel"
              style={{
                padding: '14px',
                borderRadius: 'var(--radius-card)',
                backgroundColor: 'var(--background)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              {appCtx && canOpenQuickSetup ? (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 16,
                    paddingBottom: 12,
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--foreground)' }}>
                      {ot(appCtx.lang, 'quickSetup')}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3, lineHeight: 1.45 }}>
                      {ot(appCtx.lang, 'quickSetupDesc')}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="settings-open-quick-setup"
                    className="transition-craft"
                    onClick={() => {
                      onClose();
                      appCtx.openOnboarding('revisit');
                    }}
                    style={{
                      height: 30,
                      padding: '0 12px',
                      flexShrink: 0,
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--raised)',
                      border: '1px solid var(--border)',
                      color: 'var(--foreground)',
                      fontSize: 12.5,
                      fontWeight: 500,
                      cursor: 'pointer',
                    }}
                  >
                    {ot(appCtx.lang, 'quickSetup')}
                  </button>
                </div>
              ) : null}
              {!isMobileRuntime ? (
                <div
                  data-testid="settings-app-zoom-row"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 16,
                    paddingBottom: 12,
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--foreground)' }}>
                      {t(appCtx?.lang ?? 'zh', 'appZoomTitle')}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3, lineHeight: 1.45 }}>
                      {canControlAppZoom
                        ? t(appCtx?.lang ?? 'zh', 'appZoomDesc')
                        : t(appCtx?.lang ?? 'zh', 'appZoomBrowserFallback')}
                    </div>
                  </div>
                  {canControlAppZoom && appCtx ? (
                    <div
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 8,
                        flexShrink: 0,
                      }}
                    >
                      <div
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--surface)',
                          border: '1px solid var(--border)',
                          overflow: 'hidden',
                        }}
                      >
                        <button
                          type="button"
                          data-testid="settings-zoom-out"
                          aria-label={t(appCtx.lang, 'appZoomOut')}
                          title={t(appCtx.lang, 'appZoomOut')}
                          disabled={!canZoomOut}
                          onClick={() => appCtx.zoomAppOut()}
                          style={{
                            width: 28,
                            height: 28,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            backgroundColor: 'transparent',
                            border: 'none',
                            color: canZoomOut ? 'var(--foreground)' : 'var(--dim)',
                            cursor: canZoomOut ? 'pointer' : 'not-allowed',
                            opacity: canZoomOut ? 1 : 0.45,
                          }}
                        >
                          <Minus size={13} />
                        </button>
                        <span
                          data-testid="settings-zoom-value"
                          className="font-mono"
                          style={{
                            minWidth: 48,
                            textAlign: 'center',
                            fontSize: 12,
                            fontWeight: 600,
                            fontVariantNumeric: 'tabular-nums',
                            color: 'var(--foreground)',
                            padding: '0 4px',
                            borderLeft: '1px solid var(--border-subtle)',
                            borderRight: '1px solid var(--border-subtle)',
                            lineHeight: '28px',
                          }}
                        >
                          {appZoomPercentLabel}
                        </span>
                        <button
                          type="button"
                          data-testid="settings-zoom-in"
                          aria-label={t(appCtx.lang, 'appZoomIn')}
                          title={t(appCtx.lang, 'appZoomIn')}
                          disabled={!canZoomIn}
                          onClick={() => appCtx.zoomAppIn()}
                          style={{
                            width: 28,
                            height: 28,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            backgroundColor: 'transparent',
                            border: 'none',
                            color: canZoomIn ? 'var(--foreground)' : 'var(--dim)',
                            cursor: canZoomIn ? 'pointer' : 'not-allowed',
                            opacity: canZoomIn ? 1 : 0.45,
                          }}
                        >
                          <Plus size={13} />
                        </button>
                      </div>
                      <button
                        type="button"
                        data-testid="settings-zoom-reset"
                        disabled={isDefaultZoom}
                        onClick={() => appCtx.resetAppZoom()}
                        className="transition-craft"
                        style={{
                          height: 28,
                          padding: '0 10px',
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--raised)',
                          border: '1px solid var(--border)',
                          color: isDefaultZoom ? 'var(--dim)' : 'var(--foreground)',
                          fontSize: 12,
                          fontWeight: 500,
                          cursor: isDefaultZoom ? 'not-allowed' : 'pointer',
                          opacity: isDefaultZoom ? 0.55 : 1,
                        }}
                      >
                        {t(appCtx.lang, 'appZoomReset')}
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 16,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--foreground)' }}>
                    {t(appCtx?.lang ?? 'zh', 'workbenchShowLibMemTitle')}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3, lineHeight: 1.45 }}>
                    {t(appCtx?.lang ?? 'zh', 'workbenchShowLibMemDesc')}
                  </div>
                </div>
                <div data-testid="pref-show-library-memory-toggle">
                  <ToggleSwitch
                    checked={Boolean(appCtx?.showLibraryMemoryTabs)}
                    ariaLabel={t(appCtx?.lang ?? 'zh', 'workbenchShowLibMemTitle')}
                    onChange={(next) => appCtx?.setShowLibraryMemoryTabs(next)}
                  />
                </div>
              </div>

              {!isMobileRuntime ? (() => {
                const zoomKeys = formatAppZoomShortcuts(isMacDesktopPlatform());
                return (
                  <div
                    data-testid="settings-app-zoom-shortcuts"
                    style={{
                      borderTop: '1px solid var(--border-subtle)',
                      paddingTop: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
                      {t(appCtx?.lang ?? 'zh', 'appZoomShortcutsTitle')}
                    </div>
                    {(
                      [
                        { id: 'in', label: t(appCtx?.lang ?? 'zh', 'appZoomIn'), shortcut: zoomKeys.zoomIn },
                        { id: 'out', label: t(appCtx?.lang ?? 'zh', 'appZoomOut'), shortcut: zoomKeys.zoomOut },
                        { id: 'reset', label: t(appCtx?.lang ?? 'zh', 'appZoomResetActual'), shortcut: zoomKeys.zoomReset },
                      ] as const
                    ).map((item) => (
                      <div
                        key={item.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          fontSize: 12.5,
                          color: 'var(--foreground)',
                          padding: '3px 2px',
                        }}
                      >
                        <span>{item.label}</span>
                        <span
                          className="font-mono"
                          style={{ fontSize: 11.5, color: 'var(--dim)' }}
                        >
                          {item.shortcut}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })() : null}

              <div
                style={{
                  borderTop: '1px solid var(--border-subtle)',
                  paddingTop: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)' }}>
                  {zh ? '右侧工作台快捷键' : 'Right Workbench Shortcuts'}
                </div>
                {(
                  [
                    { kind: 'files' as const, label: 'Files' },
                    { kind: 'browser' as const, label: 'Browser' },
                    { kind: 'side-chat' as const, label: 'Side chat' },
                    { kind: 'terminal' as const, label: 'Terminal' },
                  ] as const
                ).map((item) => {
                  const isMac =
                    typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
                  return (
                    <div
                      key={item.kind}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        fontSize: 12.5,
                        color: 'var(--foreground)',
                        padding: '3px 2px',
                      }}
                    >
                      <span>{item.label}</span>
                      <span
                        className="font-mono"
                        style={{ fontSize: 11.5, color: 'var(--dim)' }}
                      >
                        {formatWorkbenchShortcut(item.kind, isMac)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          ) : (
            /* Tab 2: Push Alerts (Bark · ntfy · Webhook) */
            <>
              <section
                style={{
                  padding: '14px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--background)',
                  border: '1px solid var(--border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                      {zh ? '启用手机离线推送' : 'Enable Mobile Push Alerts'}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 2 }}>
                      {zh
                        ? '无需自建 APNs 证书服务器，直连 Bark / ntfy / Webhook 秒级唤醒手机并携带深链'
                        : 'Zero-maintenance push via Bark, ntfy, or custom Webhook with deep-link jump'}
                    </div>
                  </div>

                  <ToggleSwitch
                    checked={pushForm.enabled}
                    ariaLabel={zh ? '启用离线推送' : 'Enable Push Alerts'}
                    onChange={(next) => setPushForm((prev) => ({ ...prev, enabled: next }))}
                  />
                </div>

                {/* Channel Selector */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    {zh ? '推送通道 / Push Channel' : 'Push Channel'}
                  </span>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                    {(
                      [
                        { id: 'bark', title: 'Bark (iOS)', desc: zh ? 'APNs 原生秒达' : 'Native iOS APNs' },
                        { id: 'ntfy', title: 'ntfy', desc: zh ? '开源自建/云端' : 'Open-source pub/sub' },
                        { id: 'webhook', title: 'Webhook', desc: zh ? '飞书/企微/自定义' : 'Custom HTTP POST' },
                      ] as const
                    ).map((ch) => {
                      const selected = pushForm.channel === ch.id;
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() =>
                            setPushForm((prev) => ({ ...prev, channel: ch.id as PushChannelKind }))
                          }
                          style={{
                            padding: '9px 10px',
                            borderRadius: 'var(--radius-lg)',
                            textAlign: 'left',
                            backgroundColor: selected ? 'var(--selected)' : 'var(--surface)',
                            border: `1px solid ${selected ? 'var(--accent)' : 'var(--border)'}`,
                            color: 'var(--foreground)',
                          }}
                        >
                          <div style={{ fontSize: 13, fontWeight: 600 }}>{ch.title}</div>
                          <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>
                            {ch.desc}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Channel-specific Endpoint Inputs */}
                {pushForm.channel === 'bark' && (() => {
                  const barkConfigured = Boolean(pushForm.barkConfigured ?? pushForm.barkUrl);
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                          {zh ? 'Bark 推送地址 (含 Device Key)' : 'Bark Endpoint URL (with Device Key)'}
                        </span>
                        <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                          <input
                            type={showBarkUrl ? 'text' : 'password'}
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={
                              barkConfigured && barkSecretMode === 'keep'
                                ? zh
                                  ? '已配置，留空保持原值；输入新地址可替换'
                                  : 'Configured — leave blank to keep, or enter new URL'
                                : 'https://api.day.app/your_bark_device_key'
                            }
                            value={barkSecretDraft}
                            onChange={(e) => {
                              const val = e.target.value;
                              setBarkSecretDraft(val);
                              setBarkSecretMode(val.trim().length > 0 ? 'replace' : 'keep');
                            }}
                            className="font-mono"
                            style={{
                              width: '100%',
                              height: 33,
                              padding: '0 36px 0 10px',
                              borderRadius: 'var(--radius-lg)',
                              backgroundColor: 'var(--surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--foreground)',
                              fontSize: 12.5,
                            }}
                          />
                          <button
                            type="button"
                            aria-label={
                              showBarkUrl
                                ? zh
                                  ? '隐藏 Bark 推送地址'
                                  : 'Hide Bark Endpoint URL'
                                : zh
                                  ? '显示 Bark 推送地址'
                                  : 'Show Bark Endpoint URL'
                            }
                            aria-pressed={showBarkUrl}
                            title={
                              showBarkUrl
                                ? zh
                                  ? '隐藏内容'
                                  : 'Hide'
                                : zh
                                  ? '显示内容'
                                  : 'Show'
                            }
                            onClick={() => setShowBarkUrl((v) => !v)}
                            style={{
                              position: 'absolute',
                              right: 4,
                              width: 26,
                              height: 26,
                              borderRadius: 'var(--radius-md)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              color: 'var(--muted)',
                              backgroundColor: 'transparent',
                              border: 'none',
                            }}
                          >
                            {showBarkUrl ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                        </div>
                      </label>
                      {barkConfigured && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 11.5,
                            color: 'var(--dim)',
                          }}
                        >
                          <span className="font-mono">
                            {barkSecretMode === 'clear'
                              ? zh
                                ? '保存后将清空已存 Bark 地址'
                                : 'Saved Bark URL will be cleared on save'
                              : barkSecretMode === 'replace'
                                ? zh
                                  ? '保存后将替换为新输入的 Bark 地址'
                                  : 'Saved Bark URL will be replaced on save'
                                : `${zh ? '当前已配置：' : 'Configured: '}${pushForm.barkUrl ?? '***'}`}
                          </span>
                          {barkSecretMode === 'clear' ? (
                            <button
                              type="button"
                              aria-label={zh ? '撤销清空 Bark 地址' : 'Undo clear Bark URL'}
                              onClick={() => setBarkSecretMode('keep')}
                              style={{
                                fontSize: 11.5,
                                color: 'var(--accent)',
                                backgroundColor: 'transparent',
                                border: 'none',
                                padding: 0,
                              }}
                            >
                              {zh ? '撤销' : 'Undo'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              aria-label={zh ? '清空 Bark 推送地址' : 'Clear Bark Endpoint URL'}
                              onClick={() => {
                                setBarkSecretDraft('');
                                setBarkSecretMode('clear');
                                setShowBarkUrl(false);
                              }}
                              style={{
                                fontSize: 11.5,
                                color: 'var(--muted)',
                                backgroundColor: 'transparent',
                                border: 'none',
                                padding: 0,
                              }}
                            >
                              {zh ? '清空' : 'Clear'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {pushForm.channel === 'ntfy' && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: 10 }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {zh ? 'ntfy 服务地址' : 'ntfy Server URL'}
                      </span>
                      <input
                        type="url"
                        placeholder="https://ntfy.sh"
                        value={pushForm.ntfyUrl ?? ''}
                        onChange={(e) =>
                          setPushForm((prev) => ({ ...prev, ntfyUrl: e.target.value || null }))
                        }
                        className="font-mono"
                        style={{
                          height: 33,
                          padding: '0 10px',
                          borderRadius: 'var(--radius-lg)',
                          backgroundColor: 'var(--surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--foreground)',
                          fontSize: 12.5,
                        }}
                      />
                    </label>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {zh ? '订阅主题 / Topic' : 'Topic Name'}
                      </span>
                      <input
                        type="text"
                        placeholder="dudu-private-topic"
                        value={pushForm.ntfyTopic ?? ''}
                        onChange={(e) =>
                          setPushForm((prev) => ({ ...prev, ntfyTopic: e.target.value || null }))
                        }
                        className="font-mono"
                        style={{
                          height: 33,
                          padding: '0 10px',
                          borderRadius: 'var(--radius-lg)',
                          backgroundColor: 'var(--surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--foreground)',
                          fontSize: 12.5,
                        }}
                      />
                    </label>
                  </div>
                )}

                {pushForm.channel === 'webhook' && (() => {
                  const webhookConfigured = Boolean(
                    pushForm.webhookConfigured ?? pushForm.webhookUrl,
                  );
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                          {zh ? 'Webhook POST 地址' : 'Webhook POST URL'}
                        </span>
                        <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                          <input
                            type={showWebhookUrl ? 'text' : 'password'}
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={
                              webhookConfigured && webhookSecretMode === 'keep'
                                ? zh
                                  ? '已配置，留空保持原值；输入新地址可替换'
                                  : 'Configured — leave blank to keep, or enter new URL'
                                : 'https://example.com/api/webhook'
                            }
                            value={webhookSecretDraft}
                            onChange={(e) => {
                              const val = e.target.value;
                              setWebhookSecretDraft(val);
                              setWebhookSecretMode(val.trim().length > 0 ? 'replace' : 'keep');
                            }}
                            className="font-mono"
                            style={{
                              width: '100%',
                              height: 33,
                              padding: '0 36px 0 10px',
                              borderRadius: 'var(--radius-lg)',
                              backgroundColor: 'var(--surface)',
                              border: '1px solid var(--border)',
                              color: 'var(--foreground)',
                              fontSize: 12.5,
                            }}
                          />
                          <button
                            type="button"
                            aria-label={
                              showWebhookUrl
                                ? zh
                                  ? '隐藏 Webhook POST 地址'
                                  : 'Hide Webhook POST URL'
                                : zh
                                  ? '显示 Webhook POST 地址'
                                  : 'Show Webhook POST URL'
                            }
                            aria-pressed={showWebhookUrl}
                            title={
                              showWebhookUrl
                                ? zh
                                  ? '隐藏内容'
                                  : 'Hide'
                                : zh
                                  ? '显示内容'
                                  : 'Show'
                            }
                            onClick={() => setShowWebhookUrl((v) => !v)}
                            style={{
                              position: 'absolute',
                              right: 4,
                              width: 26,
                              height: 26,
                              borderRadius: 'var(--radius-md)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              color: 'var(--muted)',
                              backgroundColor: 'transparent',
                              border: 'none',
                            }}
                          >
                            {showWebhookUrl ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                        </div>
                      </label>
                      {webhookConfigured && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            fontSize: 11.5,
                            color: 'var(--dim)',
                          }}
                        >
                          <span className="font-mono">
                            {webhookSecretMode === 'clear'
                              ? zh
                                ? '保存后将清空已存 Webhook 地址'
                                : 'Saved Webhook URL will be cleared on save'
                              : webhookSecretMode === 'replace'
                                ? zh
                                  ? '保存后将替换为新输入的 Webhook 地址'
                                  : 'Saved Webhook URL will be replaced on save'
                                : `${zh ? '当前已配置：' : 'Configured: '}${pushForm.webhookUrl ?? '***'}`}
                          </span>
                          {webhookSecretMode === 'clear' ? (
                            <button
                              type="button"
                              aria-label={zh ? '撤销清空 Webhook 地址' : 'Undo clear Webhook URL'}
                              onClick={() => setWebhookSecretMode('keep')}
                              style={{
                                fontSize: 11.5,
                                color: 'var(--accent)',
                                backgroundColor: 'transparent',
                                border: 'none',
                                padding: 0,
                              }}
                            >
                              {zh ? '撤销' : 'Undo'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              aria-label={zh ? '清空 Webhook POST 地址' : 'Clear Webhook POST URL'}
                              onClick={() => {
                                setWebhookSecretDraft('');
                                setWebhookSecretMode('clear');
                                setShowWebhookUrl(false);
                              }}
                              style={{
                                fontSize: 11.5,
                                color: 'var(--muted)',
                                backgroundColor: 'transparent',
                                border: 'none',
                                padding: 0,
                              }}
                            >
                              {zh ? '清空' : 'Clear'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Anti-Spam Quiet Window */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '9px 11px',
                    borderRadius: 'var(--radius-lg)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12.5, fontWeight: 500 }}>
                      {zh
                        ? `桌面失焦满 ${pushForm.quietWhenFocusedSecs} 秒才推送`
                        : `Only push after desktop unfocused for ${pushForm.quietWhenFocusedSecs}s`}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                      {zh
                        ? '当你在电脑前使用 dudu 时自动静音，避免桌面与手机双重打扰'
                        : 'Suppresses mobile notifications while you are actively working on desktop'}
                    </div>
                  </div>

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="number"
                      min={0}
                      max={3600}
                      value={pushForm.quietWhenFocusedSecs}
                      onChange={(e) =>
                        setPushForm((prev) => ({
                          ...prev,
                          quietWhenFocusedSecs: Math.max(0, Number(e.target.value) || 0),
                        }))
                      }
                      className="font-mono"
                      style={{
                        width: 68,
                        height: 30,
                        padding: '0 8px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--background)',
                        border: '1px solid var(--border)',
                        color: 'var(--foreground)',
                        fontSize: 12.5,
                        textAlign: 'right',
                      }}
                    />
                    <span style={{ fontSize: 12, color: 'var(--dim)' }}>{zh ? '秒' : 's'}</span>
                  </div>
                </div>

                {/* Event Toggles */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                  <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    {zh ? '触发推送的事件类型' : 'Alert Triggers'}
                  </span>

                  {(
                    [
                      {
                        key: 'notifyBlocked',
                        title: zh ? '线程阻塞 / 等待你拍板决定' : 'Thread Blocked / Decision Needed',
                        desc: zh
                          ? 'Worker 遇到分支决策或风险动作挂起时立即提醒'
                          : 'Notify when a worker thread pauses for your decision',
                      },
                      {
                        key: 'notifyPmDialog',
                        title: zh ? 'PM 发起结构化提问卡片' : 'PM Question Card / Option Prompt',
                        desc: zh
                          ? 'PM 需要你确认方案或选择参数时推送'
                          : 'Notify when a PM posts an interactive question card',
                      },
                      {
                        key: 'notifyPmReply',
                        title: zh ? 'PM 普通阶段汇报与回复' : 'General PM Replies',
                        desc: zh
                          ? '每条 PM 回复完成时均推送（高频任务建议关闭）'
                          : 'Notify on every PM reply (can be noisy on busy projects)',
                      },
                    ] as const
                  ).map((item) => (
                    <div
                      key={item.key}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '8px 11px',
                        borderRadius: 'var(--radius-lg)',
                        backgroundColor: 'var(--surface)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 500 }}>{item.title}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>{item.desc}</div>
                      </div>
                      <ToggleSwitch
                        checked={Boolean(pushForm[item.key])}
                        ariaLabel={item.title}
                        onChange={(next) =>
                          setPushForm((prev) => ({ ...prev, [item.key]: next }))
                        }
                      />
                    </div>
                  ))}
                </div>

                {pushFeedback && (
                  <div
                    role="status"
                    style={{
                      padding: '8px 11px',
                      borderRadius: 'var(--radius-lg)',
                      fontSize: 12.5,
                      backgroundColor: pushFeedback.ok
                        ? 'color-mix(in srgb, var(--ansi2) 14%, transparent)'
                        : 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
                      border: `1px solid ${
                        pushFeedback.ok
                          ? 'color-mix(in srgb, var(--ansi2) 35%, transparent)'
                          : 'color-mix(in srgb, var(--ansi1) 35%, transparent)'
                      }`,
                      color: pushFeedback.ok ? 'var(--ansi2)' : 'var(--ansi1)',
                    }}
                  >
                    {pushFeedback.text}
                  </div>
                )}

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'flex-end',
                    gap: 8,
                    paddingTop: 2,
                  }}
                >
                  <button
                    type="button"
                    disabled={testingPush || savingPush}
                    onClick={() => void handleTestPush()}
                    style={{
                      height: 32,
                      padding: '0 13px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--raised)',
                      border: '1px solid var(--border)',
                      color: 'var(--foreground)',
                      fontSize: 12.5,
                      fontWeight: 500,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    {testingPush ? <Loader2 size={13} className="spinner" /> : <Send size={13} />}
                    <span>{zh ? '发送测试推送' : 'Test Push'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={savingPush || testingPush}
                    onClick={() => void handleSavePush()}
                    style={{
                      height: 32,
                      padding: '0 14px',
                      borderRadius: 'var(--radius-lg)',
                      backgroundColor: 'var(--solid)',
                      color: 'var(--solid-fg)',
                      fontSize: 12.5,
                      fontWeight: 600,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    {savingPush && <Loader2 size={13} className="spinner" />}
                    <span>{zh ? '保存推送设置' : 'Save Push Settings'}</span>
                  </button>
                </div>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default GatewaySettingsModal;
