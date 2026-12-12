import React from 'react';
import {
  Apple,
  ArrowLeft,
  ArrowRight,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Folder,
  GitBranch,
  Globe,
  Info,
  Layers,
  Loader2,
  Lock,
  Package,
  QrCode,
  RefreshCw,
  SkipForward,
  Smartphone,
  Terminal,
  TriangleAlert,
  Users,
  Wifi,
} from 'lucide-react';
import type { PushChannelKind } from '../../bridge/types';
import {
  agentCardState,
  ANDROID_APK_URL,
  bindChoiceOf,
  DISCOVERY_PAGE_SIZE,
  formatCountdown,
  formatLastActive,
  ONBOARDING_AGENTS,
  phoneAddress,
  phoneReachable,
  runtimeItems,
  TESTFLIGHT_URL,
  tildePath,
  type OnboardingAgentSpec,
} from '../../domain/onboarding';
import { DuduLogo } from '../ui';
import styles from './Onboarding.module.css';
import { AgentLogo, CmdLine, cx, MiniWorkbench, PhoneMock, QrImage, Rich, SourceTag } from './OnboardingParts';
import type { OnboardingFlow, PhoneTab } from './useOnboardingFlow';

const Spin = ({ size = 14 }: { size?: number }) => <Loader2 size={size} className="spinner" aria-hidden="true" />;

function Btn({
  kind = 'sec',
  size,
  className,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'pri' | 'sec' | 'ghost'; size?: 'sm' | 'lg' }) {
  return (
    <button
      type="button"
      {...rest}
      className={cx(styles.btn, styles[kind], size && styles[size], className)}
    />
  );
}

// ---------------------------------------------------------------------------
// 1 · Welcome
// ---------------------------------------------------------------------------

export function WelcomeStep({ f }: { f: OnboardingFlow }) {
  const { L, lang } = f;
  const values: Array<[React.ReactNode, string, string]> = [
    [<Layers size={16} key="l" />, L('vp1Title'), L('vp1Desc')],
    [<Users size={16} key="u" />, L('vp2Title'), L('vp2Desc')],
    [<Smartphone size={16} key="p" />, L('vp3Title'), L('vp3Desc')],
  ];
  return (
    <div className={cx(styles.hero, styles.fade)} data-testid="onboarding-step-welcome">
      <div>
        <div className={styles.eyebrow}>{L('welcomeEyebrow')}</div>
        <h1 className={styles.h1} style={{ marginTop: 12 }}>
          {L('heroLine1')}
          <br />
          {L('heroLine2')}
        </h1>
        <p className={styles.lead} style={{ marginTop: 14, maxWidth: 520 }}>
          {L('heroLead')}
        </p>
        <div className={styles.vp}>
          {values.map(([icon, title, desc]) => (
            <div className={styles.vpItem} key={title}>
              <div className={styles.vpIcon}>{icon}</div>
              <div>
                <b>{title}</b>
                <span>{desc}</span>
              </div>
            </div>
          ))}
        </div>
        <div className={styles.row} style={{ marginTop: 28, gap: 12 }}>
          <Btn kind="pri" size="lg" data-testid="onboarding-start" onClick={() => void f.next()}>
            {L('getStarted')}
            <ArrowRight size={16} />
          </Btn>
          <span className={styles.small}>{L('getStartedHint')}</span>
        </div>
      </div>
      <div className={styles.heroArt} aria-hidden="true">
        <MiniWorkbench lang={lang} demo />
        <PhoneMock lang={lang} demo />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2 · Coding agents
// ---------------------------------------------------------------------------

function AgentCard({ f, spec }: { f: OnboardingFlow; spec: OnboardingAgentSpec }) {
  const { L, lang } = f;
  const facts = f.status?.agents?.[spec.id];
  const state = agentCardState(facts);
  const checking = Boolean(f.checking[spec.id]);
  const installing = Boolean(f.installing[spec.id]);
  const pill = checking ? (
    <span className={cx(styles.pill, styles.pillIdle)}>
      <Spin size={11} />
      {L('pillChecking')}
    </span>
  ) : state === 'ready' ? (
    <span className={cx(styles.pill, styles.pillOk)}>
      <span className={styles.dot} />
      {L('pillReady')}
    </span>
  ) : state === 'login' ? (
    <span className={cx(styles.pill, styles.pillWarn)}>
      <span className={styles.dot} />
      {L('pillLogin')}
    </span>
  ) : (
    <span className={cx(styles.pill, styles.pillIdle)}>
      <span className={styles.dot} />
      {L('pillMissing')}
    </span>
  );
  const cliPath = facts?.cli_path || (facts?.detected ? facts.home : '');
  const meta =
    state === 'missing'
      ? L('metaMissing', spec.bin)
      : `${cliPath || spec.bin}${state === 'ready' && facts?.signed_in ? ` · ${L('metaSignedIn')}` : ''}`;

  let body: React.ReactNode;
  if (state === 'ready') {
    body = (
      <>
        <div className={styles.readyLine}>
          <Check size={14} />
          {L('readyToTake')}
        </div>
        {facts?.skill_present ? (
          <div className={styles.readyLine}>
            <Check size={14} />
            {L('skillInstalled')}
          </div>
        ) : installing ? (
          <div className={cx(styles.row, styles.spread)}>
            <span className={styles.small} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Spin size={12} />
              {L('skillInstalling')}
            </span>
            <Btn size="sm" disabled>
              {L('installingBtn')}
            </Btn>
          </div>
        ) : (
          <div className={cx(styles.row, styles.spread)}>
            <span className={styles.small}>{L('skillMissing')}</span>
            <Btn size="sm" data-testid={`onboarding-skill-${spec.id}`} onClick={() => void f.installOne(spec.id)}>
              {L('installSkill')}
            </Btn>
          </div>
        )}
      </>
    );
  } else {
    body = (
      <>
        <ol className={styles.agentSteps}>
          {state === 'missing' ? (
            <li>
              {spec.install ? (
                <div>
                  {L('installInTerminal')}
                  <CmdLine text={spec.install} lang={lang} onCopy={f.copy} />
                </div>
              ) : (
                <div>
                  {L('downloadAntigravity')}
                  <a
                    href={spec.installUrl ?? '#'}
                    className={cx(styles.small, styles.link)}
                    onClick={(e) => {
                      e.preventDefault();
                      if (spec.installUrl) f.openUrl(spec.installUrl);
                    }}
                  >
                    antigravity.google <ExternalLink size={11} />
                  </a>
                </div>
              )}
            </li>
          ) : null}
          <li>
            <div>
              {L(`login_${spec.id}`)}
              <CmdLine text={spec.login} lang={lang} onCopy={f.copy} />
            </div>
          </li>
        </ol>
        <div className={styles.row} style={{ justifyContent: 'flex-end', gap: 6, marginTop: 'auto' }}>
          <Btn kind="ghost" size="sm" onClick={f.openTerminal}>
            <Terminal size={13} />
            {L('openTerminal')}
          </Btn>
          <Btn size="sm" disabled={checking} data-testid={`onboarding-recheck-${spec.id}`} onClick={() => void f.recheck(spec.id)}>
            <RefreshCw size={13} />
            {L('recheck')}
          </Btn>
        </div>
      </>
    );
  }

  return (
    <div className={cx(styles.card, styles.agent, styles.fade)} data-testid={`onboarding-agent-${spec.id}`} data-state={state}>
      <div className={styles.agentHead}>
        <AgentLogo id={spec.id} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className={cx(styles.row, styles.spread, styles.wrap)} style={{ gap: 8, rowGap: 4 }}>
            <span className={styles.agentName}>{spec.name}</span>
            {pill}
          </div>
          <div className={styles.agentMeta} title={meta}>
            {meta}
          </div>
        </div>
      </div>
      {body}
    </div>
  );
}

function SkillBar({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const busy = f.batch || (f.autoNext && Object.keys(f.installing).length > 1);
  if (busy) {
    return (
      <div className={cx(styles.banner, styles.bannerAcc)} style={{ marginTop: 20 }} role="status">
        <Spin size={16} />
        <span className={styles.grow}>{L('skillBarBusy', Object.keys(f.installing).length)}</span>
      </div>
    );
  }
  const n = f.idleSkills.length;
  if (n < 2) return null;
  return (
    <div className={cx(styles.banner, styles.bannerAcc)} style={{ marginTop: 20 }} data-testid="onboarding-skill-bar">
      <Package size={16} />
      <span className={styles.grow}>{L('skillBarPending', n)}</span>
      <Btn kind="pri" size="sm" data-testid="onboarding-skill-all" onClick={() => void f.installAll()}>
        {L('installForAll', n)}
      </Btn>
    </div>
  );
}

function RuntimeRow({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const items = runtimeItems(f.bootstrap);
  const missing = items.filter((i) => !i.ok);
  const expanded = f.showEnv || missing.length > 0;
  return (
    <>
      <button
        type="button"
        className={cx(styles.banner, missing.length ? styles.bannerWarn : styles.bannerInfo)}
        style={{ marginTop: 16, alignItems: 'center' }}
        aria-expanded={expanded}
        onClick={() => f.setShowEnv(!f.showEnv)}
      >
        {missing.length ? <TriangleAlert size={16} /> : <Package size={16} />}
        <span className={styles.grow}>
          {L('runtimeLabel')}{' '}
          <b style={{ color: missing.length ? 'var(--blocked)' : 'var(--working)', fontWeight: 550 }}>
            {missing.length ? L('runtimeMissing', missing.length) : L('runtimeReady')}
          </b>
        </span>
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {expanded ? (
        <div className={cx(styles.card, styles.fade)} style={{ marginTop: 8, padding: '6px 14px' }}>
          {items.map((item) => (
            <div
              key={item.key}
              className={cx(styles.row, styles.spread)}
              style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                {item.ok ? (
                  <Check size={13} style={{ color: 'var(--working)' }} />
                ) : (
                  <TriangleAlert size={13} style={{ color: 'var(--blocked)' }} />
                )}
                {item.label}
              </span>
              {item.ok ? (
                <span className={cx(styles.small, styles.mono)}>{item.detail}</span>
              ) : (
                <Btn size="sm" disabled={f.envInstalling !== null} onClick={() => void f.installEnv(item.key)}>
                  {f.envInstalling === item.key ? <Spin size={12} /> : null}
                  {L('runtimeFix')}
                </Btn>
              )}
            </div>
          ))}
          <p className={styles.small} style={{ padding: '8px 0', margin: 0 }}>
            {L('runtimeNote')}
          </p>
        </div>
      ) : null}
    </>
  );
}

export function AgentsStep({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const r = f.ready.length;
  const head = r === 0 ? L('agentsHeadNone') : r === 3 ? L('agentsHeadAll') : r === 1 ? L('agentsHeadOne') : L('agentsHeadSome', r);
  return (
    <div className={styles.fade} data-testid="onboarding-step-agents">
      <div className={styles.eyebrow}>{L('eyebrowStep', 2)}</div>
      <div style={{ marginTop: 10 }}>
        <h2 className={styles.h2}>{head}</h2>
        <p className={styles.lead} style={{ marginTop: 6 }}>
          {r === 0 ? L('agentsSubNone') : L('agentsSubSome')}
        </p>
      </div>
      {f.status?.error && !Object.keys(f.status.agents ?? {}).length ? (
        <div className={cx(styles.banner, styles.bannerWarn)} style={{ marginTop: 16 }}>
          <TriangleAlert size={16} />
          <span>{L('statusFailed', f.status.error)}</span>
        </div>
      ) : null}
      <SkillBar f={f} />
      <div className={styles.agentsGrid} style={{ marginTop: f.idleSkills.length > 1 || f.batch ? 12 : 20 }}>
        {f.statusLoading && !f.status ? (
          <div className={cx(styles.card, styles.row)} style={{ padding: 18 }}>
            <Spin />
            <span className={styles.small}>{L('pillChecking')}</span>
          </div>
        ) : (
          ONBOARDING_AGENTS.map((spec) => <AgentCard key={spec.id} f={f} spec={spec} />)
        )}
      </div>
      <RuntimeRow f={f} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3 · First project
// ---------------------------------------------------------------------------

function Choice({
  pressed,
  icon,
  title,
  desc,
  extra,
  onClick,
  testId,
}: {
  pressed: boolean;
  icon: React.ReactNode;
  title: string;
  desc: string;
  extra?: React.ReactNode;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button type="button" className={styles.choice} aria-pressed={pressed} onClick={onClick} data-testid={testId}>
      <span className={styles.choiceIcon}>{icon}</span>
      <span className={styles.grow}>
        <span className={styles.choiceTitle}>
          {title}
          {extra}
        </span>
        <span className={styles.choiceDesc}>{desc}</span>
      </span>
      <span className={styles.radio} />
    </button>
  );
}

function DiscoverList({ f, nowMs }: { f: OnboardingFlow; nowMs: number }) {
  const { L, lang } = f;
  const sep = lang === 'zh' ? '、' : ', ';
  const names = ONBOARDING_AGENTS.filter((a) => f.ready.includes(a.id)).map((a) => a.name).join(sep);
  const failed = (f.discovery?.warnings ?? [])
    .map((w) => ONBOARDING_AGENTS.find((a) => a.id === w.source)?.name ?? w.source)
    .join(sep);
  if (f.scanning) {
    return (
      <div className={cx(styles.card, styles.row, styles.fade)} style={{ marginTop: 14, padding: 18 }}>
        <Spin size={16} />
        <span className={styles.small}>{L('scanning', names)}</span>
      </div>
    );
  }
  const list = f.discovery?.projects ?? [];
  const warn = failed ? (
    <div className={cx(styles.banner, styles.bannerWarn)} style={{ marginTop: 14 }} data-testid="onboarding-source-warning">
      <TriangleAlert size={16} />
      <span>{L('sourceFailed', failed)}</span>
    </div>
  ) : null;
  if (!list.length) {
    return (
      <>
        {warn}
        <div className={cx(styles.card, styles.row, styles.wrap, styles.fade)} style={{ marginTop: 14, padding: 16, gap: 12 }} data-testid="onboarding-no-history">
          <Info size={16} />
          <span style={{ flex: 1, minWidth: 200 }}>
            <b style={{ fontWeight: 550 }}>{L('noHistoryTitle')}</b>
            <br />
            <span className={styles.small}>{f.ready.length ? L('noHistoryDesc') : L('noHistoryDescNoAgent')}</span>
          </span>
          <Btn size="sm" onClick={() => f.chooseProjectMode('folder')}>
            <Folder size={13} />
            {L('optFolderTitle')}
          </Btn>
        </div>
      </>
    );
  }
  const allOn = list.every((p) => f.picked.includes(p.path));
  const shown = f.showAll ? list : list.slice(0, DISCOVERY_PAGE_SIZE);
  return (
    <>
      {warn}
      <div className={cx(styles.card, styles.fade)} style={{ marginTop: 14, overflow: 'hidden' }} data-testid="onboarding-discover-list">
        <div className={cx(styles.row, styles.spread, styles.listHead)} style={{ gap: 8 }}>
          <span className={styles.small}>{L('found', list.length, names)}</span>
          <span className={styles.row} style={{ gap: 4 }}>
            <Btn kind="ghost" size="sm" onClick={f.toggleAll}>
              {allOn ? L('selectNone') : L('selectAll')}
            </Btn>
            <Btn kind="ghost" size="sm" onClick={() => void f.scan()}>
              <RefreshCw size={13} />
              {L('refresh')}
            </Btn>
          </span>
        </div>
        {shown.map((p) => {
          const on = f.picked.includes(p.path);
          return (
            <button
              type="button"
              key={p.path}
              className={styles.projRow}
              aria-pressed={on}
              onClick={() => f.togglePick(p.path)}
              data-testid="onboarding-discover-row"
            >
              <span className={cx(styles.check, on && styles.checkOn)}>{on ? <Check size={11} strokeWidth={2.6} /> : null}</span>
              <span className={styles.grow}>
                <span style={{ fontWeight: 550 }}>{p.name}</span>
                <span className={styles.projPath}>{tildePath(p.path, f.bootstrap?.homeDir)}</span>
                <span className={cx(styles.row, styles.wrap)} style={{ gap: 4, marginTop: 3 }}>
                  {p.sources.map((s) => (
                    <SourceTag key={s} id={s} />
                  ))}
                  <span className={cx(styles.small, styles.mono, styles.dimText)} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    <GitBranch size={11} />
                    {p.git ? p.branch || '—' : L('nonGit')}
                  </span>
                </span>
              </span>
              <span className={cx(styles.small, styles.projWhen)}>{formatLastActive(p.lastActiveAt, nowMs, lang)}</span>
            </button>
          );
        })}
        {!f.showAll && list.length > DISCOVERY_PAGE_SIZE ? (
          <div style={{ padding: '6px 14px' }}>
            <Btn kind="ghost" size="sm" onClick={() => f.setShowAll(true)}>
              {L('showMore', list.length - DISCOVERY_PAGE_SIZE)}
            </Btn>
          </div>
        ) : null}
      </div>
    </>
  );
}

export function ProjectStep({ f, nowMs }: { f: OnboardingFlow; nowMs: number }) {
  const { L } = f;
  const m = f.projMode;
  return (
    <div className={styles.fade} data-testid="onboarding-step-project">
      <div className={styles.eyebrow}>{L('eyebrowStep', 3)}</div>
      <h2 className={styles.h2} style={{ marginTop: 10 }}>
        {L('projHead')}
      </h2>
      <p className={styles.lead} style={{ marginTop: 6 }}>
        {L('projLead')}
      </p>
      <div className={styles.stack} style={{ marginTop: 20 }}>
        <Choice
          testId="onboarding-proj-discover"
          pressed={m === 'discover'}
          icon={<Layers size={16} />}
          title={L('optDiscoverTitle')}
          desc={L('optDiscoverDesc')}
          extra={f.ready.length ? <span className={cx(styles.pill, styles.pillAcc)}>{L('recommended')}</span> : null}
          onClick={() => f.chooseProjectMode('discover')}
        />
        <Choice
          testId="onboarding-proj-folder"
          pressed={m === 'folder'}
          icon={<Folder size={16} />}
          title={L('optFolderTitle')}
          desc={L('optFolderDesc')}
          onClick={() => f.chooseProjectMode('folder')}
        />
        <Choice
          testId="onboarding-proj-skip"
          pressed={m === 'skip'}
          icon={<SkipForward size={16} />}
          title={L('optSkipTitle')}
          desc={L('optSkipDesc')}
          onClick={() => f.chooseProjectMode('skip')}
        />
      </div>
      {m === 'discover' ? <DiscoverList f={f} nowMs={nowMs} /> : null}
      {m === 'folder' ? (
        <div className={cx(styles.card, styles.row, styles.wrap, styles.fade)} style={{ marginTop: 14, padding: 14 }}>
          <Folder size={16} />
          {f.folder ? (
            <>
              <span className={styles.mono} style={{ flex: 1, minWidth: 140, overflowWrap: 'anywhere' }}>
                {tildePath(f.folder.path, f.bootstrap?.homeDir)}
              </span>
              <span className={cx(styles.pill, f.folder.git ? styles.pillOk : styles.pillIdle)}>
                <span className={styles.dot} />
                {f.folder.initialized ? L('gitInitDone') : f.folder.git ? L('gitRepo', f.folder.branch ?? '') : L('notGitFolder')}
              </span>
            </>
          ) : (
            <span className={styles.small} style={{ flex: 1 }}>
              {L('noFolder')}
            </span>
          )}
          <Btn size="sm" disabled={f.folderBusy} onClick={() => void f.pickFolder()}>
            {f.folderBusy ? <Spin size={12} /> : null}
            {f.folder ? L('change') : L('browse')}
          </Btn>
        </div>
      ) : null}
      {m === 'skip' ? (
        <div className={cx(styles.banner, styles.bannerInfo, styles.fade)} style={{ marginTop: 14 }}>
          <Info size={16} />
          <span>{L('skipBanner')}</span>
        </div>
      ) : null}
      {f.importErrors.length ? (
        <div className={cx(styles.banner, styles.bannerBad)} style={{ marginTop: 14 }} role="alert">
          <TriangleAlert size={16} />
          <span>
            {f.importErrors.map((e) => (
              <div key={e}>{e}</div>
            ))}
          </span>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4 · Phone
// ---------------------------------------------------------------------------

function InstallTab({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const ios = f.phoneOs === 'ios';
  const url = ios ? TESTFLIGHT_URL : ANDROID_APK_URL;
  return (
    <>
      <div className={cx(styles.row, styles.spread, styles.wrap)}>
        <span className={styles.small}>{L('installIntro')}</span>
        <div role="group" className={styles.row} style={{ gap: 2, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-md)', padding: 2 }}>
          {(['ios', 'android'] as const).map((os) => (
            <button
              type="button"
              key={os}
              aria-pressed={f.phoneOs === os}
              onClick={() => f.setPhoneOs(os)}
              style={{
                height: 22,
                padding: '0 9px',
                borderRadius: 'var(--radius-xs)',
                fontSize: 11.5,
                color: f.phoneOs === os ? 'var(--foreground)' : 'var(--muted)',
                background: f.phoneOs === os ? 'var(--raised)' : 'transparent',
              }}
            >
              {os === 'ios' ? 'iPhone / iPad' : 'Android'}
            </button>
          ))}
        </div>
      </div>
      <div className={cx(styles.card, styles.dl, styles.fade)} style={{ marginTop: 12 }}>
        <div className={styles.qrCol}>
          <div className={styles.qr}>
            <QrImage value={url} size={148} label={url} />
          </div>
          <span className={cx(styles.small, styles.mono)} style={{ fontSize: 10.5 }}>
            {ios ? 'TestFlight' : 'APK'}
          </span>
        </div>
        <div style={{ minWidth: 0 }}>
          <div className={styles.row} style={{ gap: 8 }}>
            {ios ? <Apple size={16} /> : <Smartphone size={16} />}
            <b style={{ fontSize: 14 }}>{ios ? L('iosTitle') : L('androidTitle')}</b>
          </div>
          <ol className={styles.stepsOl}>
            {(ios ? ['ios1', 'ios2', 'ios3'] : ['and1', 'and2', 'and3']).map((k) => (
              <li key={k}>
                <span>
                  <Rich text={L(k)} />
                </span>
              </li>
            ))}
          </ol>
          <div className={cx(styles.row, styles.wrap)} style={{ marginTop: 14, gap: 8 }}>
            <Btn size="sm" onClick={() => f.openUrl(url)} style={{ maxWidth: '100%', minWidth: 0, overflow: 'hidden' }}>
              <ExternalLink size={13} />
              <span className={styles.mono} style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {url.replace('https://', '')}
              </span>
            </Btn>
            <Btn kind="ghost" size="sm" onClick={() => void f.copy(url)}>
              {L('copyLink')}
            </Btn>
          </div>
        </div>
      </div>
      <div className={styles.row} style={{ justifyContent: 'flex-end', marginTop: 14 }}>
        <Btn kind="pri" onClick={f.markPhoneInstalled}>
          {L('installedNext')}
          <ArrowRight size={16} />
        </Btn>
      </div>
    </>
  );
}

function NetworkTab({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const gw = f.gateway;
  const choice = bindChoiceOf(gw);
  const reachable = phoneReachable(gw);
  const port = gw?.port || 7341;
  const opt = (
    id: 'lan' | 'ts' | 'loop',
    icon: React.ReactNode,
    title: string,
    addr: string | null,
    desc: string,
    tag?: React.ReactNode,
  ) => (
    <button
      type="button"
      key={id}
      className={styles.choice}
      aria-pressed={choice === id}
      disabled={Boolean(f.switching) || !gw || !addr}
      onClick={() => void f.chooseNetwork(id)}
      data-testid={`onboarding-net-${id}`}
    >
      <span className={styles.choiceIcon}>{f.switching === id ? <Spin size={16} /> : icon}</span>
      <span className={styles.grow}>
        <span className={styles.choiceTitle}>
          {title}
          {tag}
        </span>
        <span className={styles.addr} style={{ display: 'block', marginTop: 3 }}>
          {addr ? `${addr}:${port}` : L('notDetected')}
        </span>
        <span className={styles.choiceDesc}>{desc}</span>
      </span>
      <span className={styles.radio} />
    </button>
  );
  return (
    <>
      {!gw ? (
        <div className={cx(styles.banner, styles.bannerInfo)}>
          <Spin size={16} />
          <span>{L('pillChecking')}</span>
        </div>
      ) : reachable ? (
        <div className={cx(styles.banner, styles.bannerOk, styles.fade)}>
          <Check size={16} />
          <span>
            {L('okBoundPre')}
            <span className={styles.addr}>{`${gw.bindHost}:${port}`}</span>
            {L('okBoundPost')}
          </span>
        </div>
      ) : (
        <div className={cx(styles.banner, styles.bannerWarn, styles.fade)} data-testid="onboarding-loop-warning">
          <TriangleAlert size={16} />
          <span>
            <b>{gw.enabled ? L('warnLoopTitle') : L('warnOffTitle')}</b>
            <br />
            {gw.enabled ? L('warnLoopBody') : L('warnOffBody')}
          </span>
        </div>
      )}
      {f.switching ? (
        <div className={cx(styles.banner, styles.bannerInfo, styles.fade)} style={{ marginTop: 8 }}>
          <Spin size={16} />
          <span>{L('switching')}</span>
        </div>
      ) : null}
      <div className={styles.stack} style={{ marginTop: 14 }}>
        {opt('lan', <Wifi size={16} />, L('optLanTitle'), f.candidates.lan, L('optLanDesc'))}
        {opt(
          'ts',
          <Globe size={16} />,
          L('optTsTitle'),
          f.candidates.ts,
          L('optTsDesc'),
          <span className={cx(styles.pill, styles.pillAcc)}>{L('optTsTag')}</span>,
        )}
        {opt(
          'loop',
          <Lock size={16} />,
          L('optLoopTitle'),
          '127.0.0.1',
          L('optLoopDesc'),
          <span className={cx(styles.pill, styles.pillBad)}>{L('optLoopTag')}</span>,
        )}
      </div>
      <p className={cx(styles.small, styles.dimText)} style={{ marginTop: 10 }}>
        {L('advancedAll')}
      </p>
      <div className={styles.row} style={{ justifyContent: 'flex-end', marginTop: 12 }}>
        <Btn kind="pri" disabled={!reachable || Boolean(f.switching)} onClick={() => f.setPhoneTab('pair')}>
          {L('nextPair')}
          <ArrowRight size={16} />
        </Btn>
      </div>
    </>
  );
}

function PairTab({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const gw = f.gateway;
  const blocked = !phoneReachable(gw);
  const hostName = gw?.hostName || 'dudu';
  if (f.pairedDevice) {
    return (
      <>
        <div className={cx(styles.card, styles.row, styles.fade)} style={{ padding: 22, gap: 16 }} data-testid="onboarding-paired">
          <div
            style={{
              width: 44,
              height: 44,
              borderRadius: 'var(--radius-card)',
              background: 'color-mix(in srgb, var(--working) 16%, transparent)',
              color: 'var(--working)',
              display: 'grid',
              placeItems: 'center',
            }}
          >
            <Check size={22} />
          </div>
          <div className={styles.grow}>
            <b style={{ fontSize: 15 }}>{L('pairedTitle')}</b>
            <div className={styles.small} style={{ marginTop: 3 }}>
              {L('pairedVia', f.pairedDevice.name || L('phoneName'), phoneAddress(gw))}
            </div>
          </div>
          <Btn kind="ghost" size="sm" onClick={() => void f.unpair()}>
            {L('unpair')}
          </Btn>
        </div>
        {!f.pushOn ? (
          <div className={styles.row} style={{ justifyContent: 'flex-end', marginTop: 14 }}>
            <Btn kind="pri" onClick={() => f.setPhoneTab('notify')}>
              {L('nextAlerts')}
              <ArrowRight size={16} />
            </Btn>
          </div>
        ) : null}
      </>
    );
  }
  const code = f.pairCode;
  const left = code ? code.expiresAtMs - f.nowMs : 0;
  const expired = Boolean(code) && left <= 0;
  const qrValue = code?.uri || `dudu://pair?url=${encodeURIComponent(phoneAddress(gw) || 'http://127.0.0.1:7341')}&code=00000000&name=${encodeURIComponent(hostName)}`;
  return (
    <>
      {blocked ? (
        <div className={cx(styles.banner, styles.bannerWarn, styles.fade)} style={{ marginBottom: 12 }} data-testid="onboarding-pair-blocked">
          <TriangleAlert size={16} />
          <span>
            {L('blockedWarn')}{' '}
            <Btn size="sm" style={{ marginLeft: 6 }} onClick={() => f.setPhoneTab('network')}>
              {L('fixNetwork')}
            </Btn>
          </span>
        </div>
      ) : null}
      <div className={cx(styles.card, styles.dl, styles.fade)}>
        <div className={styles.qrCol}>
          <div className={cx(styles.qr, (blocked || !code || expired) && styles.qrOff)} data-testid="onboarding-pair-qr" data-disabled={blocked || !code || expired}>
            <QrImage value={qrValue} size={168} label="QR" />
          </div>
          {code && !blocked ? (
            <span className={cx(styles.small, styles.mono)}>{expired ? L('expired') : L('expiresIn', formatCountdown(left))}</span>
          ) : null}
        </div>
        <div style={{ minWidth: 0 }}>
          <b style={{ fontSize: 14 }}>{L('scanTitle')}</b>
          <ol className={styles.stepsOl}>
            <li>
              <span>
                <Rich text={L('pair1')} />
              </span>
            </li>
            <li>
              <span>{L('pair2')}</span>
            </li>
            <li>
              <span>
                <Rich text={L('pair3', hostName)} />
              </span>
            </li>
          </ol>
          {code && !blocked && !expired ? (
            <div style={{ marginTop: 14 }}>
              <div className={styles.small} style={{ marginBottom: 5 }}>
                {L('cantScan')}
              </div>
              <div className={cx(styles.row, styles.wrap)} style={{ gap: 14 }}>
                <span className={styles.addr}>{phoneAddress(gw)}</span>
                <span className={styles.code} data-testid="onboarding-pair-code">
                  {code.code.slice(0, 4)} {code.code.slice(4)}
                </span>
              </div>
            </div>
          ) : null}
          <div className={cx(styles.row, styles.wrap)} style={{ marginTop: 16, gap: 8 }}>
            {!code || expired ? (
              <Btn kind="pri" disabled={blocked || f.creatingCode} onClick={() => void f.generateCode()} data-testid="onboarding-gen-code">
                {f.creatingCode ? <Spin /> : <QrCode size={14} />}
                {L('generateCode')}
              </Btn>
            ) : (
              <>
                <span className={styles.small} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} role="status">
                  <Spin size={13} />
                  {L('waitingScan')}
                </span>
                <Btn kind="ghost" size="sm" disabled={f.creatingCode} onClick={() => void f.generateCode()}>
                  <RefreshCw size={13} />
                  {L('newCode')}
                </Btn>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

function NotifyTab({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const push = f.push;
  const channel = push?.channel ?? 'bark';
  const ch = (id: PushChannelKind, title: string, desc: string) => (
    <button
      type="button"
      key={id}
      className={styles.choice}
      aria-pressed={channel === id}
      style={{ padding: '11px 12px' }}
      disabled={!push || f.pushBusy}
      onClick={() => f.setChannel(id)}
    >
      <span className={styles.radio} />
      <span>
        <span className={styles.choiceTitle} style={{ fontSize: 13 }}>
          {title}
        </span>
        <span className={styles.choiceDesc}>{desc}</span>
      </span>
    </button>
  );
  const ev = (key: 'notifyBlocked' | 'notifyPmDialog' | 'notifyPmReply', label: string) => {
    const on = Boolean(push?.[key]);
    return (
      <button
        type="button"
        key={key}
        className={styles.row}
        style={{ padding: '6px 0', gap: 9 }}
        aria-pressed={on}
        disabled={!push || f.pushBusy}
        onClick={() => void f.savePush({ [key]: !on })}
      >
        <span className={cx(styles.check, on && styles.checkOn)}>{on ? <Check size={11} strokeWidth={2.6} /> : null}</span>
        <span>{label}</span>
      </button>
    );
  };
  const configured = channel === 'bark' ? push?.barkConfigured : channel === 'webhook' ? push?.webhookConfigured : Boolean(push?.ntfyTopic);
  return (
    <>
      {!f.paired ? (
        <div className={cx(styles.banner, styles.bannerInfo, styles.fade)} style={{ marginBottom: 12 }}>
          <Info size={16} />
          <span>{L('pairFirst')}</span>
        </div>
      ) : null}
      <div className={cx(styles.card, styles.fade)} style={{ padding: 16 }}>
        <div className={cx(styles.row, styles.spread)}>
          <div>
            <b style={{ fontSize: 14 }}>{L('alertsTitle')}</b>
            <div className={styles.small} style={{ marginTop: 2 }}>
              {L('alertsDesc')}
            </div>
          </div>
          <button
            type="button"
            className={styles.toggle}
            role="switch"
            aria-checked={f.pushOn}
            aria-label={L('alertsTitle')}
            disabled={!push || f.pushBusy}
            onClick={() => void f.savePush({ enabled: !f.pushOn })}
            data-testid="onboarding-push-toggle"
          />
        </div>
        {f.pushOn ? (
          <div className={cx(styles.grid2, styles.fade)} style={{ marginTop: 14, gridTemplateColumns: '1.2fr 1fr', gap: 16 }}>
            <div className={styles.stack} style={{ gap: 8 }}>
              <span className={styles.small}>{L('channel')}</span>
              {ch('bark', 'Bark', L('barkDesc'))}
              {ch('ntfy', 'ntfy', L('ntfyDesc'))}
              {ch('webhook', 'Webhook', L('webhookDesc'))}
              {channel === 'ntfy' ? (
                <div className={styles.stack} style={{ gap: 6 }}>
                  <label className={styles.small}>
                    {L('ntfyTopic')}
                    <input
                      className={styles.input}
                      defaultValue={push?.ntfyTopic ?? ''}
                      key={`topic-${push?.ntfyTopic ?? ''}`}
                      onBlur={(e) => {
                        if ((push?.ntfyTopic ?? '') !== e.currentTarget.value.trim()) {
                          void f.savePush({ ntfyTopic: e.currentTarget.value.trim() || null });
                        }
                      }}
                    />
                  </label>
                </div>
              ) : (
                <label className={styles.small}>
                  {channel === 'bark' ? L('barkUrl') : L('webhookUrl')}
                  <input
                    className={styles.input}
                    type="url"
                    placeholder={configured ? (channel === 'bark' ? L('barkSaved') : L('webhookSaved')) : 'https://'}
                    value={channel === 'bark' ? f.barkDraft : f.webhookDraft}
                    onChange={(e) => (channel === 'bark' ? f.setBarkDraft(e.target.value) : f.setWebhookDraft(e.target.value))}
                    onBlur={() => {
                      if ((channel === 'bark' ? f.barkDraft : f.webhookDraft).trim()) void f.savePush({});
                    }}
                  />
                </label>
              )}
            </div>
            <div>
              <span className={styles.small}>{L('whenLabel')}</span>
              <div style={{ marginTop: 6 }}>
                {ev('notifyBlocked', L('ev_blocked'))}
                {ev('notifyPmDialog', L('ev_review'))}
                {ev('notifyPmReply', L('ev_reply'))}
              </div>
              <Btn size="sm" style={{ marginTop: 12 }} disabled={f.pushBusy} onClick={() => void f.sendTest()} data-testid="onboarding-test-push">
                <Bell size={13} />
                {L('sendTest')}
              </Btn>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}

export function PhoneStep({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const tabs: Array<[PhoneTab, string, boolean]> = [
    ['install', L('tab_install'), f.phoneInstalled || f.paired],
    ['network', L('tab_network'), phoneReachable(f.gateway)],
    ['pair', L('tab_pair'), f.paired],
    ['notify', L('tab_notify'), f.pushOn],
  ];
  return (
    <div className={styles.fade} data-testid="onboarding-step-phone">
      <div className={styles.eyebrow}>{L('eyebrowStep', 4)}</div>
      <div className={cx(styles.row, styles.spread, styles.wrap)} style={{ alignItems: 'flex-end', marginTop: 10 }}>
        <div>
          <h2 className={styles.h2}>{L('phoneHead')}</h2>
          <p className={styles.lead} style={{ marginTop: 6 }}>
            {L('phoneLead')}
          </p>
        </div>
        {f.pairedDevice ? (
          <span className={cx(styles.pill, styles.pillOk)} style={{ fontSize: 12, padding: '3px 10px' }}>
            <span className={styles.dot} />
            {L('pairedPill', f.pairedDevice.name || L('phoneName'))}
          </span>
        ) : null}
      </div>
      <div className={styles.subtabs} role="tablist">
        {tabs.map(([key, label, ok]) => (
          <button type="button" role="tab" key={key} aria-selected={f.phoneTab === key} onClick={() => f.setPhoneTab(key)}>
            {label}
            {ok ? (
              <span className={styles.tabOk}>
                <Check size={13} />
              </span>
            ) : null}
          </button>
        ))}
      </div>
      {f.phoneTab === 'install' ? <InstallTab f={f} /> : null}
      {f.phoneTab === 'network' ? <NetworkTab f={f} /> : null}
      {f.phoneTab === 'pair' ? <PairTab f={f} /> : null}
      {f.phoneTab === 'notify' ? <NotifyTab f={f} /> : null}
      <div className={cx(styles.row, styles.spread, styles.wrap)} style={{ marginTop: 18, gap: 8 }}>
        <span className={cx(styles.small, styles.dimText)}>{L('phoneFooter')}</span>
        {!f.paired ? (
          <Btn kind="ghost" size="sm" onClick={f.setLater} data-testid="onboarding-phone-later">
            {L('later')}
          </Btn>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------

export function DoneStep({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const r = f.ready.length;
  const names = f.imported.map((p) => p.name).join(', ');
  const row = (ok: boolean, key: string, value: string, step: number) => (
    <div className={styles.summaryRow} key={key}>
      {ok ? <Check size={16} style={{ color: 'var(--working)' }} /> : <Info size={16} style={{ color: 'var(--dim)' }} />}
      <span className={styles.summaryKey}>{key}</span>
      <span className={styles.small}>{value}</span>
      {ok ? null : (
        <Btn kind="ghost" size="sm" onClick={() => f.goTo(step)}>
          {L('goFinish')}
        </Btn>
      )}
    </div>
  );
  return (
    <div className={cx(styles.doneHero, styles.fade)} data-testid="onboarding-done">
      <div className={styles.doneLogo}>
        <DuduLogo size={30} />
      </div>
      <h2 className={styles.h1} style={{ fontSize: 26 }}>
        {L('allSet')}
      </h2>
      <p className={styles.lead}>{L('changeLater')}</p>
      <div className={cx(styles.card, styles.summary)}>
        {row(r > 0, L('rowAgents'), L('agentsReady', r), 1)}
        {row(f.imported.length > 0, L('rowProjects'), f.imported.length ? names : L('noneYet'), 2)}
        {row(
          f.paired,
          L('rowPhone'),
          f.paired ? L('phonePaired', f.pairedDevice?.name || L('phoneName'), f.pushOn) : L('subPhoneLater'),
          3,
        )}
      </div>
      <Btn kind="pri" size="lg" style={{ marginTop: 8 }} onClick={f.enterWorkbench} data-testid="onboarding-enter">
        {L('openWorkbench')}
        <ArrowRight size={16} />
      </Btn>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Footer
// ---------------------------------------------------------------------------

export function Footer({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  const pend = f.step === 1 ? f.pendingSkills.length : 0;
  const busy = (f.step === 1 && f.autoNext) || f.importing;
  let hint = '';
  if (f.step === 1 && !f.canNext) hint = L('hintNeedAgent');
  if (f.step === 2 && !f.canNext) hint = L('hintChooseProject');
  if (f.step === 2 && f.projectCount) hint = L('hintWillImport', f.projectCount);
  if (pend && !busy) hint = L('hintWillInstall', pend);
  const back =
    f.step > 0 ? (
      <Btn kind="ghost" onClick={f.back} disabled={busy}>
        <ArrowLeft size={14} />
        {L('back')}
      </Btn>
    ) : null;
  if (busy) {
    return (
      <>
        {back}
        <span className={styles.hint}>{f.importing ? '' : L('movesOnWhenDone')}</span>
        <span style={{ flex: 1 }} />
        <Btn kind="pri" disabled>
          <Spin />
          {f.importing ? L('importing') : L('installingSkills')}
        </Btn>
      </>
    );
  }
  const last = f.step === 3;
  const nextLabel = pend
    ? L('installAndContinue')
    : last
      ? f.paired
        ? L('finish')
        : L('skipPhoneFinish')
      : f.step === 2 && f.projMode === 'skip' && !f.projectCount
        ? L('skipAndContinue')
        : L('continue');
  return (
    <>
      {back}
      <span className={styles.hint}>{hint}</span>
      <span style={{ flex: 1 }} />
      {f.step === 1 && !f.canNext ? (
        <Btn kind="ghost" onClick={() => void f.next(true)} data-testid="onboarding-skip-agents">
          {L('skipForNow')}
        </Btn>
      ) : null}
      <Btn kind="pri" disabled={!f.canNext} onClick={() => void f.next()} data-testid="onboarding-next">
        {nextLabel}
        <ArrowRight size={14} />
      </Btn>
    </>
  );
}
