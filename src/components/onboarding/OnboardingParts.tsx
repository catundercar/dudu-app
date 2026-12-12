import React, { useMemo } from 'react';
import { Apple, Folder, QrCode, Smartphone } from 'lucide-react';
import { agentSpec, boldRuns, ONBOARDING_AGENTS, ot } from '../../domain/onboarding';
import type { Lang } from '../../domain/i18n';
import { buildQrSvgPath, encodeQrMatrix } from '../modals/qrCodeSvg';
import { DuduLogo } from '../ui';
import styles from './Onboarding.module.css';

export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ');
}

/** Renders the strings' only markup, `**bold**`. */
export function Rich({ text }: { text: string }) {
  return (
    <>
      {boldRuns(text).map((run, i) => (run.bold ? <b key={i}>{run.text}</b> : <React.Fragment key={i}>{run.text}</React.Fragment>))}
    </>
  );
}

/** A scannable QR code drawn with the app's own encoder, in the QR tokens. */
export function QrImage({ value, size, label }: { value: string; size: number; label: string }) {
  const rendered = useMemo(() => {
    try {
      return buildQrSvgPath(encodeQrMatrix(value, 'M').modules, 2);
    } catch {
      return null;
    }
  }, [value]);
  if (!rendered) {
    return (
      <div style={{ width: size, height: size, display: 'grid', placeItems: 'center', color: 'var(--qr-fg)' }}>
        <QrCode size={28} />
      </div>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${rendered.viewBoxSize} ${rendered.viewBoxSize}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
      data-qr-value={value}
    >
      <rect width={rendered.viewBoxSize} height={rendered.viewBoxSize} style={{ fill: 'var(--qr-bg)' }} />
      <path d={rendered.pathData} style={{ fill: 'var(--qr-fg)' }} />
    </svg>
  );
}

export function CmdLine({ text, lang, onCopy }: { text: string; lang: Lang; onCopy: (t: string) => void }) {
  return (
    <div className={styles.cmd}>
      <span className={styles.cmdPrompt}>$</span>
      <span className={styles.cmdText}>{text}</span>
      <button type="button" onClick={() => onCopy(text)}>
        {ot(lang, 'copy')}
      </button>
    </div>
  );
}

export function AgentLogo({ id, size = 32 }: { id: string; size?: number }) {
  const spec = agentSpec(id);
  const tone = spec?.tone ?? 'var(--muted)';
  return (
    <div
      className={styles.agentLogo}
      style={{
        width: size,
        height: size,
        color: tone,
        background: `color-mix(in srgb, ${tone} 16%, var(--surface))`,
      }}
      aria-hidden="true"
    >
      {spec?.mono ?? '?'}
    </div>
  );
}

export function SourceTag({ id, compact }: { id: string; compact?: boolean }) {
  const spec = agentSpec(id);
  if (!spec) return null;
  const style = { color: spec.tone, background: `color-mix(in srgb, ${spec.tone} 15%, transparent)` };
  if (compact) {
    return (
      <span className={styles.srcTag} style={style} title={spec.name}>
        {spec.mono}
      </span>
    );
  }
  return (
    <span className={styles.pill} style={{ ...style, padding: '0 6px', fontSize: 10.5 }}>
      {spec.short}
    </span>
  );
}

export interface MiniProject {
  name: string;
  source?: string;
}

/** The workbench as it will look: agents and projects in the sidebar, the phone's state. */
export function MiniWorkbench(props: {
  lang: Lang;
  demo?: boolean;
  focus?: 'agents' | 'project' | 'phone' | null;
  agents?: string[];
  projects?: MiniProject[];
  phoneOn?: boolean;
}) {
  const { lang, demo, focus } = props;
  const L = (k: string) => ot(lang, k);
  const agents = demo ? ['claude', 'codex'] : props.agents ?? [];
  const projects: MiniProject[] = demo ? [{ name: 'demo-app' }, { name: 'api-server' }] : props.projects ?? [];
  const phoneOn = demo || Boolean(props.phoneOn);
  const tasks = demo
    ? [
        ['demo-app', '#12', L('pvDemoTask1'), 'var(--working)', 'Running · Claude'],
        ['demo-app', '#13', L('pvDemoTask2'), 'var(--blocked)', 'Review · Codex'],
        ['api-server', '#4', L('pvDemoTask3'), 'var(--dim)', 'Queued'],
      ]
    : projects.length
      ? [[projects[0].name, '#1', L('pvFirstTask'), 'var(--dim)', '—']]
      : [];
  return (
    <div className={styles.mini} data-testid="onboarding-mini-workbench">
      <div className={styles.miniTitle}>
        <i />
        <i />
        <i />
        <span style={{ marginLeft: 'auto', color: 'var(--dim)', fontSize: 9.5 }}>dudu</span>
      </div>
      <div className={styles.miniBody}>
        <div className={styles.miniSide}>
          <div className={styles.row} style={{ gap: 5, padding: '2px 5px 6px', fontWeight: 600, fontSize: 11 }}>
            <DuduLogo size={12} />
            dudu
          </div>
          <div className={cx(styles.zone, focus === 'project' && styles.zoneFocus)}>
            <div className={styles.miniSec}>
              <span>{L('pvProjects')}</span>
              <span>{projects.length}</span>
            </div>
            {projects.length ? (
              projects.map((p) => (
                <div key={p.name} className={cx(styles.miniItem, focus === 'project' && styles.miniItemHl)}>
                  <Folder size={11} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</span>
                  {p.source && !demo ? <SourceTag id={p.source} compact /> : null}
                </div>
              ))
            ) : (
              <div className={styles.miniEmpty}>{L('pvNoProjects')}</div>
            )}
          </div>
          <div className={cx(styles.zone, focus === 'agents' && styles.zoneFocus)}>
            <div className={styles.miniSec}>
              <span>{L('pvAgents')}</span>
              <span>{agents.length}</span>
            </div>
            {agents.length ? (
              agents.map((a) => (
                <div
                  key={a}
                  className={cx(styles.miniItem, focus === 'agents' && styles.miniItemHl)}
                  style={{ color: 'var(--foreground)' }}
                >
                  <span className={styles.dot} style={{ color: 'var(--working)', width: 5, height: 5 }} />
                  {agentSpec(a)?.name ?? a}
                </div>
              ))
            ) : (
              <div className={styles.miniEmpty}>{L('pvNoAgents')}</div>
            )}
          </div>
          <div style={{ flex: 1 }} />
          <div className={cx(styles.zone, focus === 'phone' && styles.zoneFocus)}>
            <div className={cx(styles.miniItem, focus === 'phone' && styles.miniItemHl)}>
              <Smartphone size={11} />
              {L('pvPhone')}
              <span style={{ marginLeft: 'auto', color: phoneOn ? 'var(--working)' : 'var(--dim)' }}>
                {phoneOn ? L('pvOn') : L('pvOff')}
              </span>
            </div>
          </div>
        </div>
        <div className={styles.miniMain}>
          {tasks.length ? (
            tasks.map((t) => (
              <div key={`${t[0]}${t[1]}`} className={styles.miniTask}>
                <div style={{ fontSize: 9.5, color: 'var(--dim)' }}>
                  {t[0]} {t[1]}
                </div>
                <div style={{ fontSize: 11, fontWeight: 550 }}>{t[2]}</div>
                <div className={styles.row} style={{ gap: 4, fontSize: 9.5, color: t[3] }}>
                  <span className={styles.dot} style={{ width: 5, height: 5 }} />
                  {t[4]}
                </div>
              </div>
            ))
          ) : (
            <div className={styles.phoneCenter} style={{ color: 'var(--dim)', gap: 6 }}>
              <DuduLogo size={18} />
              <span>{L('pvTasksAfter')}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function PhoneMock(props: {
  lang: Lang;
  demo?: boolean;
  paired?: boolean;
  installed?: boolean;
  os?: 'ios' | 'android';
  scanning?: boolean;
  hostName?: string;
  notif?: boolean;
}) {
  const { lang, demo } = props;
  const L = (k: string) => ot(lang, k);
  const paired = demo || props.paired;
  let inner: React.ReactNode;
  if (!paired && props.scanning && props.installed) {
    inner = (
      <div className={styles.phoneCenter}>
        <QrCode size={28} />
        <b style={{ color: 'var(--foreground)', fontSize: 11.5 }}>{L('pvConnect')}</b>
        <span style={{ fontSize: 9.5 }}>{L('pvScanOnComputer')}</span>
      </div>
    );
  } else if (!paired) {
    inner = (
      <div className={styles.phoneCenter}>
        {props.os === 'android' ? <Smartphone size={26} /> : <Apple size={26} />}
        <span style={{ fontSize: 10 }}>{props.installed ? L('pvInstalled') : L('pvWaitingApp')}</span>
      </div>
    );
  } else {
    inner = (
      <>
        <div className={cx(styles.row, styles.spread)}>
          <b style={{ fontSize: 12 }}>{L('pvTasks')}</b>
          <span style={{ fontSize: 9, color: 'var(--working)' }}>● {demo ? 'demo-mac' : props.hostName || 'dudu'}</span>
        </div>
        {[
          [L('pvDemoTask1'), 'Running', 'var(--working)'],
          [L('pvDemoTask2'), L('pvReview'), 'var(--blocked)'],
        ].map((t) => (
          <div key={t[0]} className={styles.phoneTask}>
            <div style={{ fontWeight: 550 }}>{t[0]}</div>
            <div style={{ fontSize: 9, color: t[2], marginTop: 2 }}>● {t[1]}</div>
          </div>
        ))}
        <div className={styles.phoneActions}>
          <span style={{ background: 'var(--solid)', color: 'var(--solid-fg)', fontWeight: 600 }}>{L('pvApprove')}</span>
          <span style={{ background: 'var(--raised)' }}>{L('pvReject')}</span>
        </div>
      </>
    );
  }
  const notif = demo ? (
    <div className={cx(styles.notif, styles.notifStatic)}>
      <div className={styles.row} style={{ gap: 5, fontWeight: 600, fontSize: 9, color: 'var(--muted)' }}>
        <DuduLogo size={10} />
        dudu · {L('pvNow')}
      </div>
      <div style={{ marginTop: 2 }}>
        <b>{L('pvNotifBlocked')}</b>
        <br />
        {L('pvNotifBlockedBody')}
      </div>
    </div>
  ) : props.notif ? (
    <div className={styles.notif} data-testid="onboarding-phone-notif">
      <div className={styles.row} style={{ gap: 5, fontWeight: 600, fontSize: 9, color: 'var(--muted)' }}>
        <DuduLogo size={10} />
        dudu · {L('pvNow')}
      </div>
      <div style={{ marginTop: 2 }}>
        <b>{L('pvNotifReview')}</b>
        <br />
        {L('pvNotifReviewBody')}
      </div>
    </div>
  ) : null;
  return (
    <div className={styles.phone} aria-hidden="true">
      <div className={styles.phoneScreen}>
        <div className={styles.island} />
        <div className={styles.phoneStatus}>
          <span>9:41</span>
          <span>●●●</span>
        </div>
        {notif}
        <div className={styles.phoneContent}>{inner}</div>
      </div>
    </div>
  );
}

export const AGENT_IDS = ONBOARDING_AGENTS.map((a) => a.id);
