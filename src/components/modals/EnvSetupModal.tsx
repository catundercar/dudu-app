import React, { useCallback, useState } from 'react';
import {
  CheckCircle2,
  Download,
  GitBranch,
  Globe,
  Loader2,
  Package,
  RefreshCw,
  Terminal,
  Wrench,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import { useApp } from '../../state/AppContext';
import { ModalShell, StatusDot } from '../ui';

type ComponentKey = 'python' | 'git' | 'hc';

const DISMISS_STORAGE_KEY = 'dudu.envOnboardingDismissed';

/** Host messages come as "中文 / English" because the backend does not know the UI language. */
export function pickHostLang(text: string, zh: boolean): string {
  const at = text.indexOf(' / ');
  if (at < 0) return text;
  return zh ? text.slice(0, at).trim() : text.slice(at + 3).trim();
}

function setDismissedFlag() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(DISMISS_STORAGE_KEY, '1');
    }
  } catch {
    /* ignore unavailable storage */
  }
}

export function EnvSetupModal() {
  const {
    lang,
    bootstrap,
    refreshAll,
    envSetupModalOpen,
    setEnvSetupModalOpen,
    setGatewaySettingsOpen,
  } = useApp();

  const [installing, setInstalling] = useState<ComponentKey | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const zh = lang === 'zh';
  const isWindows = bootstrap?.platform === 'windows';
  const pythonOk = Boolean(bootstrap?.pythonPath);
  const pmlibOk = Boolean(bootstrap?.pmlibAvailable);
  const gitOk = bootstrap?.gitAvailable !== false && Boolean(bootstrap?.gitPath || bootstrap?.gitAvailable);
  const hcIncompatible = Boolean(bootstrap?.hcIncompatible);
  const hcOk = Boolean(bootstrap?.hcAvailable) && !hcIncompatible;
  const hcNotice = bootstrap?.hcNotice ? pickHostLang(bootstrap.hcNotice, lang === 'zh') : null;

  const handleInstall = useCallback(
    async (component: ComponentKey) => {
      setInstalling(component);
      setFeedback(null);
      try {
        const res = await tauriBridge.installDependency(component);
        setFeedback({ ok: res.ok, text: pickHostLang(res.message, lang === 'zh') });
        await refreshAll();
      } catch (err) {
        setFeedback({
          ok: false,
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setInstalling(null);
      }
    },
    [refreshAll, lang],
  );

  const handleRecheck = useCallback(async () => {
    setRechecking(true);
    setFeedback(null);
    try {
      await refreshAll();
    } finally {
      setRechecking(false);
    }
  }, [refreshAll]);

  const handleDismiss = useCallback(() => {
    setDismissedFlag();
    setEnvSetupModalOpen(false);
  }, [setEnvSetupModalOpen]);

  const handleOpenRemotePairing = useCallback(() => {
    setDismissedFlag();
    setEnvSetupModalOpen(false);
    setGatewaySettingsOpen(true);
  }, [setEnvSetupModalOpen, setGatewaySettingsOpen]);

  return (
    <ModalShell
      open={envSetupModalOpen}
      onClose={handleDismiss}
      testId="env-setup-modal"
      maxWidth={560}
      closeLabel={zh ? '关闭' : 'Close'}
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Wrench size={16} style={{ color: 'var(--foreground)' }} />
          <span>{zh ? '运行环境检测与一键配置' : 'Environment Setup & Dependencies'}</span>
        </span>
      }
      subtitle={
        zh
          ? '内置运行依赖会随安装包自动就绪；缺失工具支持在此一键安装，或直接配对连接远程主机'
          : 'Bundled components work out of the box; missing tools can be installed in one click or bypassed by connecting to a remote host.'
      }
      footer={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            gap: 10,
          }}
        >
          <button
            type="button"
            data-testid="env-recheck-btn"
            disabled={rechecking || installing !== null}
            onClick={() => void handleRecheck()}
            className="transition-craft"
            style={{
              height: 30,
              padding: '0 11px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--raised)',
              border: '1px solid var(--border)',
              color: 'var(--foreground)',
              fontSize: 12,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <RefreshCw size={13} className={rechecking ? 'animate-spin' : undefined} />
            <span>{rechecking ? (zh ? '检测中…' : 'Checking…') : zh ? '重新检测' : 'Re-check'}</span>
          </button>

          <button
            type="button"
            data-testid="env-done-btn"
            onClick={handleDismiss}
            className="transition-craft"
            style={{
              height: 30,
              padding: '0 14px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--solid)',
              color: 'var(--solid-fg)',
              fontSize: 12.5,
              fontWeight: 500,
            }}
          >
            {zh ? '完成 / 暂不提示' : 'Done'}
          </button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* Windows Recommended Remote Host Mode Card when hc is absent */}
        {isWindows && !hcOk && (
          <section
            data-testid="env-remote-banner"
            style={{
              padding: '11px 14px',
              borderRadius: 'var(--radius-xl)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 9, minWidth: 0 }}>
              <Globe size={16} style={{ color: 'var(--accent)', marginTop: 2, flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  {zh
                    ? 'Windows 连 Mac / Linux 主机（零依赖 · 推荐）'
                    : 'Connect Windows to Mac / Linux Host (Recommended)'}
                </div>
                <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 2, lineHeight: 1.45 }}>
                  {zh
                    ? '直接配对你的 Mac 或服务器网关，无需在本机装 hc 或开发工具即可完整调度全部项目。'
                    : 'Pair with your Mac or Linux gateway to control all projects remotely with zero local setup.'}
                </div>
              </div>
            </div>

            <button
              type="button"
              data-testid="env-connect-remote-btn"
              onClick={handleOpenRemotePairing}
              style={{
                height: 29,
                padding: '0 11px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--solid)',
                color: 'var(--solid-fg)',
                fontSize: 12,
                fontWeight: 500,
                flexShrink: 0,
              }}
            >
              {zh ? '去配对主机' : 'Pair Host'}
            </button>
          </section>
        )}

        {feedback && (
          <div
            data-testid="env-install-feedback"
            style={{
              padding: '9px 12px',
              borderRadius: 'var(--radius-lg)',
              backgroundColor: feedback.ok
                ? 'color-mix(in srgb, var(--working) 12%, transparent)'
                : 'color-mix(in srgb, var(--ansi1) 12%, transparent)',
              border: feedback.ok
                ? '1px solid color-mix(in srgb, var(--working) 32%, transparent)'
                : '1px solid color-mix(in srgb, var(--ansi1) 32%, transparent)',
              color: feedback.ok ? 'var(--working)' : 'var(--ansi1)',
              fontSize: 12,
              lineHeight: 1.45,
            }}
          >
            {feedback.text}
          </div>
        )}

        {/* Row 1: Python + pmlib */}
        <div
          data-testid="env-row-python"
          style={{
            padding: '11px 14px',
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--background)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <Package size={15} style={{ color: 'var(--foreground)', flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>Python 3.9+ & pmlib</span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 500,
                    padding: '1px 7px',
                    borderRadius: 'var(--radius-pill)',
                    color: pythonOk && pmlibOk ? 'var(--working)' : 'var(--blocked)',
                    backgroundColor:
                      pythonOk && pmlibOk
                        ? 'color-mix(in srgb, var(--working) 14%, transparent)'
                        : 'color-mix(in srgb, var(--blocked) 15%, transparent)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  <StatusDot status={pythonOk && pmlibOk ? 'working' : 'blocked'} />
                  <span>
                    {pythonOk && pmlibOk
                      ? bootstrap?.bundledPython || bootstrap?.bundledPmlib
                        ? zh
                          ? '内置就绪'
                          : 'Bundled'
                        : zh
                          ? '已就绪'
                          : 'Ready'
                      : zh
                        ? '缺失'
                        : 'Missing'}
                  </span>
                </span>
              </div>
              <div
                className="font-mono"
                style={{
                  fontSize: 11,
                  color: 'var(--dim)',
                  marginTop: 2,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {bootstrap?.pythonPath || (zh ? '未检测到 Python 3.9+ 运行时' : 'Python 3.9+ not detected')}
                {bootstrap?.pmlibVersion ? ` · pmlib ${bootstrap.pmlibVersion}` : ''}
              </div>
            </div>
          </div>

          {(!pythonOk || !pmlibOk) && (
            <button
              type="button"
              data-testid="env-install-python-btn"
              disabled={installing !== null}
              onClick={() => void handleInstall('python')}
              style={{
                height: 28,
                padding: '0 10px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--raised)',
                border: '1px solid var(--border)',
                color: 'var(--foreground)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                flexShrink: 0,
              }}
            >
              {installing === 'python' ? (
                <Loader2 size={12.5} className="animate-spin" />
              ) : (
                <Download size={12.5} />
              )}
              <span>{installing === 'python' ? (zh ? '安装中…' : 'Installing…') : zh ? '一键安装' : 'Install'}</span>
            </button>
          )}
        </div>

        {/* Row 2: Git */}
        <div
          data-testid="env-row-git"
          style={{
            padding: '11px 14px',
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--background)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <GitBranch size={15} style={{ color: 'var(--foreground)', flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>Git</span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 500,
                    padding: '1px 7px',
                    borderRadius: 'var(--radius-pill)',
                    color: gitOk ? 'var(--working)' : 'var(--blocked)',
                    backgroundColor: gitOk
                      ? 'color-mix(in srgb, var(--working) 14%, transparent)'
                      : 'color-mix(in srgb, var(--blocked) 15%, transparent)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  <StatusDot status={gitOk ? 'working' : 'blocked'} />
                  <span>{gitOk ? (zh ? '已就绪' : 'Ready') : zh ? '未安装' : 'Missing'}</span>
                </span>
              </div>
              <div className="font-mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>
                {gitOk
                  ? `${bootstrap?.gitVersion ? `v${bootstrap.gitVersion} · ` : ''}${bootstrap?.gitPath || 'git'}`
                  : zh
                    ? '新建项目与 Diff 对比需要 Git'
                    : 'Required for local repositories and Diff views'}
              </div>
            </div>
          </div>

          {!gitOk && (
            <button
              type="button"
              data-testid="env-install-git-btn"
              disabled={installing !== null}
              onClick={() => void handleInstall('git')}
              style={{
                height: 28,
                padding: '0 10px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--raised)',
                border: '1px solid var(--border)',
                color: 'var(--foreground)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                flexShrink: 0,
              }}
            >
              {installing === 'git' ? (
                <Loader2 size={12.5} className="animate-spin" />
              ) : (
                <Download size={12.5} />
              )}
              <span>{installing === 'git' ? (zh ? '安装中…' : 'Installing…') : zh ? '一键安装' : 'Install'}</span>
            </button>
          )}
        </div>

        {/* Row 3: hc */}
        <div
          data-testid="env-row-hc"
          style={{
            padding: '11px 14px',
            borderRadius: 'var(--radius-xl)',
            backgroundColor: 'var(--background)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <Terminal size={15} style={{ color: 'var(--foreground)', flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>hc Terminal Engine</span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 500,
                    padding: '1px 7px',
                    borderRadius: 'var(--radius-pill)',
                    color: hcOk ? 'var(--working)' : 'var(--blocked)',
                    backgroundColor: hcOk
                      ? 'color-mix(in srgb, var(--working) 14%, transparent)'
                      : 'color-mix(in srgb, var(--blocked) 15%, transparent)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  <StatusDot status={hcOk ? 'working' : 'blocked'} />
                  <span>
                    {hcOk
                      ? bootstrap?.bundledHc
                        ? zh
                          ? '内置就绪'
                          : 'Bundled'
                        : zh
                          ? '已就绪'
                          : 'Ready'
                      : hcIncompatible
                        ? zh
                          ? '需要更新'
                          : 'Update needed'
                        : zh
                          ? '未安装'
                          : 'Missing'}
                  </span>
                </span>
              </div>
              <div
                className="font-mono"
                style={{
                  fontSize: 11,
                  color: 'var(--dim)',
                  marginTop: 2,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {bootstrap?.hcAvailable
                  ? `${bootstrap?.hcVersion ? `v${bootstrap.hcVersion} · ` : ''}${bootstrap?.hcPath || 'hc'}`
                  : zh
                    ? '本机调度 Agent 终端会话所需引擎，随 dudu 内置'
                    : 'Runs local agent terminals; bundled with dudu'}
              </div>
              {hcNotice && (
                <div
                  data-testid="env-hc-notice"
                  style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 4, lineHeight: 1.45 }}
                >
                  {hcNotice}
                </div>
              )}
            </div>
          </div>

          {!hcOk && (
            <button
              type="button"
              data-testid="env-install-hc-btn"
              disabled={installing !== null}
              onClick={() => void handleInstall('hc')}
              style={{
                height: 28,
                padding: '0 10px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--raised)',
                border: '1px solid var(--border)',
                color: 'var(--foreground)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                flexShrink: 0,
              }}
            >
              {installing === 'hc' ? (
                <Loader2 size={12.5} className="animate-spin" />
              ) : (
                <CheckCircle2 size={12.5} />
              )}
              <span>
                {installing === 'hc'
                  ? zh
                    ? hcIncompatible ? '更新中…' : '安装中…'
                    : hcIncompatible ? 'Updating…' : 'Installing…'
                  : zh
                    ? hcIncompatible ? '更新' : '安装到本机'
                    : hcIncompatible ? 'Update' : 'Install'}
              </span>
            </button>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
