import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import tauriBridge from '../../bridge/tauri';
import type {
  DiscoverAgentProjectsResult,
  GatewayStatusPayload,
  PairCodeInfo,
  PairedDeviceInfo,
  PreparedProjectFolder,
  PushChannelKind,
  PushConfig,
  PushConfigSaveInput,
  PushSecretFieldUpdate,
} from '../../bridge/types';
import { copyTextToClipboard } from '../../domain/clipboard';
import { buildStartProjectArgs, parseStartProjectStdout } from '../../domain/newProject';
import {
  agentSpec,
  existingProjectFolders,
  networkCandidates,
  newlyPairedDevices,
  ONBOARDING_STEPS,
  ot,
  pendingSkillAgentIds,
  pickProjectAgent,
  readOnboardingRecord,
  readyAgentIds,
  uniqueProjectName,
  withStepCompleted,
  writeOnboardingRecord,
  type OnboardingAgentId,
  type OnboardingVariant,
} from '../../domain/onboarding';
import { useApp } from '../../state/AppContext';

export type ProjectMode = 'discover' | 'folder' | 'skip';
export type PhoneTab = 'install' | 'network' | 'pair' | 'notify';
export type PhoneOs = 'ios' | 'android';

export interface ImportedProject {
  name: string;
  path: string;
  sources: string[];
}

const PAIR_POLL_MS = 2500;
const PAIR_CODE_TTL_SECS = 300;
const TOAST_MS = 2200;
const TEST_NOTIF_MS = 3200;

function errText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return raw.trim().split('\n').filter(Boolean).pop() || raw;
}

/**
 * State and actions of the setup flow, shared by both shells (A: full canvas, B: rail + preview).
 * Everything real goes through existing bridges: pmSetupStatus / pmSetupRun for agents,
 * discoverAgentProjects + `pm start` for projects, gatewayConfigure / pair codes / PushConfig
 * for the phone.
 */
export function useOnboardingFlow(variant: OnboardingVariant) {
  const app = useApp();
  const {
    lang,
    bootstrap,
    setupStatus,
    refreshSetup,
    runSetup,
    refreshAll,
    refreshRemote,
    mergedState,
    closeOnboarding,
    selectProject,
  } = app;

  const L = useCallback((key: string, ...args: unknown[]) => ot(lang, key, ...args), [lang]);

  // ---------------- navigation ----------------
  const [step, setStep] = useState<number>(variant === 'revisit' ? 1 : 0);
  const [finished, setFinished] = useState(false);
  const [record, setRecord] = useState(() => readOnboardingRecord());
  // Written at once, outside a state updater: "Open workbench" saves and closes in one go, and an
  // updater queued on a component that unmounts never runs.
  const recordRef = useRef(record);
  const persist = useCallback((updater: (r: typeof record) => typeof record) => {
    const prev = recordRef.current;
    const next = updater(prev);
    if (next === prev) return;
    recordRef.current = next;
    writeOnboardingRecord(next);
    setRecord(next);
  }, []);

  const [toast, setToastText] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const showToast = useCallback((text: string) => {
    setToastText(text);
    if (toastTimer.current != null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastText(null), TOAST_MS);
  }, []);
  useEffect(
    () => () => {
      if (toastTimer.current != null) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  const copy = useCallback(
    async (text: string) => {
      const ok = await copyTextToClipboard(text);
      showToast(ok ? L('copied', text.length > 48 ? `${text.slice(0, 46)}…` : text) : L('copyFailed'));
    },
    [L, showToast],
  );

  // ---------------- step 2: agents ----------------
  const status = setupStatus;
  const ready = useMemo(() => readyAgentIds(status), [status]);
  const [checking, setChecking] = useState<Partial<Record<OnboardingAgentId, boolean>>>({});
  const [installing, setInstalling] = useState<Partial<Record<OnboardingAgentId, boolean>>>({});
  const [batch, setBatch] = useState(false);
  const [autoNext, setAutoNext] = useState(false);
  const [showEnv, setShowEnv] = useState(false);
  const [envInstalling, setEnvInstalling] = useState<'python' | 'git' | 'hc' | null>(null);
  const [statusLoading, setStatusLoading] = useState(!setupStatus);
  const inflight = useRef(new Map<OnboardingAgentId, Promise<boolean>>());

  useEffect(() => {
    let alive = true;
    setStatusLoading(true);
    void refreshSetup().finally(() => {
      if (alive) setStatusLoading(false);
    });
    return () => {
      alive = false;
    };
    // Read once when setup opens; "Re-check" reads again.
  }, []);

  const pendingSkills = useMemo(() => pendingSkillAgentIds(status), [status]);
  const idleSkills = useMemo(() => pendingSkills.filter((id) => !installing[id]), [pendingSkills, installing]);

  const recheck = useCallback(
    async (id: OnboardingAgentId) => {
      setChecking((c) => ({ ...c, [id]: true }));
      const next = await refreshSetup();
      setChecking((c) => ({ ...c, [id]: false }));
      const name = agentSpec(id)?.name ?? id;
      showToast(readyAgentIds(next).includes(id) ? L('toastDetected', name) : L('toastNotYet', name));
    },
    [L, refreshSetup, showToast],
  );

  /** Install the dudu skill on each agent in parallel (the host runs the installs one at a time). */
  const installSkills = useCallback(
    (ids: OnboardingAgentId[]): Promise<boolean> => {
      const jobs = ids.map((id) => {
        const existing = inflight.current.get(id);
        if (existing) return existing;
        setInstalling((m) => ({ ...m, [id]: true }));
        const job = runSetup({ agents: [id] })
          .then((res) => {
            if (res.code !== 0) {
              const why = (res.stderr || res.stdout || '').trim().split('\n').filter(Boolean).pop() || `exit ${res.code}`;
              showToast(L('skillFailed', agentSpec(id)?.name ?? id, why));
              return false;
            }
            return true;
          })
          .catch((err) => {
            showToast(L('skillFailed', agentSpec(id)?.name ?? id, errText(err)));
            return false;
          })
          .finally(() => {
            inflight.current.delete(id);
            setInstalling((m) => {
              const next = { ...m };
              delete next[id];
              return next;
            });
          });
        inflight.current.set(id, job);
        return job;
      });
      return Promise.all(jobs).then((all) => all.every(Boolean));
    },
    [L, runSetup, showToast],
  );

  const installOne = useCallback(
    async (id: OnboardingAgentId) => {
      if (installing[id]) return;
      if (await installSkills([id])) showToast(L('toastSkillOne', agentSpec(id)?.name ?? id));
    },
    [L, installSkills, installing, showToast],
  );

  const installAll = useCallback(async () => {
    const ids = idleSkills;
    if (ids.length < 2) return;
    setBatch(true);
    const ok = await installSkills(ids);
    setBatch(false);
    if (ok) showToast(L('toastSkillN', ids.length));
  }, [L, idleSkills, installSkills, showToast]);

  const installEnv = useCallback(
    async (component: 'python' | 'git' | 'hc') => {
      setEnvInstalling(component);
      try {
        const res = await tauriBridge.installDependency(component);
        const msg = res.message.includes(' / ')
          ? lang === 'zh'
            ? res.message.split(' / ')[0]
            : res.message.split(' / ').slice(1).join(' / ')
          : res.message;
        showToast(msg);
        await refreshAll();
      } catch (err) {
        showToast(errText(err));
      } finally {
        setEnvInstalling(null);
      }
    },
    [lang, refreshAll, showToast],
  );

  // ---------------- step 3: project ----------------
  const [projMode, setProjMode] = useState<ProjectMode | null>(null);
  const [discovery, setDiscovery] = useState<DiscoverAgentProjectsResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [folder, setFolder] = useState<PreparedProjectFolder | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<ImportedProject[]>([]);
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const readyKey = ready.join(',');

  const scan = useCallback(async () => {
    if (!ready.length) {
      setDiscovery({ projects: [], warnings: [] });
      return;
    }
    setScanning(true);
    try {
      const res = await tauriBridge.discoverAgentProjects(ready, existingProjectFolders(mergedState.pms));
      setDiscovery(res);
      const visible = new Set(res.projects.map((p) => p.path));
      setPicked((prev) => {
        const kept = prev.filter((p) => visible.has(p));
        if (kept.length || !res.projects.length) return kept;
        return [res.projects[0].path];
      });
    } catch (err) {
      setDiscovery({ projects: [], warnings: [{ source: 'all', reason: errText(err) }] });
    } finally {
      setScanning(false);
    }
  }, [readyKey, mergedState.pms]);

  const pickFolder = useCallback(async () => {
    setFolderBusy(true);
    try {
      const chosen = await tauriBridge.pickFolder(folder?.path || bootstrap?.homeDir || undefined);
      if (!chosen) return;
      setFolder(await tauriBridge.prepareProjectFolder(chosen, true));
    } catch (err) {
      showToast(errText(err));
    } finally {
      setFolderBusy(false);
    }
  }, [bootstrap?.homeDir, folder?.path, showToast]);

  const chooseProjectMode = useCallback(
    (mode: ProjectMode) => {
      setProjMode(mode);
      if (mode === 'discover' && !discovery && !scanning) void scan();
      if (mode === 'folder' && !folder && !folderBusy) void pickFolder();
    },
    [discovery, folder, folderBusy, pickFolder, scan, scanning],
  );

  const togglePick = useCallback((path: string) => {
    setPicked((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));
  }, []);

  const toggleAll = useCallback(() => {
    const all = discovery?.projects.map((p) => p.path) ?? [];
    setPicked((prev) => (all.length && all.every((p) => prev.includes(p)) ? [] : all));
  }, [discovery]);

  const projectCount = picked.length + (folder ? 1 : 0);

  /** Add the chosen folders as dudu projects (`pm start`), one after another. */
  const importProjects = useCallback(async (): Promise<boolean> => {
    const byPath = new Map((discovery?.projects ?? []).map((p) => [p.path, p]));
    const queue: ImportedProject[] = picked.map((path) => ({
      path,
      name: byPath.get(path)?.name || path.split(/[\\/]/).filter(Boolean).pop() || path,
      sources: byPath.get(path)?.sources ?? [],
    }));
    if (folder && !queue.some((q) => q.path === folder.path)) {
      queue.push({ path: folder.path, name: folder.name, sources: [] });
    }
    if (!queue.length) return true;
    setImporting(true);
    setImportErrors([]);
    const taken = new Set(mergedState.pms.map((p) => p.name));
    const done: ImportedProject[] = [];
    const errors: string[] = [];
    for (const item of queue) {
      const name = uniqueProjectName(item.name, taken);
      taken.add(name);
      const args = buildStartProjectArgs({
        name,
        folders: [item.path],
        kind: pickProjectAgent(item.sources, ready),
      });
      try {
        const res = await tauriBridge.pmExec(args, null, null);
        if (res.code !== 0) {
          const why = (res.stderr || res.stdout || '').trim().split('\n').filter(Boolean).pop() || `exit ${res.code}`;
          errors.push(L('importFailed', name, why));
          continue;
        }
        const parsed = parseStartProjectStdout(res.stdout);
        done.push({ ...item, name: parsed?.name || name });
      } catch (err) {
        errors.push(L('importFailed', name, errText(err)));
      }
    }
    await Promise.all([refreshAll(), refreshRemote()]).catch(() => undefined);
    setImported((prev) => [...prev, ...done]);
    setImportErrors(errors);
    setImporting(false);
    if (done.length) {
      setPicked([]);
      setFolder(null);
      setDiscovery(null);
    }
    return errors.length === 0 || done.length > 0;
  }, [L, discovery, folder, mergedState.pms, picked, ready, refreshAll, refreshRemote]);

  // ---------------- step 4: phone ----------------
  const [phoneTab, setPhoneTab] = useState<PhoneTab>('install');
  const [phoneOs, setPhoneOs] = useState<PhoneOs>('ios');
  const [phoneInstalled, setPhoneInstalled] = useState(false);
  const [phoneLater, setPhoneLater] = useState(false);
  const [gateway, setGateway] = useState<GatewayStatusPayload | null>(null);
  const [switching, setSwitching] = useState<'lan' | 'ts' | 'loop' | null>(null);
  const [pairCode, setPairCode] = useState<PairCodeInfo | null>(null);
  const [creatingCode, setCreatingCode] = useState(false);
  const knownDevices = useRef<string[]>([]);
  const [pairedDevice, setPairedDevice] = useState<PairedDeviceInfo | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [push, setPush] = useState<PushConfig | null>(null);
  const [barkDraft, setBarkDraft] = useState('');
  const [webhookDraft, setWebhookDraft] = useState('');
  const [pushBusy, setPushBusy] = useState(false);
  const [testNotif, setTestNotif] = useState(false);
  const testTimer = useRef<number | null>(null);

  const applyGateway = useCallback((next: GatewayStatusPayload) => {
    setGateway(next);
    setPush((prev) => prev ?? next.pushConfig ?? null);
  }, []);

  const loadGateway = useCallback(async () => {
    try {
      const next = await tauriBridge.gatewayStatus();
      applyGateway(next);
      setPush(next.pushConfig ?? null);
      if (next.devices?.length) {
        setPairedDevice((cur) => cur ?? next.devices[next.devices.length - 1]);
      }
    } catch (err) {
      showToast(errText(err));
    }
  }, [applyGateway, showToast]);

  const onPhoneStep = step === 3 && !finished;
  useEffect(() => {
    if (onPhoneStep && !gateway) void loadGateway();
  }, [gateway, loadGateway, onPhoneStep]);

  const candidates = useMemo(() => networkCandidates(gateway), [gateway]);

  const chooseNetwork = useCallback(
    async (choice: 'lan' | 'ts' | 'loop') => {
      if (!gateway || switching) return;
      const host = choice === 'lan' ? candidates.lan : choice === 'ts' ? candidates.ts : '127.0.0.1';
      if (!host) return;
      setSwitching(choice);
      try {
        const next = await tauriBridge.gatewayConfigure({
          enabled: choice === 'loop' ? gateway.enabled : true,
          bindHost: host,
          port: gateway.port || 7341,
          publicOrigin: gateway.publicOrigin ?? null,
          hostName: gateway.hostName || null,
        });
        applyGateway(next);
        setPairCode(null);
        if (choice !== 'loop') showToast(L('toastBound', `${host}:${next.port || gateway.port || 7341}`));
      } catch (err) {
        showToast(L('saveFailed', errText(err)));
      } finally {
        setSwitching(null);
      }
    },
    [L, applyGateway, candidates.lan, candidates.ts, gateway, showToast, switching],
  );

  const generateCode = useCallback(async () => {
    setCreatingCode(true);
    try {
      knownDevices.current = (gateway?.devices ?? []).map((d) => d.id);
      const code = await tauriBridge.gatewayCreatePairCode(PAIR_CODE_TTL_SECS);
      setPairCode(code);
      setNowMs(Date.now());
    } catch (err) {
      showToast(errText(err));
    } finally {
      setCreatingCode(false);
    }
  }, [gateway?.devices, showToast]);

  // While a code is shown: tick the countdown, and watch for the phone that uses it.
  useEffect(() => {
    if (!pairCode || pairedDevice || !onPhoneStep) return;
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    const poll = window.setInterval(() => {
      void tauriBridge
        .gatewayStatus()
        .then((next) => {
          setGateway(next);
          const fresh = newlyPairedDevices(knownDevices.current, next.devices ?? []);
          if (fresh.length) {
            const device = fresh[fresh.length - 1];
            setPairedDevice(device);
            setPairCode(null);
            setPhoneInstalled(true);
            setPhoneLater(false);
            showToast(L('toastPaired', device.name || L('phoneName')));
          }
        })
        .catch(() => undefined);
    }, PAIR_POLL_MS);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [L, onPhoneStep, pairCode, pairedDevice, showToast]);

  const unpair = useCallback(async () => {
    if (!pairedDevice) return;
    try {
      const next = await tauriBridge.gatewayRevokeDevice(pairedDevice.id);
      applyGateway(next);
      setPairedDevice(null);
    } catch (err) {
      showToast(errText(err));
    }
  }, [applyGateway, pairedDevice, showToast]);

  const pushInput = useCallback(
    (cfg: PushConfig): PushConfigSaveInput => {
      const update = (draft: string): PushSecretFieldUpdate =>
        draft.trim() ? { mode: 'replace', value: draft.trim() } : { mode: 'keep' };
      return {
        enabled: cfg.enabled,
        quietWhenFocusedSecs: cfg.quietWhenFocusedSecs,
        notifyBlocked: cfg.notifyBlocked,
        notifyPmDialog: cfg.notifyPmDialog,
        notifyPmReply: cfg.notifyPmReply,
        channel: cfg.channel,
        ntfyUrl: cfg.ntfyUrl ?? null,
        ntfyTopic: cfg.ntfyTopic ?? null,
        barkUrlUpdate: update(barkDraft),
        webhookUrlUpdate: update(webhookDraft),
      };
    },
    [barkDraft, webhookDraft],
  );

  const savePush = useCallback(
    async (patch: Partial<PushConfig>) => {
      if (!push) return;
      const next = { ...push, ...patch };
      setPush(next);
      setPushBusy(true);
      try {
        const saved = await tauriBridge.gatewaySavePushConfig(pushInput(next));
        setGateway(saved);
        if (saved.pushConfig) setPush(saved.pushConfig);
        setBarkDraft('');
        setWebhookDraft('');
      } catch (err) {
        showToast(L('saveFailed', errText(err)));
      } finally {
        setPushBusy(false);
      }
    },
    [L, push, pushInput, showToast],
  );

  const sendTest = useCallback(async () => {
    if (!push) return;
    setPushBusy(true);
    try {
      const res = await tauriBridge.gatewayTestPush(pushInput(push));
      if (res.ok) {
        showToast(L('testSent'));
        setTestNotif(true);
        if (testTimer.current != null) window.clearTimeout(testTimer.current);
        testTimer.current = window.setTimeout(() => setTestNotif(false), TEST_NOTIF_MS);
      } else {
        showToast(L('testFailed', res.message));
      }
    } catch (err) {
      showToast(L('testFailed', errText(err)));
    } finally {
      setPushBusy(false);
    }
  }, [L, push, pushInput, showToast]);
  useEffect(
    () => () => {
      if (testTimer.current != null) window.clearTimeout(testTimer.current);
    },
    [],
  );

  // ---------------- navigation ----------------
  const paired = Boolean(pairedDevice);
  const pushOn = Boolean(push?.enabled);

  const stepDone = useCallback(
    (i: number): boolean => {
      if (i === 0) return step > 0 || finished || record.completedSteps.includes('welcome');
      if (i === 1) return ready.length > 0 && (step > 1 || finished);
      if (i === 2) return (imported.length > 0 || projMode === 'skip') && (step > 2 || finished);
      if (i === 3) return paired;
      return false;
    },
    [finished, imported.length, paired, projMode, ready.length, record.completedSteps, step],
  );

  const canNext = step === 1 ? ready.length > 0 : step === 2 ? projectCount > 0 || projMode === 'skip' || imported.length > 0 : true;

  const markDone = useCallback(
    (i: number) => persist((r) => withStepCompleted(r, ONBOARDING_STEPS[i])),
    [persist],
  );

  const goTo = useCallback((i: number) => {
    setFinished(false);
    setStep(Math.max(0, Math.min(3, i)));
  }, []);

  const finishFlow = useCallback(() => {
    if (!paired) setPhoneLater(true);
    setFinished(true);
  }, [paired]);

  const next = useCallback(
    async (force = false) => {
      if (!canNext && !force) return;
      if (step === 1) {
        if (autoNext) return;
        if (pendingSkills.length) {
          setAutoNext(true);
          setBatch(idleSkills.length > 1);
          const ok = await installSkills(pendingSkills);
          setBatch(false);
          setAutoNext(false);
          if (!ok) return;
          showToast(L('toastSkillAll'));
        }
        markDone(1);
        setStep(2);
        return;
      }
      if (step === 2) {
        if (projectCount > 0) {
          const ok = await importProjects();
          if (!ok) return;
        }
        markDone(2);
        setStep(3);
        return;
      }
      if (step === 3) {
        markDone(3);
        finishFlow();
        return;
      }
      markDone(step);
      setStep(step + 1);
    },
    [L, autoNext, canNext, finishFlow, idleSkills.length, importProjects, installSkills, markDone, pendingSkills, projectCount, showToast, step],
  );

  const back = useCallback(() => {
    if (finished) setFinished(false);
    else if (step > 0) setStep(step - 1);
  }, [finished, step]);

  const skipAll = useCallback(() => {
    if (variant === 'revisit') {
      closeOnboarding();
      return;
    }
    persist((r) => ({ ...r, skippedAt: r.skippedAt ?? Date.now() }));
    finishFlow();
  }, [closeOnboarding, finishFlow, persist, variant]);

  const setLater = useCallback(() => {
    setPhoneLater(true);
    markDone(3);
    setFinished(true);
  }, [markDone]);

  const enterWorkbench = useCallback(() => {
    persist((r) => ({ ...r, completedAt: r.completedAt ?? Date.now() }));
    closeOnboarding();
    const first = imported[0];
    if (first) selectProject(first.name);
  }, [closeOnboarding, imported, persist, selectProject]);

  // Escape closes the revisit shell (first run has explicit Skip instead).
  useEffect(() => {
    if (variant !== 'revisit') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeOnboarding();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeOnboarding, variant]);

  const setChannel = useCallback((channel: PushChannelKind) => void savePush({ channel }), [savePush]);

  return {
    variant,
    existingProjectNames: mergedState.pms.map((p) => p.name),
    lang,
    L,
    bootstrap,
    toast,
    copy,
    // nav
    step,
    finished,
    stepDone,
    canNext,
    next,
    back,
    goTo,
    skipAll,
    enterWorkbench,
    // agents
    status,
    statusLoading,
    ready,
    checking,
    installing,
    batch,
    autoNext,
    pendingSkills,
    idleSkills,
    recheck,
    installOne,
    installAll,
    showEnv,
    setShowEnv,
    envInstalling,
    installEnv,
    openTerminal: () => void tauriBridge.openExternalTerminal().catch((err) => showToast(errText(err))),
    // project
    projMode,
    chooseProjectMode,
    discovery,
    scanning,
    scan,
    picked,
    togglePick,
    toggleAll,
    showAll,
    setShowAll,
    folder,
    folderBusy,
    pickFolder,
    projectCount,
    importing,
    imported,
    importErrors,
    // phone
    phoneTab,
    setPhoneTab,
    phoneOs,
    setPhoneOs,
    phoneInstalled,
    markPhoneInstalled: () => {
      setPhoneInstalled(true);
      setPhoneTab('network');
    },
    phoneLater,
    setLater,
    gateway,
    candidates,
    switching,
    chooseNetwork,
    pairCode,
    creatingCode,
    generateCode,
    nowMs,
    pairedDevice,
    paired,
    unpair,
    push,
    pushOn,
    pushBusy,
    savePush,
    setChannel,
    barkDraft,
    setBarkDraft,
    webhookDraft,
    setWebhookDraft,
    sendTest,
    testNotif,
    openUrl: (url: string) => void tauriBridge.openInSystem(url).catch(() => undefined),
  };
}

export type OnboardingFlow = ReturnType<typeof useOnboardingFlow>;
