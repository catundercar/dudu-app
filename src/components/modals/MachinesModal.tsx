import React, { useCallback, useMemo, useState } from 'react';
import { CheckCircle2, Globe, Laptop, RefreshCw, Server, Terminal, Wrench } from 'lucide-react';
import { useApp } from '../../state/AppContext';
import { ModalShell, StatusDot } from '../ui';

function machineStatusMeta(
  state: string,
  zh: boolean,
): {
  label: string;
  dotStatus: 'working' | 'blocked' | 'error' | 'idle';
  color: string;
  bg: string;
} {
  switch (state) {
    case 'connected':
      return {
        label: zh ? '在线' : 'Connected',
        dotStatus: 'working',
        color: 'var(--working)',
        bg: 'color-mix(in srgb, var(--working) 14%, transparent)',
      };
    case 'connecting':
      return {
        label: zh ? '连接中…' : 'Connecting…',
        dotStatus: 'blocked',
        color: 'var(--blocked)',
        bg: 'color-mix(in srgb, var(--blocked) 15%, transparent)',
      };
    case 'needs_login':
      return {
        label: zh ? '需登录' : 'Needs Login',
        dotStatus: 'blocked',
        color: 'var(--blocked)',
        bg: 'color-mix(in srgb, var(--blocked) 15%, transparent)',
      };
    case 'unreachable':
    default:
      return {
        label: zh ? '不可达' : 'Unreachable',
        dotStatus: 'error',
        color: 'var(--ansi1)',
        bg: 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
      };
  }
}

export function MachinesModal() {
  const {
    lang,
    machines,
    terminals,
    mergedState,
    refreshRemote,
    refreshTerminals,
    machinesModalOpen,
    setMachinesModalOpen,
    setEnvSetupModalOpen,
    selectProject,
  } = useApp();

  const [syncing, setSyncing] = useState(false);
  const [syncDone, setSyncDone] = useState(false);

  const zh = lang === 'zh';

  const localProjects = useMemo(
    () => mergedState.pms.filter((pm) => !pm.archived && !pm.machine),
    [mergedState.pms],
  );

  const localLiveTerminals = useMemo(
    () => terminals.filter((term) => term.state === 'live' && !term.address.includes('@')),
    [terminals],
  );

  const remoteCountsByMachine = useMemo(() => {
    const map = new Map<string, { projects: typeof mergedState.pms; liveTerminals: number }>();
    for (const machine of machines) {
      map.set(machine.name, { projects: [], liveTerminals: 0 });
    }
    for (const pm of mergedState.pms) {
      if (pm.archived || !pm.machine) continue;
      const bucket = map.get(pm.machine) ?? { projects: [], liveTerminals: 0 };
      bucket.projects.push(pm);
      map.set(pm.machine, bucket);
    }
    for (const term of terminals) {
      if (term.state !== 'live') continue;
      const atIdx = term.address.lastIndexOf('@');
      if (atIdx < 0) continue;
      const machineName = term.address.slice(atIdx + 1);
      const bucket = map.get(machineName);
      if (bucket) {
        bucket.liveTerminals += 1;
      }
    }
    return map;
  }, [machines, mergedState.pms, terminals]);

  const connectedCount = useMemo(
    () => machines.filter((m) => m.state === 'connected').length,
    [machines],
  );

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setSyncDone(false);
    try {
      await Promise.all([refreshRemote(), refreshTerminals()]);
      setSyncDone(true);
      window.setTimeout(() => setSyncDone(false), 1800);
    } finally {
      setSyncing(false);
    }
  }, [refreshRemote, refreshTerminals]);

  return (
    <ModalShell
      open={machinesModalOpen}
      onClose={() => setMachinesModalOpen(false)}
      testId="machines-modal"
      maxWidth={560}
      closeLabel={zh ? '关闭' : 'Close'}
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Server size={16} style={{ color: 'var(--foreground)' }} />
          <span>{zh ? 'Machines 节点与同步' : 'Machines & Remote Nodes'}</span>
        </span>
      }
      subtitle={
        zh
          ? `本机始终在线 · ${connectedCount}/${machines.length} 台远程节点已连接`
          : `Local host online · ${connectedCount}/${machines.length} remote nodes connected`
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
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            {syncDone
              ? zh
                ? '已同步全部节点状态'
                : 'Synced all nodes'
              : zh
                ? '通过 hc 隧道自动聚合远程项目与终端'
                : 'Remote projects and terminals sync over hc tunnels'}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              data-testid="machines-open-env-btn"
              onClick={() => {
                setMachinesModalOpen(false);
                setEnvSetupModalOpen(true);
              }}
              className="transition-craft"
              style={{
                height: 30,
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
              }}
            >
              <Wrench size={12.5} />
              <span>{zh ? '本机环境' : 'Env'}</span>
            </button>
            <button
              type="button"
              data-testid="machines-sync-btn"
            disabled={syncing}
            onClick={() => void handleSync()}
            className="transition-craft"
            style={{
              height: 30,
              padding: '0 12px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--solid)',
              color: 'var(--solid-fg)',
              fontSize: 12.5,
              fontWeight: 500,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              opacity: syncing ? 0.7 : 1,
            }}
          >
            {syncDone ? (
              <CheckCircle2 size={13.5} />
            ) : (
              <RefreshCw size={13.5} className={syncing ? 'animate-spin' : undefined} />
            )}
            <span>
              {syncing
                ? zh
                  ? '同步中…'
                  : 'Syncing…'
                : zh
                  ? '立即同步'
                  : 'Sync Now'}
            </span>
          </button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* Local Host Card */}
        <section
          data-testid="machines-local-card"
          style={{
            padding: '12px 14px',
            borderRadius: 'var(--radius-xl)',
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
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Laptop size={15} style={{ color: 'var(--foreground)', flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>
                    {zh ? 'Local Host · 本机' : 'Local Host'}
                  </span>
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      padding: '1px 7px',
                      borderRadius: 'var(--radius-pill)',
                      color: 'var(--working)',
                      backgroundColor: 'color-mix(in srgb, var(--working) 14%, transparent)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                    }}
                  >
                    <StatusDot status="working" />
                    <span>{zh ? '在线' : 'Online'}</span>
                  </span>
                </div>
                <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 2 }}>
                  localhost
                </div>
              </div>
            </div>

            <div
              className="tabular-nums"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                fontSize: 12,
                color: 'var(--muted)',
                flexShrink: 0,
              }}
            >
              <span>
                {localProjects.length} {zh ? '项目' : 'proj'}
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Terminal size={12} />
                {localLiveTerminals.length}
              </span>
            </div>
          </div>

          {localProjects.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
              {localProjects.slice(0, 6).map((pm) => (
                <button
                  key={pm.name}
                  type="button"
                  onClick={() => {
                    selectProject(pm.name);
                    setMachinesModalOpen(false);
                  }}
                  style={{
                    height: 22,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 11.5,
                    color: 'var(--muted)',
                  }}
                >
                  {pm.project || pm.slug || pm.name}
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Remote Machines */}
        {machines.length === 0 ? (
          <div
            style={{
              padding: '14px 16px',
              borderRadius: 'var(--radius-xl)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border-subtle)',
              fontSize: 12.5,
              color: 'var(--dim)',
              lineHeight: 1.5,
            }}
          >
            {zh
              ? '尚未配置远程节点。可在终端运行 hc machine add 添加工作站（如 mac-mini / linux-dev），连接后会自动出现在这里。'
              : 'No remote machines configured yet. Add a remote workstation with hc machine add to inspect its status and projects here.'}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {machines.map((machine) => {
              const meta = machineStatusMeta(machine.state, zh);
              const stats = remoteCountsByMachine.get(machine.name) ?? {
                projects: [],
                liveTerminals: 0,
              };

              return (
                <section
                  key={machine.id || machine.name}
                  data-testid={`machine-row-${machine.name}`}
                  style={{
                    padding: '11px 14px',
                    borderRadius: 'var(--radius-xl)',
                    backgroundColor: 'var(--background)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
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
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <Globe size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13.5, fontWeight: 600 }}>{machine.name}</span>
                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 500,
                              padding: '1px 7px',
                              borderRadius: 'var(--radius-pill)',
                              color: meta.color,
                              backgroundColor: meta.bg,
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                            }}
                          >
                            <StatusDot status={meta.dotStatus} />
                            <span>{meta.label}</span>
                          </span>
                          {machine.temporary && (
                            <span
                              style={{
                                fontSize: 10.5,
                                padding: '1px 6px',
                                borderRadius: 'var(--radius-sm)',
                                backgroundColor: 'var(--surface)',
                                color: 'var(--dim)',
                              }}
                            >
                              {zh ? '临时' : 'temp'}
                            </span>
                          )}
                        </div>
                        <div
                          className="font-mono"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--dim)',
                            marginTop: 2,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {machine.host || machine.target}
                          {machine.version ? ` · v${machine.version}` : ''}
                        </div>
                      </div>
                    </div>

                    <div
                      className="tabular-nums"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        fontSize: 12,
                        color: 'var(--muted)',
                        flexShrink: 0,
                      }}
                    >
                      <span>
                        {stats.projects.length} {zh ? '项目' : 'proj'}
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Terminal size={12} />
                        {stats.liveTerminals}
                      </span>
                    </div>
                  </div>

                  {machine.why && machine.state !== 'connected' && (
                    <div
                      className="font-mono"
                      style={{
                        fontSize: 11,
                        color: 'var(--ansi1)',
                        padding: '4px 8px',
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'color-mix(in srgb, var(--ansi1) 10%, transparent)',
                      }}
                    >
                      {machine.why}
                    </div>
                  )}

                  {stats.projects.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                      {stats.projects.slice(0, 6).map((pm) => (
                        <button
                          key={pm.name}
                          type="button"
                          onClick={() => {
                            selectProject(pm.name);
                            setMachinesModalOpen(false);
                          }}
                          style={{
                            height: 22,
                            padding: '0 8px',
                            borderRadius: 'var(--radius-md)',
                            backgroundColor: 'var(--surface)',
                            border: '1px solid var(--border-subtle)',
                            fontSize: 11.5,
                            color: 'var(--muted)',
                          }}
                        >
                          {pm.project || pm.slug || pm.name}
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </ModalShell>
  );
}
