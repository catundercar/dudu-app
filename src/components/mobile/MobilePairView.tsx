import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ClipboardPaste,
  Globe,
  Link2,
  Loader2,
  Monitor,
  Moon,
  Pencil,
  QrCode,
  RefreshCw,
  Server,
  Smartphone,
  Sun,
  Trash2,
  Wifi,
} from 'lucide-react';
import type { Lang, ThemeName } from '../../domain';
import { defaultDeviceName, isAndroidPlatform } from '../../bridge/tauri';
import {
  classifyPairingError,
  cleanPairingCode,
  type DiscoveredGatewayHost,
  formatGatewayUrlValidationError,
  formatPairingCodeInput,
  getWebGatewayOriginFallback,
  inferHostDisplayName,
  mergeAndDeduplicateDiscoveredHosts,
  mobileHostAdapter,
  isHostReachable,
  type MobileConnectionStatus,
  normalizeGatewayUrl,
  type RemoteHostRecord,
  validateAndNormalizeGatewayUrl,
} from './mobileHostAdapter';
import { DuduSmileGlyph } from './MobileProjectInfoSheet';

export interface MobilePairPrefill {
  url?: string;
  altUrl?: string;
  code?: string;
  name?: string;
  autoSubmit?: boolean;
  nonce?: number;
}

export interface MobilePairViewProps {
  hosts: RemoteHostRecord[];
  activeHostId: string | null;
  connectionStatus: MobileConnectionStatus;
  prefill?: MobilePairPrefill | null;
  lang: Lang;
  theme: ThemeName;
  onToggleLang: () => void;
  onCycleTheme: () => void;
  onPaired: (host: RemoteHostRecord) => Promise<void> | void;
  onSelectHost: (host: RemoteHostRecord) => Promise<void> | void;
  onUpdateHost?: (hostId: string, patch: { name: string; url: string }) => Promise<void> | void;
  onRemoveHost: (
    hostId: string,
  ) => Promise<{ remoteRevoked: boolean; reason: string } | void> | void;
  onBack?: () => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}

export const MobilePairView: React.FC<MobilePairViewProps> = ({
  hosts,
  activeHostId,
  connectionStatus,
  prefill,
  lang,
  theme,
  onToggleLang,
  onCycleTheme,
  onPaired,
  onSelectHost,
  onUpdateHost,
  onRemoveHost,
  onBack,
  onRegisterBackHandler,
}) => {
  const zh = lang === 'zh';
  const isLight = theme === 'paper';
  const fallbackDeviceLabel = useMemo(() => {
    const inferred = defaultDeviceName();
    return inferred === 'dudu Desktop' || inferred === 'dudu Remote Client'
      ? isAndroidPlatform()
        ? 'Android'
        : 'iPhone'
      : inferred;
  }, []);

  const [hostUrl, setHostUrl] = useState<string>(
    () => prefill?.url || getWebGatewayOriginFallback() || '',
  );
  const [altHostUrl, setAltHostUrl] = useState<string>(() => prefill?.altUrl || '');
  const [pairingCode, setPairingCode] = useState<string>(() =>
    prefill?.code ? formatPairingCodeInput(prefill.code) : '',
  );
  const [hostName, setHostName] = useState<string>(() => prefill?.name ?? '');
  const [deviceName, setDeviceName] = useState<string>(() => fallbackDeviceLabel);

  const [quickLinkOpen, setQuickLinkOpen] = useState<boolean>(false);
  const [quickLinkValue, setQuickLinkValue] = useState<string>('');
  const [pasteNotice, setPasteNotice] = useState<string>('');
  const [pairingBusy, setPairingBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [swipedHostId, setSwipedHostId] = useState<string | null>(null);
  const [touchStartX, setTouchStartX] = useState<number | null>(null);
  const [editingHostId, setEditingHostId] = useState<string | null>(null);
  const [editName, setEditName] = useState<string>('');
  const [editUrl, setEditUrl] = useState<string>('');
  const [editError, setEditError] = useState<string>('');
  const [editSaving, setEditSaving] = useState<boolean>(false);
  const [editSavedNotice, setEditSavedNotice] = useState<string>('');
  const [confirmingRemoveHostId, setConfirmingRemoveHostId] = useState<string | null>(null);
  const [removingHostId, setRemovingHostId] = useState<string | null>(null);
  const [removeNotice, setRemoveNotice] = useState<string>('');
  const [bonjourHosts, setBonjourHosts] = useState<DiscoveredGatewayHost[]>([]);
  const [subnetHosts, setSubnetHosts] = useState<DiscoveredGatewayHost[]>([]);
  const [bonjourBusy, setBonjourBusy] = useState<boolean>(false);
  const [subnetBusy, setSubnetBusy] = useState<boolean>(false);
  const [detectedLocalIps, setDetectedLocalIps] = useState<string[]>(() =>
    mobileHostAdapter.getDetectedLocalIps(),
  );

  const discoveredHosts = useMemo(
    () => mergeAndDeduplicateDiscoveredHosts(bonjourHosts, subnetHosts),
    [bonjourHosts, subnetHosts],
  );
  const discovering = bonjourBusy || subnetBusy;

  const lastAppliedPrefillKeyRef = useRef<number | string | null>(null);
  const formRef = useRef({ hostUrl, deviceName });
  formRef.current = { hostUrl, deviceName };
  const codeInputRef = useRef<HTMLInputElement | null>(null);
  const bonjourSeqRef = useRef<number>(0);
  const subnetSeqRef = useRef<number>(0);
  const subnetRanForIpSigRef = useRef<string>('');
  const editSaveSeqRef = useRef<number>(0);
  const editSavedTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      editSaveSeqRef.current += 1;
      if (editSavedTimerRef.current !== null) {
        window.clearTimeout(editSavedTimerRef.current);
        editSavedTimerRef.current = null;
      }
    },
    [],
  );

  const syncBonjourHosts = useCallback(async () => {
    const seq = ++bonjourSeqRef.current;
    setBonjourBusy(true);
    try {
      const found = await mobileHostAdapter.discoverLocalHosts({
        includeBonjour: true,
        includeSubnetSweep: false,
      });
      if (seq === bonjourSeqRef.current) {
        setBonjourHosts(found);
      }
    } catch {
      /* ignore bonjour sync errors */
    } finally {
      if (seq === bonjourSeqRef.current) {
        setBonjourBusy(false);
      }
    }
  }, []);

  const runSubnetSweep = useCallback(async (force = false) => {
    const ips = mobileHostAdapter.getDetectedLocalIps();
    setDetectedLocalIps(ips);
    const ipSig = ips.slice().sort().join(',');
    if (!ipSig) {
      return;
    }
    if (!force && subnetRanForIpSigRef.current === ipSig) {
      return;
    }
    subnetRanForIpSigRef.current = ipSig;
    const seq = ++subnetSeqRef.current;
    setSubnetBusy(true);
    try {
      const found = await mobileHostAdapter.discoverLocalHosts({
        includeBonjour: false,
        includeSubnetSweep: true,
      });
      if (seq === subnetSeqRef.current) {
        setSubnetHosts(found);
      }
    } catch {
      /* ignore subnet scan errors */
    } finally {
      if (seq === subnetSeqRef.current) {
        setSubnetBusy(false);
      }
    }
  }, []);

  const handleManualRefreshDiscovery = useCallback(() => {
    mobileHostAdapter.triggerNativeDiscoveryScan();
    void syncBonjourHosts();
    void runSubnetSweep(true);
  }, [syncBonjourHosts, runSubnetSweep]);

  useEffect(() => {
    mobileHostAdapter.requestNativeDiscoverySync();
    void syncBonjourHosts();
    void runSubnetSweep(false);
    const unlistenBonjour = mobileHostAdapter.onBonjourHostsChange(() => {
      void syncBonjourHosts();
      void runSubnetSweep(false);
    });
    const fallbackTimer = window.setTimeout(() => {
      if (!subnetRanForIpSigRef.current) {
        mobileHostAdapter.requestNativeDiscoverySync();
        void syncBonjourHosts();
        void runSubnetSweep(false);
      }
    }, 1500);
    return () => {
      unlistenBonjour();
      window.clearTimeout(fallbackTimer);
    };
  }, [syncBonjourHosts, runSubnetSweep]);

  const handleSelectDiscoveredHost = useCallback(
    (dHost: DiscoveredGatewayHost) => {
      setHostUrl(dHost.url);
      setHostName(dHost.name);
      setErrorMessage('');
      setPasteNotice(
        zh
          ? `已选择 ${dHost.name}，请输入主机显示的 8 位配对码`
          : `Selected ${dHost.name}. Enter the 8-digit pairing code.`,
      );
      window.setTimeout(() => setPasteNotice(''), 3200);
      window.requestAnimationFrame(() => {
        codeInputRef.current?.focus();
      });
    },
    [zh],
  );

  useEffect(() => {
    if (!prefill) {
      lastAppliedPrefillKeyRef.current = null;
      return;
    }
    const key = prefill.nonce ?? JSON.stringify([
      prefill.url, prefill.altUrl, prefill.code, prefill.name, prefill.autoSubmit,
    ]);
    if (lastAppliedPrefillKeyRef.current === key) return;
    lastAppliedPrefillKeyRef.current = key;
    const { hostUrl, deviceName } = formRef.current;
    const nextUrl =
      prefill.url !== undefined ? prefill.url || getWebGatewayOriginFallback() : hostUrl;
    if (prefill.url !== undefined) {
      setHostUrl(nextUrl);
    } else {
      const webOrigin = getWebGatewayOriginFallback();
      if (webOrigin) {
        setHostUrl((prev) => prev || webOrigin);
      }
    }
    if (prefill.altUrl !== undefined) setAltHostUrl(prefill.altUrl || '');
    const digits = prefill.code !== undefined ? cleanPairingCode(prefill.code) : '';
    if (prefill.code !== undefined) setPairingCode(formatPairingCodeInput(prefill.code));
    if (prefill.name !== undefined) setHostName(prefill.name);
    setErrorMessage('');

    if (prefill.autoSubmit && nextUrl && digits.length === 8) {
      setPairingBusy(true);
      void mobileHostAdapter
        .pairWithGateway({
          url: nextUrl,
          altUrl: prefill.altUrl,
          code: digits,
          deviceName: deviceName.trim() || fallbackDeviceLabel,
          name: prefill.name || inferHostDisplayName(nextUrl),
        })
        .then(async (paired) => {
          setPairingCode('');
          await onPaired(paired);
        })
        .catch((err) => {
          setErrorMessage(classifyPairingError(err, lang));
        })
        .finally(() => {
          setPairingBusy(false);
        });
    }
  }, [prefill, fallbackDeviceLabel, lang, onPaired]);

  const applyDeepLinkString = useCallback(
    (rawLink: string): boolean => {
      const parsed = mobileHostAdapter.parseDuduDeepLink(rawLink);
      if (parsed?.kind === 'pair') {
        if (parsed.url) setHostUrl(parsed.url);
        setAltHostUrl(parsed.altUrl || '');
        if (parsed.code) setPairingCode(formatPairingCodeInput(parsed.code));
        if (parsed.name) setHostName(parsed.name);
        if (parsed.deviceName) setDeviceName(parsed.deviceName);
        setErrorMessage('');
        setQuickLinkOpen(false);
        setQuickLinkValue('');
        setPasteNotice(
          zh ? '已自动填入配对地址与 8 位配对码' : 'Auto-filled gateway URL & pairing code',
        );
        window.setTimeout(() => setPasteNotice(''), 2600);
        return true;
      }
      return false;
    },
    [zh],
  );

  const handlePastePairLink = useCallback(async () => {
    setErrorMessage('');
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
        const clip = await navigator.clipboard.readText();
        if (clip && applyDeepLinkString(clip)) {
          return;
        }
        if (clip?.trim()) {
          setQuickLinkOpen(true);
          setQuickLinkValue(clip.trim());
          setErrorMessage(
            zh
              ? '剪贴板内容未识别为 dudu://pair 链接，请粘贴完整链接'
              : 'Clipboard did not contain a dudu://pair link. Paste it below.',
          );
          return;
        }
      }
    } catch {
      /* Clipboard read denied on iOS Safari without gesture; open inline link box */
    }
    setQuickLinkOpen((prev) => !prev);
  }, [applyDeepLinkString, zh]);

  const handleQuickLinkChange = useCallback(
    (val: string) => {
      setQuickLinkValue(val);
      if (val.includes('dudu://') || (val.includes('url=') && val.includes('code='))) {
        applyDeepLinkString(val);
      }
    },
    [applyDeepLinkString],
  );

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setErrorMessage('');

      if (hostUrl.trim().startsWith('dudu://')) {
        const extracted = mobileHostAdapter.parseDuduDeepLink(hostUrl.trim());
        if (extracted?.kind === 'pair') {
          const nextUrl = extracted.url;
          const nextCode = extracted.code || cleanPairingCode(pairingCode);
          setHostUrl(nextUrl);
          setPairingCode(formatPairingCodeInput(nextCode));
          if (extracted.name && !hostName) setHostName(extracted.name);
          if (nextUrl && nextCode.length === 8) {
            setPairingBusy(true);
            try {
              const paired = await mobileHostAdapter.pairWithGateway({
                url: nextUrl,
                code: nextCode,
                deviceName: deviceName.trim() || fallbackDeviceLabel,
                name: extracted.name || hostName.trim() || undefined,
              });
              await onPaired(paired);
            } catch (err) {
              setErrorMessage(classifyPairingError(err, lang));
            } finally {
              setPairingBusy(false);
            }
            return;
          }
        }
      }

      const cleanUrl = hostUrl.trim();
      const digits = cleanPairingCode(pairingCode);

      if (!cleanUrl) {
        setErrorMessage(
          zh ? '请输入主机地址（如 mac.tailnet.ts.net:7341）' : 'Enter a host gateway URL.',
        );
        return;
      }
      if (digits.length !== 8) {
        setErrorMessage(
          zh ? '配对码错误：请输入完整的 8 位数字配对码' : 'Enter the full 8-digit pairing code.',
        );
        return;
      }

      setPairingBusy(true);
      try {
        const resolvedName = hostName.trim() || inferHostDisplayName(cleanUrl);
        const paired = await mobileHostAdapter.pairWithGateway({
          url: cleanUrl,
          altUrl: altHostUrl || undefined,
          code: digits,
          deviceName: deviceName.trim() || fallbackDeviceLabel,
          name: resolvedName,
        });
        setPairingCode('');
        await onPaired(paired);
      } catch (err) {
        setErrorMessage(classifyPairingError(err, lang));
      } finally {
        setPairingBusy(false);
      }
    },
    [hostUrl, altHostUrl, pairingCode, hostName, deviceName, lang, zh, onPaired],
  );

  const qrFileInputRef = useRef<HTMLInputElement | null>(null);

  const handleScanQrClick = useCallback(() => {
    setErrorMessage('');
    if (mobileHostAdapter.openNativeQrScanner()) {
      return;
    }
    qrFileInputRef.current?.click();
  }, []);

  const handleQrPhotoFallback = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const BarcodeDetectorCtor = (
          window as unknown as {
            BarcodeDetector?: new (opts: { formats: string[] }) => {
              detect: (source: ImageBitmap) => Promise<Array<{ rawValue?: string }>>;
            };
          }
        ).BarcodeDetector;
        if (BarcodeDetectorCtor && typeof createImageBitmap === 'function') {
          const bmp = await createImageBitmap(file);
          const detector = new BarcodeDetectorCtor({ formats: ['qr_code'] });
          const results = await detector.detect(bmp);
          bmp.close?.();
          const raw = results[0]?.rawValue?.trim() || '';
          if (raw && applyDeepLinkString(raw)) {
            return;
          }
        }
        setErrorMessage(
          zh
            ? '当前浏览器不支持网页二维码解析，请直接使用 iPhone 系统相机扫码或点选上方局域网主机'
            : 'Use the native dudu iOS app or iPhone Camera app to scan the QR code.',
        );
      } catch {
        setErrorMessage(
          zh
            ? '未能识别图片中的配对二维码，请重试或直接输入 8 位配对码'
            : 'Could not decode a pairing QR code from that image.',
        );
      }
    },
    [applyDeepLinkString, zh],
  );

  const cancelEditingHost = useCallback(() => {
    editSaveSeqRef.current += 1;
    setEditSaving(false);
    setEditingHostId(null);
    setEditError('');
  }, []);

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      if (confirmingRemoveHostId) {
        setConfirmingRemoveHostId(null);
        return true;
      }
      if (editingHostId) {
        cancelEditingHost();
        return true;
      }
      if (quickLinkOpen) {
        setQuickLinkOpen(false);
        return true;
      }
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [onRegisterBackHandler, confirmingRemoveHostId, editingHostId, quickLinkOpen, cancelEditingHost]);

  const handleConfirmRemoveHost = useCallback(
    async (host: RemoteHostRecord) => {
      if (removingHostId) return;
      setRemovingHostId(host.id);
      setRemoveNotice('');
      try {
        const res = await onRemoveHost(host.id);
        setConfirmingRemoveHostId((cur) => (cur === host.id ? null : cur));
        setSwipedHostId((cur) => (cur === host.id ? null : cur));
        if (
          res &&
          !res.remoteRevoked &&
          (res.reason === 'offline' || res.reason === 'unsupported')
        ) {
          setRemoveNotice(
            zh
              ? `已从本机移除「${host.name}」，但当前未能联系到主机吊销令牌。请回到主机端手动吊销该设备。`
              : `Removed "${host.name}" locally, but the host could not be reached to revoke its token. Revoke this device on the host when it is online.`,
          );
        }
      } finally {
        setRemovingHostId(null);
      }
    },
    [onRemoveHost, removingHostId, zh],
  );

  const startEditingHost = useCallback(
    (host: RemoteHostRecord) => {
      if (editingHostId === host.id) {
        cancelEditingHost();
        return;
      }
      editSaveSeqRef.current += 1;
      setEditSaving(false);
      setEditSavedNotice('');
      setConfirmingRemoveHostId(null);
      setSwipedHostId(null);
      setEditingHostId(host.id);
      setEditName(host.name);
      setEditUrl(host.url);
      setEditError('');
    },
    [editingHostId, cancelEditingHost],
  );

  const handleSaveEditHost = useCallback(
    async (hostId: string) => {
      if (editSaving) return;
      const cleanName = editName.trim();
      if (!cleanName) {
        setEditError(zh ? '请输入主机展示名称' : 'Enter a display name for this host.');
        return;
      }
      const checked = validateAndNormalizeGatewayUrl(editUrl);
      if (!checked.ok) {
        setEditError(formatGatewayUrlValidationError(checked.code, lang));
        return;
      }
      const saveSeq = ++editSaveSeqRef.current;
      setEditSaving(true);
      setEditError('');
      try {
        if (onUpdateHost) {
          await onUpdateHost(hostId, { name: cleanName, url: checked.url });
        } else {
          await mobileHostAdapter.updateRemoteHost(hostId, {
            name: cleanName,
            url: checked.url,
          });
        }
        if (editSaveSeqRef.current === saveSeq) {
          setEditingHostId((cur) => (cur === hostId ? null : cur));
          setEditSavedNotice(zh ? '主机配置已保存' : 'Host settings saved');
          if (editSavedTimerRef.current !== null) {
            window.clearTimeout(editSavedTimerRef.current);
          }
          editSavedTimerRef.current = window.setTimeout(() => {
            setEditSavedNotice('');
            editSavedTimerRef.current = null;
          }, 2600);
        }
      } catch (err) {
        if (editSaveSeqRef.current === saveSeq) {
          setEditError(
            err instanceof Error
              ? err.message
              : zh
                ? '保存主机配置失败，请重试'
                : 'Failed to update host settings.',
          );
        }
      } finally {
        if (editSaveSeqRef.current === saveSeq) {
          setEditSaving(false);
        }
      }
    },
    [editSaving, editName, editUrl, zh, lang, onUpdateHost],
  );
  const digitsCount = cleanPairingCode(pairingCode).length;

  return (
    <div
      data-testid="mobile-pair-view"
      className="scrollbar-hidden"
      style={{
        flex: 1,
        minHeight: 0,
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--m-bg)',
        color: 'var(--m-ink)',
        overflowY: 'auto',
        overscrollBehaviorY: 'contain',
        WebkitOverflowScrolling: 'touch',
      }}
    >
      {/* Top Safe-Area Navigation Bar (extends smoothly behind Dynamic Island via --mobile-header-safe-top) */}
      <header
        data-testid="mobile-pair-header"
        style={{
          paddingTop: 'var(--mobile-header-safe-top, env(safe-area-inset-top))',
          height: 'calc(48px + var(--mobile-header-safe-top, env(safe-area-inset-top)))',
          minHeight: 'calc(48px + var(--mobile-header-safe-top, env(safe-area-inset-top)))',
          paddingLeft: 16,
          paddingRight: 16,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          backgroundColor: 'var(--m-bg)',
          position: 'sticky',
          top: 0,
          zIndex: 20,
        }}
      >
        <div style={{ minWidth: 76, display: 'flex', alignItems: 'center' }}>
          {onBack && hosts.length > 0 ? (
            <button
              type="button"
              data-testid="mobile-pair-back-btn"
              className="mobile-circle-btn"
              aria-label={zh ? '返回' : 'Back'}
              onClick={onBack}
            >
              <ChevronLeft size={19} />
            </button>
          ) : (
            <div
              style={{
                width: 36,
                height: 36,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--m-surface-2)',
                border: '1px solid var(--m-line)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <DuduSmileGlyph size={17} />
            </div>
          )}
        </div>

        <span style={{ fontSize: 15.5, fontWeight: 600, color: 'var(--m-ink)' }}>
          {hosts.length > 0
            ? zh
              ? '主机管理'
              : 'Hosts & Pairing'
            : zh
              ? '配对主机'
              : 'Pair Host'}
        </span>

        <div
          style={{
            minWidth: 76,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 6,
          }}
        >
          <button
            type="button"
            className="mobile-circle-btn"
            onClick={onToggleLang}
            aria-label={zh ? '切换语言' : 'Switch language'}
            style={{ fontSize: 12, fontWeight: 600 }}
          >
            {zh ? 'EN' : '中'}
          </button>
          <button
            type="button"
            className="mobile-circle-btn"
            onClick={onCycleTheme}
            aria-label={isLight ? 'Switch to Dark' : 'Switch to Light'}
          >
            {isLight ? <Moon size={15} /> : <Sun size={15} />}
          </button>
        </div>
      </header>

      {/* Scrollable Content */}
      <div
        style={{
          width: '100%',
          maxWidth: 480,
          margin: '0 auto',
          padding: '16px 18px calc(36px + var(--mobile-safe-bottom, env(safe-area-inset-bottom)))',
          display: 'flex',
          flexDirection: 'column',
          gap: 20,
        }}
      >
        {removeNotice && (
          <div
            data-testid="remove-host-offline-notice"
            role="status"
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'color-mix(in srgb, var(--m-dot-warn) 12%, var(--m-surface))',
              border: '1px solid color-mix(in srgb, var(--m-dot-warn) 32%, transparent)',
              color: 'var(--m-ink)',
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            {removeNotice}
          </div>
        )}

        {/* Saved Hosts List */}
        {hosts.length > 0 && (
          <section
            data-testid="saved-hosts-section"
            style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                fontSize: 12.5,
                color: 'var(--m-ink-3)',
                fontWeight: 500,
              }}
            >
              <span>{zh ? '已连接主机' : 'Saved Hosts'}</span>
              <span className="font-mono tabular-nums">{hosts.length}</span>
            </div>

            {editSavedNotice && (
              <div
                data-testid="edit-host-saved-notice"
                role="status"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 12,
                  color: 'var(--m-dot-work)',
                  fontWeight: 500,
                }}
              >
                <Check size={13} style={{ flexShrink: 0 }} />
                <span>{editSavedNotice}</span>
              </div>
            )}

            <div
              style={{
                borderRadius: 'var(--radius-bubble)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line-strong)',
                overflow: 'hidden',
              }}
            >
              {hosts.map((host, idx) => {
                const isActive = host.id === activeHostId || (!activeHostId && idx === 0);
                const hostOnline =
                  isActive
                    ? isHostReachable(connectionStatus)
                    : host.online !== false && host.status !== 'offline';
                const isUnauthorized = isActive && connectionStatus === 'unauthorized';
                const isSwiped = swipedHostId === host.id;
                const isEditing = editingHostId === host.id;
                const isConfirmingRemove = confirmingRemoveHostId === host.id;
                const isRemoving = removingHostId === host.id;

                const dotColor = isUnauthorized
                  ? 'var(--m-dot-warn)'
                  : hostOnline
                    ? 'var(--m-dot-work)'
                    : 'var(--m-ink-3)';

                return (
                  <div
                    key={host.id}
                    data-testid={`saved-host-${host.id}`}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      borderBottom:
                        idx < hosts.length - 1 ? '1px solid var(--m-line)' : 'none',
                    }}
                  >
                    <div
                      onTouchStart={(e) => {
                        if (isEditing) return;
                        setTouchStartX(e.touches[0]?.clientX ?? null);
                      }}
                      onTouchEnd={(e) => {
                        if (isEditing || touchStartX === null) return;
                        const endX = e.changedTouches[0]?.clientX ?? touchStartX;
                        const dx = endX - touchStartX;
                        if (dx < -44) setSwipedHostId(host.id);
                        else if (dx > 30 && isSwiped) setSwipedHostId(null);
                        setTouchStartX(null);
                      }}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        minHeight: 58,
                        padding: '10px 14px',
                        gap: 8,
                      }}
                    >
                      <button
                        type="button"
                        data-testid={`select-host-${host.id}`}
                        onClick={() => void onSelectHost(host)}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 11,
                          textAlign: 'left',
                        }}
                      >
                        <div
                          style={{
                            width: 36,
                            height: 36,
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor: 'var(--m-surface-2)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: 'var(--m-ink)',
                            flexShrink: 0,
                            position: 'relative',
                          }}
                        >
                          <Server size={15} />
                          <span
                            style={{
                              position: 'absolute',
                              right: 0,
                              bottom: 0,
                              width: 9,
                              height: 9,
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: dotColor,
                              border: '2px solid var(--m-surface)',
                            }}
                          />
                        </div>

                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span
                              style={{
                                fontSize: 15,
                                fontWeight: 600,
                                color: 'var(--m-ink)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {host.name}
                            </span>
                            {isActive && (
                              <span
                                style={{
                                  padding: '1px 7px',
                                  borderRadius: 'var(--radius-pill)',
                                  fontSize: 10.5,
                                  fontWeight: 500,
                                  color: isUnauthorized ? 'var(--m-dot-warn)' : 'var(--m-ink-2)',
                                  backgroundColor: 'var(--m-surface-2)',
                                  flexShrink: 0,
                                }}
                              >
                                {isUnauthorized
                                  ? zh
                                    ? '需重配'
                                    : 'Re-auth'
                                  : zh
                                    ? '当前'
                                    : 'Active'}
                              </span>
                            )}
                          </div>
                          <div
                            className="font-mono"
                            style={{
                              fontSize: 12,
                              color: 'var(--m-ink-3)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              marginTop: 2,
                            }}
                          >
                            {host.url.replace(/^https?:\/\//i, '')}
                          </div>
                        </div>

                        {isActive && !isSwiped && !isEditing && (
                          <Check size={16} style={{ color: 'var(--m-ink)', flexShrink: 0 }} />
                        )}
                      </button>

                      <button
                        type="button"
                        data-testid={`edit-host-${host.id}`}
                        aria-label={zh ? `编辑 ${host.name}` : `Edit ${host.name}`}
                        onClick={() => startEditingHost(host)}
                        style={{
                          height: 32,
                          padding: '0 8px',
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: isEditing ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                          color: isEditing ? 'var(--m-cta-ink)' : 'var(--m-ink-2)',
                          fontSize: 12,
                          fontWeight: 500,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <Pencil size={13.5} />
                      </button>

                      <button
                        type="button"
                        data-testid={`remove-host-${host.id}`}
                        aria-label={zh ? `移除 ${host.name}` : `Remove ${host.name}`}
                        onClick={() => {
                          if (isEditing) cancelEditingHost();
                          setConfirmingRemoveHostId((cur) => (cur === host.id ? null : host.id));
                        }}
                        style={{
                          height: 32,
                          padding: isSwiped ? '0 11px' : '0 8px',
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor:
                            isSwiped || isConfirmingRemove
                              ? 'var(--m-dot-warn)'
                              : 'var(--m-surface-2)',
                          color:
                            isSwiped || isConfirmingRemove
                              ? 'var(--on-emphasis)'
                              : 'var(--m-ink-2)',
                          fontSize: 12,
                          fontWeight: 500,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          flexShrink: 0,
                        }}
                      >
                        <Trash2 size={13.5} />
                        {isSwiped && <span>{zh ? '删除' : 'Remove'}</span>}
                      </button>
                    </div>

                    {isConfirmingRemove && (
                      <div
                        data-testid={`confirm-remove-host-panel-${host.id}`}
                        role="alert"
                        style={{
                          padding: '10px 14px 12px',
                          borderTop: '1px solid var(--m-line)',
                          backgroundColor: 'color-mix(in srgb, var(--m-dot-warn) 8%, var(--m-surface-2))',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 9,
                        }}
                      >
                        <div style={{ fontSize: 12, color: 'var(--m-ink)', lineHeight: 1.45 }}>
                          {zh
                            ? `确定移除「${host.name}」？移除前会尝试吊销主机端令牌，移除后需重新扫码配对。`
                            : `Remove "${host.name}"? dudu will attempt to revoke this device's token on the host first.`}
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                          <button
                            type="button"
                            data-testid={`cancel-remove-host-${host.id}`}
                            disabled={isRemoving}
                            onClick={() => setConfirmingRemoveHostId(null)}
                            style={{
                              height: 30,
                              padding: '0 12px',
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-surface)',
                              border: '1px solid var(--m-line-strong)',
                              color: 'var(--m-ink-2)',
                              fontSize: 12,
                              fontWeight: 500,
                            }}
                          >
                            {zh ? '取消' : 'Cancel'}
                          </button>
                          <button
                            type="button"
                            data-testid={`confirm-remove-host-${host.id}`}
                            disabled={isRemoving}
                            onClick={() => void handleConfirmRemoveHost(host)}
                            style={{
                              height: 30,
                              padding: '0 13px',
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-dot-warn)',
                              color: 'var(--on-emphasis)',
                              fontSize: 12,
                              fontWeight: 600,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                            }}
                          >
                            {isRemoving && <Loader2 size={12} className="spinner" />}
                            <span>{zh ? '确认移除' : 'Remove'}</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {isEditing && (
                      <div
                        data-testid={`edit-host-form-${host.id}`}
                        style={{
                          padding: '10px 14px 14px',
                          borderTop: '1px solid var(--m-line)',
                          backgroundColor: 'var(--m-surface-2)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 10,
                        }}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          <label
                            htmlFor={`edit-host-name-${host.id}`}
                            style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--m-ink-2)' }}
                          >
                            {zh ? '展示名称' : 'Display Name'}
                          </label>
                          <input
                            id={`edit-host-name-${host.id}`}
                            data-testid={`edit-host-name-${host.id}`}
                            type="text"
                            value={editName}
                            onChange={(e) => {
                              setEditName(e.target.value);
                              if (editError) setEditError('');
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleSaveEditHost(host.id);
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelEditingHost();
                              }
                            }}
                            placeholder={zh ? '例如：办公室 Mac Studio' : 'e.g. Office Mac Studio'}
                            style={{
                              width: '100%',
                              height: 38,
                              padding: '0 12px',
                              borderRadius: 'var(--radius-lg)',
                              backgroundColor: 'var(--m-surface)',
                              border: '1px solid var(--m-line-strong)',
                              color: 'var(--m-ink)',
                              fontSize: 14,
                            }}
                          />
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                          <label
                            htmlFor={`edit-host-url-${host.id}`}
                            style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--m-ink-2)' }}
                          >
                            {zh ? '主机地址 / IP' : 'Host Address / IP'}
                          </label>
                          <input
                            id={`edit-host-url-${host.id}`}
                            data-testid={`edit-host-url-${host.id}`}
                            type="url"
                            inputMode="url"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            value={editUrl}
                            onChange={(e) => {
                              setEditUrl(e.target.value);
                              if (editError) setEditError('');
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleSaveEditHost(host.id);
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                cancelEditingHost();
                              }
                            }}
                            placeholder="100.64.2.10:7341"
                            className="font-mono"
                            style={{
                              width: '100%',
                              height: 38,
                              padding: '0 12px',
                              borderRadius: 'var(--radius-lg)',
                              backgroundColor: 'var(--m-surface)',
                              border: '1px solid var(--m-line-strong)',
                              color: 'var(--m-ink)',
                              fontSize: 13.5,
                            }}
                          />
                          <div style={{ fontSize: 11, color: 'var(--m-ink-3)', lineHeight: 1.4 }}>
                            {zh
                              ? '保留原配对密钥，无需重新扫码；未填端口默认补全 :7341'
                              : 'Preserves your pairing token without re-pairing; defaults to :7341 if port omitted.'}
                          </div>
                        </div>

                        {editError && (
                          <div
                            data-testid={`edit-host-error-${host.id}`}
                            role="alert"
                            style={{
                              display: 'flex',
                              alignItems: 'flex-start',
                              gap: 6,
                              fontSize: 12,
                              color: 'var(--m-dot-warn)',
                              lineHeight: 1.4,
                            }}
                          >
                            <AlertCircle size={13.5} style={{ flexShrink: 0, marginTop: 2 }} />
                            <span>{editError}</span>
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
                            data-testid={`cancel-edit-host-${host.id}`}
                            onClick={cancelEditingHost}
                            disabled={editSaving}
                            style={{
                              height: 34,
                              padding: '0 14px',
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-surface)',
                              border: '1px solid var(--m-line-strong)',
                              color: 'var(--m-ink-2)',
                              fontSize: 13,
                              fontWeight: 500,
                            }}
                          >
                            {zh ? '取消' : 'Cancel'}
                          </button>
                          <button
                            type="button"
                            data-testid={`save-edit-host-${host.id}`}
                            onClick={() => void handleSaveEditHost(host.id)}
                            disabled={editSaving}
                            style={{
                              height: 34,
                              padding: '0 16px',
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--m-cta-bg)',
                              color: 'var(--m-cta-ink)',
                              fontSize: 13,
                              fontWeight: 600,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                              opacity: editSaving ? 0.65 : 1,
                            }}
                          >
                            {editSaving ? (
                              <Loader2 size={13.5} className="spinner" />
                            ) : (
                              <Check size={13.5} />
                            )}
                            <span>{zh ? '保存' : 'Save'}</span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Calm Hero Intro */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            textAlign: 'center',
            gap: 8,
            paddingTop: hosts.length > 0 ? 4 : 10,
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
          <div
            style={{
              fontSize: 19,
              fontWeight: 700,
              color: 'var(--m-ink)',
              letterSpacing: '-0.02em',
            }}
          >
            {hosts.length > 0
              ? zh
                ? '添加或更新开发主机'
                : 'Add or Re-pair Host'
              : zh
                ? '连接你的开发主机'
                : 'Connect Your Dev Host'}
          </div>
          <div style={{ fontSize: 13.5, color: 'var(--m-ink-2)', maxWidth: 330, lineHeight: 1.5 }}>
            {zh
              ? '自动发现同一局域网下的主机，或在主机运行 dudu-daemon pair 后输入 8 位配对码直连。'
              : 'Auto-discover hosts on your LAN, or run dudu-daemon pair and enter the 8-digit code.'}
          </div>
        </div>

        {/* Cursor-style Clean LAN Auto-Discovery Section */}
        <section
          data-testid="lan-discovery-section"
          style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 2px',
            }}
          >
            <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--m-ink-3)' }}>
              {zh ? '局域网自动发现' : 'Remote Control · LAN'}
            </span>
            <button
              type="button"
              data-testid="refresh-discovery-btn"
              onClick={handleManualRefreshDiscovery}
              aria-label={zh ? '重新扫描局域网主机' : 'Rescan LAN hosts'}
              style={{
                width: 28,
                height: 28,
                borderRadius: 'var(--radius-pill)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--m-ink-2)',
              }}
            >
              <RefreshCw size={13.5} className={discovering ? 'spinner' : undefined} />
            </button>
          </div>

          {discoveredHosts.length > 0 ? (
            <div
              style={{
                borderRadius: 'var(--radius-2xl)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line-strong)',
                overflow: 'hidden',
              }}
            >
              {discoveredHosts.map((dHost, idx) => {
                const normalizedCurrent = normalizeGatewayUrl(hostUrl);
                const isSelected = Boolean(normalizedCurrent && normalizedCurrent === dHost.url);
                const alreadySaved = hosts.some(
                  (h) => normalizeGatewayUrl(h.url) === dHost.url,
                );
                return (
                  <div
                    key={dHost.id}
                    data-testid={`discovered-host-${dHost.name}`}
                    onClick={() => handleSelectDiscoveredHost(dHost)}
                    style={{
                      minHeight: 54,
                      padding: '9px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      borderBottom:
                        idx < discoveredHosts.length - 1 ? '1px solid var(--m-line)' : 'none',
                      cursor: 'pointer',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 11,
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      <Monitor
                        size={16}
                        style={{
                          color: isSelected ? 'var(--m-ink)' : 'var(--m-ink-2)',
                          flexShrink: 0,
                        }}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: 14.5,
                            fontWeight: 600,
                            color: 'var(--m-ink)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {dHost.name}
                        </div>
                        <div
                          className="font-mono"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--m-ink-3)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            marginTop: 1,
                          }}
                        >
                          {dHost.displayAddress}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      data-testid={`pair-discovered-${dHost.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleSelectDiscoveredHost(dHost);
                      }}
                      style={{
                        height: 30,
                        padding: '0 13px',
                        borderRadius: 'var(--radius-pill)',
                        backgroundColor: isSelected ? 'var(--m-cta-bg)' : 'var(--m-surface-2)',
                        color: isSelected ? 'var(--m-cta-ink)' : 'var(--m-ink)',
                        border: isSelected ? '1px solid transparent' : '1px solid var(--m-line-strong)',
                        fontSize: 12.5,
                        fontWeight: 600,
                        flexShrink: 0,
                      }}
                    >
                      {alreadySaved
                        ? zh
                          ? '重配'
                          : 'Re-pair'
                        : isSelected
                          ? zh
                            ? '已选'
                            : 'Selected'
                          : zh
                            ? '配对'
                            : 'Pair'}
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              style={{
                minHeight: 44,
                padding: '10px 14px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                gap: 4,
                fontSize: 12.5,
                color: 'var(--m-ink-3)',
              }}
            >
              <span>
                {discovering
                  ? zh
                    ? '正在自动扫描局域网开发主机…'
                    : 'Scanning LAN for dev hosts…'
                  : zh
                    ? '暂未在当前局域网发现主机，可点右上角刷新或手动输入'
                    : 'No LAN hosts detected yet. Tap refresh or enter URL manually.'}
              </span>
              {!discovering && detectedLocalIps.length > 0 && (
                <span
                  data-testid="discovered-local-ips-hint"
                  className="font-mono"
                  style={{ fontSize: 11, color: 'var(--m-ink-3)', opacity: 0.85 }}
                >
                  {zh
                    ? `本机 IP: ${detectedLocalIps.join(', ')}`
                    : `Device IP: ${detectedLocalIps.join(', ')}`}
                </span>
              )}
            </div>
          )}
        </section>

        {/* Scan QR Code + Paste dudu://pair Link Buttons */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <input
            ref={qrFileInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => void handleQrPhotoFallback(e)}
            style={{ display: 'none' }}
          />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <button
              type="button"
              data-testid="scan-qr-pair-btn"
              onClick={handleScanQrClick}
              style={{
                width: '100%',
                minHeight: 46,
                padding: '10px 12px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-cta-bg)',
                color: 'var(--m-cta-ink)',
                fontSize: 14,
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 7,
              }}
            >
              <QrCode size={16} />
              <span>{zh ? '扫码配对' : 'Scan QR'}</span>
            </button>

            <button
              type="button"
              data-testid="paste-pair-link-btn"
              onClick={() => void handlePastePairLink()}
              style={{
                width: '100%',
                minHeight: 46,
                padding: '10px 12px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface-2)',
                border: '1px solid var(--m-line-strong)',
                color: 'var(--m-ink)',
                fontSize: 14,
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 7,
              }}
            >
              <ClipboardPaste size={15.5} style={{ color: 'var(--m-ink-2)' }} />
              <span>{zh ? '粘贴配对链接' : 'Paste Link'}</span>
            </button>
          </div>

          {quickLinkOpen && (
            <div
              className="animate-fade-in"
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-modal)',
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-line-strong)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <Link2 size={15} style={{ color: 'var(--m-ink-2)', flexShrink: 0 }} />
              <input
                type="text"
                data-testid="pair-link-input"
                value={quickLinkValue}
                onChange={(e) => handleQuickLinkChange(e.target.value)}
                placeholder="dudu://pair?url=https://...&code=12345678"
                autoCapitalize="none"
                autoCorrect="off"
                className="font-mono"
                style={{
                  flex: 1,
                  minWidth: 0,
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  fontSize: 16,
                  color: 'var(--m-ink)',
                }}
              />
            </div>
          )}

          {pasteNotice && (
            <div
              style={{
                fontSize: 12.5,
                color: 'var(--m-dot-work)',
                textAlign: 'center',
                fontWeight: 500,
              }}
            >
              ✓ {pasteNotice}
            </div>
          )}
        </div>

        {/* Manual Pairing Form Card (Clean Single-Language Labels + Monochrome CTA) */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          style={{
            borderRadius: 'var(--radius-bubble)',
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-line-strong)',
            padding: '16px',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          {/* Host Gateway Address */}
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--m-ink-2)' }}>
              {zh ? '主机地址' : 'Host Gateway Address'}
            </span>
            <div
              style={{
                minHeight: 44,
                padding: '0 12px',
                borderRadius: 'var(--radius-card)',
                backgroundColor: 'var(--m-surface-2)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <Globe size={15} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
              <input
                type="text"
                data-testid="pair-url-input"
                value={hostUrl}
                onChange={(e) => {
                  setHostUrl(e.target.value);
                  if (errorMessage) setErrorMessage('');
                }}
                placeholder="https://mac.tailnet.ts.net:7341"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono"
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 42,
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  fontSize: 16,
                  color: 'var(--m-ink)',
                }}
              />
            </div>
          </label>

          {/* 8-Digit Pairing Code */}
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--m-ink-2)' }}>
                {zh ? '8 位配对码' : '8-Digit Pairing Code'}
              </span>
              <span
                className="font-mono tabular-nums"
                style={{ fontSize: 11.5, color: 'var(--m-ink-3)' }}
              >
                {digitsCount}/8
              </span>
            </div>
            <div
              style={{
                minHeight: 48,
                padding: '0 14px',
                borderRadius: 'var(--radius-card)',
                backgroundColor: 'var(--m-surface-2)',
                display: 'flex',
                alignItems: 'center',
              }}
            >
              <input
                ref={codeInputRef}
                type="text"
                data-testid="pair-code-input"
                inputMode="numeric"
                pattern="[0-9 ]*"
                autoComplete="one-time-code"
                value={pairingCode}
                onChange={(e) => {
                  setPairingCode(formatPairingCodeInput(e.target.value));
                  if (errorMessage) setErrorMessage('');
                }}
                placeholder="1234 5678"
                className="font-mono tabular-nums"
                style={{
                  width: '100%',
                  height: 46,
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  fontSize: 20,
                  fontWeight: 700,
                  letterSpacing: '0.16em',
                  textAlign: 'center',
                  color: 'var(--m-ink)',
                }}
              />
            </div>
          </label>

          {/* Device Name & Optional Host Alias Row */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
              gap: 10,
            }}
          >
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
              <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--m-ink-2)' }}>
                {zh ? '本机名称' : 'Device Name'}
              </span>
              <div
                style={{
                  minHeight: 42,
                  minWidth: 0,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--m-surface-2)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Smartphone size={14} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
                <input
                  type="text"
                  data-testid="pair-device-input"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  placeholder={fallbackDeviceLabel}
                  style={{
                    flex: 1,
                    width: '100%',
                    minWidth: 0,
                    boxSizing: 'border-box',
                    height: 40,
                    background: 'transparent',
                    border: 'none',
                    outline: 'none',
                    fontSize: 16,
                    color: 'var(--m-ink)',
                  }}
                />
              </div>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 }}>
              <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--m-ink-2)' }}>
                {zh ? '主机备注' : 'Host Label'}
              </span>
              <div
                style={{
                  minHeight: 42,
                  minWidth: 0,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-card)',
                  backgroundColor: 'var(--m-surface-2)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Wifi size={14} style={{ color: 'var(--m-ink-3)', flexShrink: 0 }} />
                <input
                  type="text"
                  data-testid="pair-host-name-input"
                  value={hostName}
                  onChange={(e) => setHostName(e.target.value)}
                  placeholder="Mac mini"
                  style={{
                    flex: 1,
                    width: '100%',
                    minWidth: 0,
                    boxSizing: 'border-box',
                    height: 40,
                    background: 'transparent',
                    border: 'none',
                    outline: 'none',
                    fontSize: 16,
                    color: 'var(--m-ink)',
                  }}
                />
              </div>
            </label>
          </div>

          {/* Error Banner */}
          {errorMessage && (
            <div
              role="alert"
              data-testid="pair-error-banner"
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-card)',
                backgroundColor: 'var(--m-surface-2)',
                border: '1px solid var(--m-line-strong)',
                color: 'var(--m-dot-warn)',
                fontSize: 13,
                lineHeight: 1.45,
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
              }}
            >
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{errorMessage}</span>
            </div>
          )}

          {/* Monochrome High-Contrast Submit Button */}
          <button
            type="submit"
            data-testid="pair-submit-btn"
            disabled={pairingBusy}
            style={{
              marginTop: 2,
              width: '100%',
              minHeight: 48,
              borderRadius: 'var(--radius-modal)',
              backgroundColor: 'var(--m-cta-bg)',
              color: 'var(--m-cta-ink)',
              fontSize: 15,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              opacity: pairingBusy ? 0.72 : 1,
            }}
          >
            {pairingBusy && <Loader2 size={16} className="spinner" />}
            <span>
              {pairingBusy
                ? zh
                  ? '正在配对连接…'
                  : 'Pairing & Connecting…'
                : zh
                  ? '配对连接'
                  : 'Pair & Connect'}
            </span>
          </button>
        </form>
      </div>
    </div>
  );
};

export default MobilePairView;
