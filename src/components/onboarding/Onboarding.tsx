import React, { useMemo } from 'react';
import { Check } from 'lucide-react';
import { ONBOARDING_STEPS, phoneAddress, phoneReachable, type OnboardingVariant } from '../../domain/onboarding';
import tauriBridge from '../../bridge/tauri';
import { useApp } from '../../state/AppContext';
import { DuduLogo } from '../ui';
import styles from './Onboarding.module.css';
import { cx, MiniWorkbench, PhoneMock, type MiniProject } from './OnboardingParts';
import { AgentsStep, DoneStep, Footer, PhoneStep, ProjectStep, WelcomeStep } from './OnboardingSteps';
import { useOnboardingFlow, type OnboardingFlow } from './useOnboardingFlow';

function StepContent({ f }: { f: OnboardingFlow }) {
  // One clock read per discovery result: "2 小时前" labels are relative to it.
  const nowMs = useMemo(() => Date.now(), [f.discovery]);
  if (f.finished) return <DoneStep f={f} />;
  switch (f.step) {
    case 0:
      return <WelcomeStep f={f} />;
    case 1:
      return <AgentsStep f={f} />;
    case 2:
      return <ProjectStep f={f} nowMs={nowMs} />;
    default:
      return <PhoneStep f={f} />;
  }
}

function stepState(f: OnboardingFlow, i: number): 'cur' | 'done' | '' {
  if (f.finished) return 'done';
  if (i === f.step) return 'cur';
  return f.stepDone(i) ? 'done' : '';
}

function stepSub(f: OnboardingFlow, i: number): string {
  const { L } = f;
  if (i === 0) return L('sub_welcome');
  if (i === 1) return L('subAgents', f.ready.length);
  if (i === 2) {
    const n = f.imported.length || f.projectCount;
    if (n) return L('subProjectAdded', n);
    if (f.projMode === 'skip') return L('subProjectSkipped');
    return L('subProjectIdle');
  }
  if (f.paired) return L('subPhonePaired', f.pushOn);
  if (f.phoneLater) return L('subPhoneLater');
  return L('subPhoneIdle');
}

/** What the preview shows as projects: existing and imported ones, then the ones ticked or picked. */
function previewProjects(f: OnboardingFlow): MiniProject[] {
  const out: MiniProject[] = f.existingProjectNames.map((name) => ({ name }));
  for (const p of f.imported) {
    if (!out.some((o) => o.name === p.name)) out.push({ name: p.name, source: p.sources[0] });
  }
  const byPath = new Map((f.discovery?.projects ?? []).map((p) => [p.path, p]));
  for (const path of f.picked) {
    const p = byPath.get(path);
    if (p && !out.some((o) => o.name === p.name)) out.push({ name: p.name, source: p.sources[0] });
  }
  if (f.folder && !out.some((o) => o.name === f.folder?.name)) out.push({ name: f.folder.name });
  return out;
}

function LivePreview({ f }: { f: OnboardingFlow }) {
  const { L, lang } = f;
  const key = ONBOARDING_STEPS[f.step];
  const welcome = key === 'welcome' && !f.finished;
  const caption = f.finished ? L('cap_done') : L(`cap_${key}`);
  const showPhone = key === 'phone' || key === 'welcome' || f.finished;
  const reachable = phoneReachable(f.gateway);
  return (
    <aside className={cx(styles.pv, styles.scroll)} data-testid="onboarding-preview">
      <div className={styles.pvLabel}>
        <span className={styles.live} />
        {L('livePreview')}
      </div>
      <div className={styles.small}>{caption}</div>
      <MiniWorkbench
        lang={lang}
        demo={welcome}
        focus={f.finished ? null : key === 'agents' ? 'agents' : key === 'project' ? 'project' : key === 'phone' ? 'phone' : null}
        agents={f.ready}
        projects={previewProjects(f)}
        phoneOn={f.paired}
      />
      {showPhone ? (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 4 }}>
          <PhoneMock
            lang={lang}
            demo={welcome}
            paired={f.paired}
            installed={f.phoneInstalled}
            os={f.phoneOs}
            scanning={f.phoneTab !== 'install'}
            hostName={f.gateway?.hostName}
            notif={f.testNotif}
          />
        </div>
      ) : null}
      {key === 'phone' && !f.finished && f.gateway ? (
        <div className={styles.small} style={{ textAlign: 'center' }}>
          {f.paired ? L('pvConnectedVia') : L('pvGateway')}
          <span className={styles.addr} style={{ color: reachable ? 'var(--foreground)' : 'var(--blocked)' }}>
            {f.paired ? phoneAddress(f.gateway) : `${f.gateway.bindHost}:${f.gateway.port || 7341}`}
          </span>
        </div>
      ) : null}
    </aside>
  );
}

function ShellA({ f }: { f: OnboardingFlow }) {
  const { L } = f;
  return (
    <div className={styles.A} data-testid="onboarding-shell-a">
      <div className={cx(styles.aTop, 'titlebar-drag')} data-tauri-drag-region="" data-testid="onboarding-drag-a">
        <div className={cx(styles.brand, styles.aBrand)}>
          <DuduLogo size={18} />
          <span>dudu</span>
        </div>
        <nav className={styles.aSteps} aria-label={L('windowTitle')}>
          {ONBOARDING_STEPS.map((key, i) => {
            const state = stepState(f, i);
            return (
              <React.Fragment key={key}>
                {i ? <span className={styles.aBar} /> : null}
                <button
                  type="button"
                  className={styles.aStep}
                  data-state={state}
                  aria-current={state === 'cur' ? 'step' : undefined}
                  onClick={() => f.goTo(i)}
                >
                  <span className={styles.stepNum}>{state === 'done' ? <Check size={11} strokeWidth={2.6} /> : i + 1}</span>
                  <span className={styles.stepLabel}>{L(`step_${key}`)}</span>
                </button>
              </React.Fragment>
            );
          })}
        </nav>
        {f.finished ? null : (
          <button type="button" className={cx(styles.btn, styles.ghost, styles.sm, styles.aSkip)} onClick={f.skipAll} data-testid="onboarding-skip">
            {f.variant === 'revisit' ? L('closeSetup') : L('skipSetup')}
          </button>
        )}
      </div>
      <div className={cx(styles.main, styles.scroll)}>
        <div className={styles.aInner}>
          <StepContent f={f} />
        </div>
      </div>
      {f.step === 0 || f.finished ? null : (
        <div className={styles.foot}>
          <Footer f={f} />
        </div>
      )}
    </div>
  );
}

function ShellB({ f, mac }: { f: OnboardingFlow; mac: boolean }) {
  const { L } = f;
  return (
    <div className={styles.B} data-testid="onboarding-shell-b">
      <aside className={styles.rail}>
        {/* macOS: the overlay covers the window's own title bar. The rail's empty top, beside the
            traffic lights, moves the window instead; the main column and preview keep their clicks. */}
        {mac ? (
          <div className={styles.dragStrip} data-tauri-drag-region="" data-testid="onboarding-drag-b" aria-hidden="true" />
        ) : null}
        <div className={cx(styles.brand, styles.railBrand)}>
          <DuduLogo size={18} />
          <span className={styles.railText}>dudu</span>
        </div>
        {ONBOARDING_STEPS.map((key, i) => {
          const state = stepState(f, i);
          return (
            <button
              type="button"
              key={key}
              className={styles.rs}
              data-state={state}
              aria-current={state === 'cur' ? 'step' : undefined}
              onClick={() => f.goTo(i)}
            >
              <span className={styles.stepNum}>{state === 'done' ? <Check size={12} strokeWidth={2.6} /> : i + 1}</span>
              <span className={styles.railText}>
                <div className={styles.rsTitle}>{L(`step_${key}`)}</div>
                <div className={styles.rsSub}>{stepSub(f, i)}</div>
              </span>
            </button>
          );
        })}
        <div className={styles.railGrow} />
        {f.finished ? null : (
          <button
            type="button"
            className={cx(styles.btn, styles.ghost, styles.sm, styles.railText)}
            style={{ justifyContent: 'flex-start' }}
            onClick={f.skipAll}
            data-testid="onboarding-skip"
          >
            {f.variant === 'revisit' ? L('closeSetup') : L('skipSetup')}
          </button>
        )}
      </aside>
      <section className={styles.mid}>
        <div className={cx(styles.main, styles.scroll)}>
          <div className={styles.bInner}>
            <StepContent f={f} />
          </div>
        </div>
        {f.step === 0 || f.finished ? null : (
          <div className={cx(styles.foot, styles.midFoot)}>
            <Footer f={f} />
          </div>
        )}
      </section>
      <LivePreview f={f} />
    </div>
  );
}

/** macOS draws the traffic lights over the window's top-left corner (overlay title bar). */
function hostIsMac(platform: string | undefined): boolean {
  if (tauriBridge.isIosOrMobilePlatform()) return false;
  const plat = String(platform ?? '').toLowerCase();
  if (plat === 'macos' || plat === 'darwin') return true;
  if (plat && plat !== 'browser') return false;
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');
}

function OnboardingFlowView({ variant }: { variant: OnboardingVariant }) {
  const f = useOnboardingFlow(variant);
  const mac = hostIsMac(f.bootstrap?.platform);
  return (
    <div
      className={styles.root}
      role="dialog"
      aria-modal="true"
      aria-label={f.L('windowTitle')}
      data-testid="onboarding"
      data-variant={variant}
      data-mac={mac ? '' : undefined}
    >
      {variant === 'first-run' ? <ShellA f={f} /> : <ShellB f={f} mac={mac} />}
      {f.toast ? (
        <div className={styles.toast} role="status" data-testid="onboarding-toast">
          {f.toast}
        </div>
      ) : null}
    </div>
  );
}

/**
 * First-run setup. Shell A (full canvas) when it opens by itself on a first launch; shell B (rail +
 * live preview) when the user comes back to it from Settings → Quick setup.
 */
export function Onboarding() {
  const { onboardingOpen, onboardingVariant } = useApp();
  if (!onboardingOpen) return null;
  return <OnboardingFlowView key={onboardingVariant} variant={onboardingVariant} />;
}
