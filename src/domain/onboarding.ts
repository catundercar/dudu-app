/**
 * First-run setup ("onboarding v2"): persistence, when to open it, agent readiness, gateway
 * reachability helpers and every user-facing string (zh / en). Pure: no React, no bridge calls.
 *
 * Wording rule: the product is "dudu" throughout; coordinator jargon never reaches the user.
 */
import type {
  AgentSetupFacts,
  BootstrapInfo,
  GatewayStatusPayload,
  PmRecord,
  SetupStatusPayload,
} from '../bridge/types';
import { normalizeLang, type Lang, type StringEntry } from './i18n';

export const ONBOARDING_STORAGE_KEY = 'dudu.onboarding.v2';
/** Pre-v2 flag of the environment pop-up; still honoured for that pop-up only. */
export const LEGACY_ENV_DISMISSED_KEY = 'dudu.envOnboardingDismissed';

export const TESTFLIGHT_URL = 'https://testflight.apple.com/join/nNBZmnhb';
export const ANDROID_APK_URL = 'https://getdudu.app/download';
export const ANTIGRAVITY_URL = 'https://antigravity.google/';

export type OnboardingStepKey = 'welcome' | 'agents' | 'project' | 'phone';
export const ONBOARDING_STEPS: readonly OnboardingStepKey[] = ['welcome', 'agents', 'project', 'phone'];

/** `first-run`: layout A (full canvas). `revisit`: layout B (rail + live preview). */
export type OnboardingVariant = 'first-run' | 'revisit';

export interface OnboardingRecord {
  completedSteps: OnboardingStepKey[];
  /** When the user chose "Skip setup" (ms since epoch), or null. */
  skippedAt: number | null;
  /** When the user reached the end and entered the workbench, or null. */
  completedAt: number | null;
}

export const EMPTY_ONBOARDING_RECORD: OnboardingRecord = Object.freeze({
  completedSteps: [],
  skippedAt: null,
  completedAt: null,
}) as OnboardingRecord;

function storageOrNull(storage?: Storage | null): Storage | null {
  if (storage) return storage;
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseOnboardingRecord(raw: string | null | undefined): OnboardingRecord {
  if (!raw) return { ...EMPTY_ONBOARDING_RECORD, completedSteps: [] };
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== 'object') throw new Error('not an object');
    const steps = Array.isArray(value.completedSteps)
      ? value.completedSteps.filter((s): s is OnboardingStepKey =>
          (ONBOARDING_STEPS as readonly string[]).includes(String(s)),
        )
      : [];
    return {
      completedSteps: Array.from(new Set(steps)),
      skippedAt: finiteOrNull(value.skippedAt),
      completedAt: finiteOrNull(value.completedAt),
    };
  } catch {
    return { ...EMPTY_ONBOARDING_RECORD, completedSteps: [] };
  }
}

export function readOnboardingRecord(storage?: Storage | null): OnboardingRecord {
  const store = storageOrNull(storage);
  try {
    return parseOnboardingRecord(store?.getItem(ONBOARDING_STORAGE_KEY));
  } catch {
    return parseOnboardingRecord(null);
  }
}

export function writeOnboardingRecord(record: OnboardingRecord, storage?: Storage | null): void {
  const store = storageOrNull(storage);
  try {
    store?.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(record));
  } catch {
    /* storage unavailable: setup shows again next launch, which is harmless */
  }
}

export function withStepCompleted(record: OnboardingRecord, step: OnboardingStepKey): OnboardingRecord {
  if (record.completedSteps.includes(step)) return record;
  const completedSteps = ONBOARDING_STEPS.filter((s) => s === step || record.completedSteps.includes(s));
  return { ...record, completedSteps };
}

/** The user finished or skipped setup: never open it on their behalf again. */
export function onboardingSettled(record: OnboardingRecord): boolean {
  return record.completedAt != null || record.skippedAt != null;
}

/**
 * Open setup by itself only for a new user: the desktop host (not a phone, not a browser, not a
 * paired remote), the project list has really loaded, it is empty, and setup was never finished
 * or skipped. Someone who already has projects is never interrupted.
 */
export function shouldAutoOpenOnboarding(input: {
  desktopHost: boolean;
  projectsLoaded: boolean;
  projectCount: number;
  record: OnboardingRecord;
}): boolean {
  return (
    input.desktopHost &&
    input.projectsLoaded &&
    input.projectCount === 0 &&
    !onboardingSettled(input.record)
  );
}

// ---------------------------------------------------------------------------
// Coding agents
// ---------------------------------------------------------------------------

export type OnboardingAgentId = 'claude' | 'codex' | 'agy';

export interface OnboardingAgentSpec {
  id: OnboardingAgentId;
  name: string;
  /** Short tag for lists and the preview sidebar. */
  short: string;
  mono: string;
  /** Token used to tint the logo tile (a CSS custom property). */
  tone: string;
  bin: string;
  install: string | null;
  installUrl: string | null;
  login: string;
}

export const ONBOARDING_AGENTS: readonly OnboardingAgentSpec[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    short: 'Claude Code',
    mono: 'C',
    tone: 'var(--ansi3)',
    bin: 'claude',
    install: 'npm install -g @anthropic-ai/claude-code',
    installUrl: null,
    login: 'claude',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    short: 'Codex',
    mono: 'O',
    tone: 'var(--ansi6)',
    bin: 'codex',
    install: 'npm install -g @openai/codex',
    installUrl: null,
    login: 'codex login',
  },
  {
    id: 'agy',
    name: 'Antigravity',
    short: 'Antigravity',
    mono: 'A',
    tone: 'var(--ansi4)',
    bin: 'agy',
    install: null,
    installUrl: ANTIGRAVITY_URL,
    login: 'agy',
  },
];

export function agentSpec(id: string): OnboardingAgentSpec | undefined {
  return ONBOARDING_AGENTS.find((a) => a.id === id);
}

export type AgentCardState = 'missing' | 'login' | 'ready';

/**
 * Installed: the CLI is on PATH (hosts that predate the probe: its home folder exists).
 * Signed out only when the probe says so; an unknown sign-in state does not block.
 */
export function agentCardState(facts: AgentSetupFacts | null | undefined): AgentCardState {
  if (!facts) return 'missing';
  const installed = facts.cli_path === undefined ? Boolean(facts.detected) : Boolean(facts.cli_path);
  if (!installed) return 'missing';
  if (facts.signed_in === false) return 'login';
  return 'ready';
}

export function readyAgentIds(status: SetupStatusPayload | null | undefined): OnboardingAgentId[] {
  return ONBOARDING_AGENTS.filter((a) => agentCardState(status?.agents?.[a.id]) === 'ready').map(
    (a) => a.id,
  );
}

/** Ready agents still without the dudu skill: what "Install skills & continue" installs. */
export function pendingSkillAgentIds(status: SetupStatusPayload | null | undefined): OnboardingAgentId[] {
  return readyAgentIds(status).filter((id) => !status?.agents?.[id]?.skill_present);
}

export interface RuntimeItem {
  key: 'python' | 'git' | 'hc';
  label: string;
  detail: string;
  ok: boolean;
}

export function runtimeItems(bootstrap: BootstrapInfo | null | undefined): RuntimeItem[] {
  const pythonOk = Boolean(bootstrap?.pythonPath) && Boolean(bootstrap?.pmlibAvailable);
  const gitOk =
    bootstrap?.gitAvailable !== false && Boolean(bootstrap?.gitPath || bootstrap?.gitAvailable);
  const hcOk = Boolean(bootstrap?.hcAvailable) && !bootstrap?.hcIncompatible;
  return [
    {
      key: 'python',
      label: `Python 3 · pmlib${bootstrap?.pmlibVersion ? ` ${bootstrap.pmlibVersion}` : ''}`,
      detail: bootstrap?.bundledPython ? 'bundled' : bootstrap?.pythonPath || '—',
      ok: pythonOk,
    },
    {
      key: 'git',
      label: `Git${bootstrap?.gitVersion ? ` ${bootstrap.gitVersion}` : ''}`,
      detail: bootstrap?.gitPath || '—',
      ok: gitOk,
    },
    {
      key: 'hc',
      label: 'hc terminal engine',
      detail: bootstrap?.bundledHc ? 'bundled' : bootstrap?.hcPath || '—',
      ok: hcOk,
    },
  ];
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/** Folders of projects dudu already has: excluded from the import list. */
export function existingProjectFolders(pms: readonly PmRecord[]): string[] {
  const out = new Set<string>();
  for (const pm of pms) {
    if (pm.machine) continue;
    if (typeof pm.repo === 'string' && pm.repo.trim()) out.add(pm.repo.trim());
    for (const f of pm.folders ?? []) {
      const p = (f as { path?: unknown })?.path;
      if (typeof p === 'string' && p.trim()) out.add(p.trim());
    }
  }
  return Array.from(out);
}

/** The agent that will run dudu for an imported project: the first ready source, else the first ready agent. */
export function pickProjectAgent(
  sources: readonly string[],
  ready: readonly string[],
): OnboardingAgentId {
  const fromSource = sources.find((s) => ready.includes(s));
  const chosen = fromSource ?? ready[0] ?? 'claude';
  return (agentSpec(chosen)?.id ?? 'claude') as OnboardingAgentId;
}

/** A project name not yet taken (dudu project names are unique). */
export function uniqueProjectName(base: string, taken: ReadonlySet<string>): string {
  const clean = base.trim() || 'project';
  const lower = new Set(Array.from(taken, (n) => n.toLowerCase()));
  if (!lower.has(clean.toLowerCase())) return clean;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${clean}-${i}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
  return `${clean}-${lower.size + 1}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "2 小时前 / 昨天 / 3 天前 / 2 周前" — elapsed time is computed by the caller's single clock read. */
export function formatLastActive(atMs: number | null | undefined, nowMs: number, lang: Lang | string): string {
  const l = normalizeLang(lang);
  if (atMs == null || !(atMs > 0)) return '';
  const d = Math.max(0, nowMs - atMs);
  if (d < 2 * MINUTE) return l === 'zh' ? '刚刚' : 'just now';
  if (d < HOUR) {
    const n = Math.floor(d / MINUTE);
    return l === 'zh' ? `${n} 分钟前` : `${n}m ago`;
  }
  if (d < DAY) {
    const n = Math.floor(d / HOUR);
    return l === 'zh' ? `${n} 小时前` : `${n}h ago`;
  }
  if (d < 2 * DAY) return l === 'zh' ? '昨天' : 'yesterday';
  if (d < 14 * DAY) {
    const n = Math.floor(d / DAY);
    return l === 'zh' ? `${n} 天前` : `${n}d ago`;
  }
  if (d < 60 * DAY) {
    const n = Math.floor(d / (7 * DAY));
    return l === 'zh' ? `${n} 周前` : `${n}w ago`;
  }
  const n = Math.floor(d / (30 * DAY));
  return l === 'zh' ? `${n} 个月前` : `${n}mo ago`;
}

/** Home-relative display of a path (`~/code/app`). */
export function tildePath(path: string, home?: string | null): string {
  const h = String(home ?? '').replace(/[\\/]+$/, '');
  if (h && (path === h || path.startsWith(`${h}/`) || path.startsWith(`${h}\\`))) {
    return `~${path.slice(h.length)}`;
  }
  return path;
}

export const DISCOVERY_PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// Phone: gateway reachability
// ---------------------------------------------------------------------------

export type BindChoice = 'lan' | 'ts' | 'loop' | 'all' | 'other';

export function isLoopbackHost(host: string | null | undefined): boolean {
  const h = String(host ?? '').trim().toLowerCase();
  return h === '' || h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.startsWith('127.');
}

export interface NetworkCandidates {
  lan: string | null;
  ts: string | null;
}

export function networkCandidates(status: GatewayStatusPayload | null | undefined): NetworkCandidates {
  let lan: string | null = null;
  let ts: string | null = null;
  for (const iface of status?.interfaces ?? []) {
    if (!iface?.ip || isLoopbackHost(iface.ip)) continue;
    if (iface.kind === 'tailscale') ts = ts ?? iface.ip;
    else if (iface.kind === 'lan') lan = lan ?? iface.ip;
  }
  return { lan, ts };
}

export function bindChoiceOf(status: GatewayStatusPayload | null | undefined): BindChoice {
  const host = String(status?.bindHost ?? '').trim();
  if (!status?.enabled || isLoopbackHost(host)) return 'loop';
  if (host === '0.0.0.0' || host === '::') return 'all';
  const c = networkCandidates(status);
  if (host === c.lan) return 'lan';
  if (host === c.ts) return 'ts';
  const iface = (status.interfaces ?? []).find((i) => i.ip === host);
  if (iface?.kind === 'tailscale') return 'ts';
  if (iface?.kind === 'lan') return 'lan';
  return 'other';
}

/** A phone can reach the gateway: it runs and listens beyond this machine (or has a Public Origin URL). */
export function phoneReachable(status: GatewayStatusPayload | null | undefined): boolean {
  if (!status?.enabled) return false;
  if (typeof status.publicOrigin === 'string' && status.publicOrigin.trim().length > 0) {
    return true;
  }
  return bindChoiceOf(status) !== 'loop';
}

/** The address a phone should use (for display): Public Origin URL if set, else the bound host, or a LAN/Tailscale one for 0.0.0.0. */
export function phoneAddress(status: GatewayStatusPayload | null | undefined): string {
  if (!status) return '';
  const origin = typeof status.publicOrigin === 'string' ? status.publicOrigin.trim().replace(/\/+$/, '') : '';
  if (origin) return origin;
  const port = status.port || 7341;
  const choice = bindChoiceOf(status);
  if (choice === 'all') {
    const c = networkCandidates(status);
    const host = c.lan ?? c.ts ?? status.bindHost;
    return `http://${host}:${port}`;
  }
  return `http://${status.bindHost || '127.0.0.1'}:${port}`;
}

export function formatCountdown(msLeft: number): string {
  const s = Math.max(0, Math.round(msLeft / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

/** Devices present now that were not when the pairing code was made. */
export function newlyPairedDevices<T extends { id: string }>(before: readonly string[], now: readonly T[]): T[] {
  const known = new Set(before);
  return now.filter((d) => !known.has(d.id));
}

// ---------------------------------------------------------------------------
// Strings
// ---------------------------------------------------------------------------

const EN: Record<string, StringEntry> = {
  skipSetup: 'Skip setup',
  closeSetup: 'Close',
  windowTitle: 'Welcome to dudu',
  step_welcome: 'Welcome',
  step_agents: 'Coding agents',
  step_project: 'First project',
  step_phone: 'Phone setup',
  sub_welcome: 'What dudu does for you',
  subAgents: (r: number) => (r === 3 ? 'All 3 ready' : `${r} of 3 ready`),
  subProjectAdded: (n: number) => `Added ${n}`,
  subProjectSkipped: 'Skipped',
  subProjectIdle: 'Import from agents or pick a folder',
  subPhonePaired: (push: boolean) => `Paired${push ? ' · alerts on' : ''}`,
  subPhoneLater: 'Later',
  subPhoneIdle: 'Install app · scan to pair',
  eyebrowStep: (n: number) => `Step ${n} of 4`,

  livePreview: 'Live preview',
  cap_welcome: 'What you’ll have when you’re done',
  cap_agents: 'Ready agents appear in the sidebar',
  cap_project: 'Imported projects show up in the sidebar and task flow, tagged with their source agent',
  cap_phone: 'Live phone status',
  cap_done: 'Your setup',

  back: 'Back',
  continue: 'Continue',
  skipForNow: 'Skip for now',
  installAndContinue: 'Install skills & continue',
  installingSkills: 'Installing skills…',
  movesOnWhenDone: 'Moves on as soon as it’s done',
  hintNeedAgent: 'At least one agent must be ready',
  hintChooseProject: 'Choose an option, or skip for now',
  hintWillImport: (n: number) => `Will import ${n} project(s)`,
  hintWillInstall: (n: number) => `Adds the dudu skill to ${n} agent${n > 1 ? 's' : ''}`,
  skipAndContinue: 'Skip & continue',
  finish: 'Finish',
  skipPhoneFinish: 'Skip phone & finish',
  importing: 'Importing projects…',

  welcomeEyebrow: 'Welcome to dudu',
  heroLine1: 'Run coding agents in parallel on your desk.',
  heroLine2: 'Review them from your phone.',
  heroLead:
    'dudu puts Claude Code, Codex and Antigravity in one workbench. dudu dispatches tasks, tracks progress and collects reviews — and when you step away, blockers and reviews reach your phone.',
  vp1Title: 'One workbench, many agents',
  vp1Desc: 'Each project gets its own task flow — Running, Review and Blocked at a glance.',
  vp2Title: 'dudu dispatches and reviews',
  vp2Desc: 'Describe the goal; dudu splits it, hands it to the right agent and brings it back for review.',
  vp3Title: 'Your phone, paired in one scan',
  vp3Desc: 'Pair iPhone or Android with one scan, over Wi-Fi or Tailscale.',
  getStarted: 'Get started',
  getStartedHint: 'About 3 minutes · everything can be changed later in Settings',

  agentsHeadNone: 'No coding agent is ready yet',
  agentsHeadAll: 'All set — every agent is ready',
  agentsHeadSome: (r: number) => `${r} agents ready`,
  agentsHeadOne: '1 agent ready',
  agentsSubNone: 'Install at least one to continue. Each card has copy-ready commands — click Re-check when done.',
  agentsSubSome: 'That’s enough to continue — add the others any time.',
  pillChecking: 'Checking',
  pillReady: 'Ready',
  pillLogin: 'Installed · signed out',
  pillMissing: 'Not installed',
  metaMissing: (bin: string) => `Not found on PATH: ${bin}`,
  metaSignedIn: 'signed in',
  readyToTake: 'Ready to take tasks',
  skillInstalled: 'dudu skill installed',
  skillInstalling: 'Installing dudu skill…',
  installingBtn: 'Installing',
  skillMissing: 'dudu skill missing',
  installSkill: 'Install skill',
  installInTerminal: 'Install in a terminal',
  downloadAntigravity: 'Download and install Antigravity',
  login_claude: 'First run opens a browser — sign in with your Claude plan or an API key',
  login_codex: 'Sign in with ChatGPT or an OpenAI API key',
  login_agy: 'Run it once in a terminal to sign in with Google',
  openTerminal: 'Open Terminal',
  recheck: 'Re-check',
  copy: 'Copy',
  copied: (text: string) => `Copied: ${text}`,
  copyFailed: 'Could not copy to clipboard',
  skillBarBusy: (n: number) => `Installing the dudu skill on ${n} agents in parallel…`,
  skillBarPending: (n: number) => `${n} ready agents don’t have the dudu skill yet`,
  installForAll: (n: number) => `Install for all ${n} ready agents`,
  runtimeLabel: 'Runtime: Python 3 · pmlib · Git · hc terminal engine',
  runtimeReady: 'bundled and ready',
  runtimeMissing: (n: number) => `${n} missing`,
  runtimeFix: 'Set up',
  runtimeNote: 'Only expands with a warning when something is missing.',
  toastSkillAll: 'dudu skill installed on every ready agent',
  toastSkillN: (n: number) => `dudu skill installed on ${n} agents`,
  toastSkillOne: (name: string) => `${name} · dudu skill installed`,
  toastDetected: (name: string) => `Detected ${name} · ready`,
  toastNotYet: (name: string) => `${name} is not ready yet`,
  skillFailed: (name: string, why: string) => `${name}: installing the dudu skill failed — ${why}`,
  statusFailed: (why: string) => `Couldn’t read the agents’ status: ${why}`,

  projHead: 'Add your first project',
  projLead: 'A project is a code repository. dudu dispatches agent tasks, opens branches and collects reviews inside it.',
  optDiscoverTitle: 'Import from your coding agents',
  optDiscoverDesc: 'Reads the recent projects of Claude Code, Codex and Antigravity — no blind disk scan. Tick the ones to import.',
  recommended: 'Recommended',
  optFolderTitle: 'Choose a folder…',
  optFolderDesc: 'Pick an existing repo, or an empty folder (dudu will git init it).',
  optSkipTitle: 'Skip — open an empty workbench',
  optSkipDesc: 'Add projects later from “Projects +” in the sidebar.',
  scanning: (names: string) => `Reading recent projects from ${names} …`,
  noHistoryTitle: 'No agent project history found yet',
  noHistoryDescNoAgent:
    'No coding agent is ready, so there are no recent projects to import. Add one with “Choose a folder…”, or set up an agent in step 2 first.',
  noHistoryDesc: 'Your ready agents have no recent projects that aren’t in dudu yet. Add one with “Choose a folder…”.',
  found: (n: number, names: string) => `Found ${n} recent projects in ${names} · most recent first`,
  selectAll: 'Select all',
  selectNone: 'Select none',
  refresh: 'Refresh',
  showMore: (n: number) => `Show ${n} more`,
  nonGit: 'Not Git',
  sourceFailed: (names: string) => `Couldn’t read ${names} — skipped`,
  noFolder: 'No folder chosen yet',
  browse: 'Browse…',
  change: 'Change',
  gitRepo: (branch: string) => (branch ? `Git repo · ${branch}` : 'Git repo'),
  gitInitDone: 'Empty folder · git init done',
  notGitFolder: 'Not a Git repo',
  skipBanner: 'No problem. The empty workbench shows a clear “New project” entry — no more small pop-ups.',
  importFailed: (name: string, why: string) => `Couldn’t add ${name}: ${why}`,

  phoneHead: 'Connect your phone',
  phoneLead: 'Track progress, get blocker alerts and approve reviews away from your desk.',
  pairedPill: (name: string) => `${name} · paired`,
  tab_install: '① Install app',
  tab_network: '② Network',
  tab_pair: '③ Scan to pair',
  tab_notify: '④ Alerts',
  installIntro: 'Install dudu on your phone first — just scan the code with the camera.',
  iosTitle: 'iOS · TestFlight public beta',
  androidTitle: 'Android · direct APK',
  ios1: 'Install **TestFlight** from the App Store (Apple’s beta app)',
  ios2: 'Scan or open the link and tap **Accept** to join the beta',
  ios3: 'Tap **Install**, then come back for step ②',
  and1: 'Scan to download **dudu.apk** in your browser',
  and2: 'Allow “Install unknown apps” when prompted',
  and3: 'Open dudu, then come back for step ②',
  copyLink: 'Copy link',
  installedNext: 'Installed — next',
  warnLoopTitle: 'The gateway only listens on 127.0.0.1 — your phone can’t reach it.',
  warnLoopBody:
    '127.0.0.1 means “this machine”. A phone that scans it would try to connect to itself. Pick Wi-Fi or Tailscale and dudu will rebind and restart the gateway in one click.',
  warnOffTitle: 'The phone gateway is off — your phone can’t reach it.',
  warnOffBody: 'Pick Wi-Fi or Tailscale and dudu will turn the gateway on and bind it in one click.',
  okBoundPre: 'Gateway bound to ',
  okBoundPost: ' — reachable from your phone.',
  switching: 'Rebinding and restarting the gateway…',
  optLanTitle: 'Same Wi-Fi (LAN)',
  optLanDesc: 'Phone and computer on the same Wi-Fi. Simplest; stops working when you leave.',
  optTsTitle: 'Tailscale',
  optTsDesc: 'Works anywhere — cellular, office networks. Phone and computer must be on the same tailnet.',
  optTsTag: 'Works away from home',
  optLoopTitle: 'This machine only',
  optLoopDesc: 'For reverse proxies / Cloudflare Tunnel only. Phones can’t connect directly.',
  optLoopTag: 'Phone can’t connect',
  notDetected: 'Not detected on this computer',
  advancedAll: 'Advanced: 0.0.0.0 listens on Wi-Fi and Tailscale at once — available under Settings → Gateway.',
  nextPair: 'Next: scan to pair',
  toastBound: (addr: string) => `Gateway now on ${addr}`,
  blockedWarn: 'The gateway is still bound to 127.0.0.1, so the QR code won’t work for a phone.',
  fixNetwork: 'Fix network',
  scanTitle: 'Scan with dudu on your phone',
  pair1: 'Open **dudu** on your phone and tap **Connect a computer**',
  pair2: 'Point it at this code (the system camera works too)',
  pair3: (name: string) => `Confirm the computer name **${name}** on the phone`,
  cantScan: 'Can’t scan? Enter manually',
  generateCode: 'Generate pairing code',
  newCode: 'New code',
  waitingScan: 'Waiting for your phone to scan…',
  expiresIn: (left: string) => `Expires in ${left}`,
  expired: 'Expired — generate a new code',
  pairedTitle: 'Paired',
  pairedVia: (name: string, addr: string) => `${name} · via ${addr}`,
  unpair: 'Unpair',
  nextAlerts: 'Next: turn on alerts',
  toastPaired: (name: string) => `${name} paired`,
  pairFirst: 'Pairing first (③) is recommended, but Bark / ntfy alerts also work on their own.',
  alertsTitle: 'Turn on alerts',
  alertsDesc: 'Know the moment an agent is blocked or waiting for review. Muted while you’re active at the computer.',
  channel: 'Channel',
  barkDesc: 'Recommended on iPhone — paste your Bark device URL',
  ntfyDesc: 'Android or self-hosted — subscribe to a topic',
  webhookDesc: 'Forward to Slack, WeCom, etc.',
  barkUrl: 'Bark device URL',
  barkSaved: 'Saved — paste a new URL to replace it',
  ntfyServer: 'ntfy server',
  ntfyTopic: 'Topic',
  webhookUrl: 'Webhook URL',
  webhookSaved: 'Saved — paste a new URL to replace it',
  whenLabel: 'Notify me when',
  ev_blocked: 'A task is blocked / needs a decision',
  ev_review: 'dudu asks / a review is ready',
  ev_reply: 'dudu replied to me',
  sendTest: 'Send test alert',
  testSent: 'Test alert sent to your phone',
  testFailed: (why: string) => `Test alert failed: ${why}`,
  saveFailed: (why: string) => `Couldn’t save: ${why}`,
  phoneFooter: 'Re-pair any time from “Phone” at the bottom of the sidebar or Settings → Gateway.',
  later: 'Set up later',

  allSet: 'You’re all set',
  changeLater: 'You can change any of this later in Settings.',
  rowAgents: 'Coding agents',
  rowProjects: 'Projects',
  rowPhone: 'Phone',
  agentsReady: (r: number) => `${r} of 3 ready`,
  noneYet: 'None yet',
  phonePaired: (name: string, push: boolean) => `${name} paired${push ? ' · alerts on' : ''}`,
  goFinish: 'Finish',
  openWorkbench: 'Open the workbench',

  pvProjects: 'Projects',
  pvAgents: 'Agents',
  pvNoProjects: 'No projects',
  pvNoAgents: 'No agents',
  pvPhone: 'Phone',
  pvOn: 'On',
  pvOff: 'Off',
  pvTasksAfter: 'Tasks appear after you add a project',
  pvFirstTask: 'Waiting for your first task',
  pvDemoTask1: 'Fix login retry',
  pvDemoTask2: 'Add API tests',
  pvDemoTask3: 'Migrate auth',
  pvTasks: 'Tasks',
  pvReview: 'Review',
  pvApprove: 'Approve',
  pvReject: 'Reject',
  pvConnect: 'Connect a computer',
  pvScanOnComputer: 'Scan the code on your computer',
  pvInstalled: 'dudu installed',
  pvWaitingApp: 'Waiting for dudu',
  pvNow: 'now',
  pvNotifReview: 'demo-app #13 ready for review',
  pvNotifReviewBody: 'Codex finished “Add API tests”',
  pvNotifBlocked: 'Needs your decision',
  pvNotifBlockedBody: 'api-server #4 is blocked',
  pvGateway: 'Gateway ',
  pvConnectedVia: 'Connected via ',
  phoneName: 'Phone',

  quickSetup: 'Quick setup',
  quickSetupDesc: 'Walk through coding agents, your first project and the phone again.',
};

const ZH: Record<string, StringEntry> = {
  skipSetup: '跳过引导',
  closeSetup: '关闭',
  windowTitle: '欢迎使用 dudu',
  step_welcome: '欢迎',
  step_agents: 'Coding Agents',
  step_project: '第一个项目',
  step_phone: '连接手机',
  sub_welcome: 'dudu 能为你做什么',
  subAgents: (r: number) => (r === 3 ? '3 个全部就绪' : `${r} / 3 就绪`),
  subProjectAdded: (n: number) => `已添加 ${n} 个`,
  subProjectSkipped: '已跳过',
  subProjectIdle: '从 Agents 导入或选文件夹',
  subPhonePaired: (push: boolean) => `已配对${push ? ' · 通知已开' : ''}`,
  subPhoneLater: '稍后再配',
  subPhoneIdle: '安装 App · 扫码配对',
  eyebrowStep: (n: number) => `第 ${n} 步 · 共 4 步`,

  livePreview: '实时预览',
  cap_welcome: '这是你设置完后的样子',
  cap_agents: '就绪的 Agent 会出现在侧栏',
  cap_project: '导入的项目会出现在侧栏和任务流，并标出来源 Agent',
  cap_phone: '手机端实时状态',
  cap_done: '设置结果',

  back: '上一步',
  continue: '继续',
  skipForNow: '先跳过，稍后再装',
  installAndContinue: '安装技能并继续',
  installingSkills: '正在安装技能…',
  movesOnWhenDone: '装好后自动进入下一步',
  hintNeedAgent: '至少需要 1 个就绪的 Agent',
  hintChooseProject: '选一种方式，或先跳过',
  hintWillImport: (n: number) => `将导入 ${n} 个项目`,
  hintWillInstall: (n: number) => `将为 ${n} 个 Agent 安装 dudu 技能`,
  skipAndContinue: '跳过并继续',
  finish: '完成设置',
  skipPhoneFinish: '跳过手机，完成',
  importing: '正在导入项目…',

  welcomeEyebrow: '欢迎使用 dudu',
  heroLine1: '多个 Coding Agent 桌面并行，',
  heroLine2: '手机上随时验收。',
  heroLead:
    'dudu 把 Claude Code、Codex、Antigravity 放进同一个工作台：dudu 帮你派活、跟进度、收验收；离开电脑时，阻塞和待验收会推到手机上。',
  vp1Title: '一个工作台管多个 Agent',
  vp1Desc: '每个项目一条任务流，Running / Review / Blocked 一眼看清。',
  vp2Title: 'dudu 帮你派活和验收',
  vp2Desc: '说一句需求，dudu 拆任务、派给合适的 Agent，做完交给你验收。',
  vp3Title: '手机随身，扫码即连',
  vp3Desc: 'iPhone / Android 扫码配对，局域网或 Tailscale 都能连。',
  getStarted: '开始设置',
  getStartedHint: '约 3 分钟 · 每一步都能稍后在设置里改',

  agentsHeadNone: '还没有可用的 Coding Agent',
  agentsHeadAll: '全部就绪，开干吧',
  agentsHeadSome: (r: number) => `${r} 个 Agent 已就绪`,
  agentsHeadOne: '1 个 Agent 已就绪',
  agentsSubNone: '至少装好一个就能继续。下面每张卡都给了复制即用的命令，装完点「重新检测」。',
  agentsSubSome: '够用了，可以继续；没装的随时回来补。',
  pillChecking: '检测中',
  pillReady: '就绪',
  pillLogin: '已安装 · 未登录',
  pillMissing: '未安装',
  metaMissing: (bin: string) => `未在 PATH 中找到 ${bin}`,
  metaSignedIn: '已登录',
  readyToTake: '可以接任务',
  skillInstalled: 'dudu 技能已安装',
  skillInstalling: '正在安装 dudu 技能…',
  installingBtn: '安装中',
  skillMissing: '还差 dudu 技能',
  installSkill: '安装技能',
  installInTerminal: '在终端安装',
  downloadAntigravity: '下载并安装 Antigravity',
  login_claude: '首次运行会打开浏览器，用 Claude 订阅或 API Key 登录',
  login_codex: '用 ChatGPT 账号或 OpenAI API Key 登录',
  login_agy: '安装后在终端运行一次，完成 Google 账号登录',
  openTerminal: '打开终端',
  recheck: '重新检测',
  copy: '复制',
  copied: (text: string) => `已复制：${text}`,
  copyFailed: '复制到剪贴板失败',
  skillBarBusy: (n: number) => `正在为 ${n} 个 Agent 并行安装 dudu 技能…`,
  skillBarPending: (n: number) => `有 ${n} 个已就绪 Agent 尚未安装 dudu 技能`,
  installForAll: () => '一键全部安装',
  runtimeLabel: '运行环境：Python 3 · pmlib · Git · hc 终端引擎',
  runtimeReady: '均已内置就绪',
  runtimeMissing: (n: number) => `缺少 ${n} 项`,
  runtimeFix: '一键配置',
  runtimeNote: '只有缺失时才展开报警。',
  toastSkillAll: 'dudu 技能已全部安装',
  toastSkillN: (n: number) => `已为 ${n} 个 Agent 安装 dudu 技能`,
  toastSkillOne: (name: string) => `${name} · 已安装 dudu 技能`,
  toastDetected: (name: string) => `检测到 ${name} · 已就绪`,
  toastNotYet: (name: string) => `${name} 还没有就绪`,
  skillFailed: (name: string, why: string) => `${name} 安装 dudu 技能失败：${why}`,
  statusFailed: (why: string) => `读取 Agent 状态失败：${why}`,

  projHead: '把第一个项目交给 dudu',
  projLead: '项目就是一个代码仓库。dudu 会在里面给 Agent 派任务、开分支、收验收。',
  optDiscoverTitle: '从已安装的 Agents 导入项目',
  optDiscoverDesc: '直接读取 Claude Code、Codex、Antigravity 最近用过的项目记录，不盲扫磁盘；勾选即可批量导入。',
  recommended: '推荐',
  optFolderTitle: '选择文件夹…',
  optFolderDesc: '指定一个已有仓库，或一个空文件夹（会帮你 git init）。',
  optSkipTitle: '先跳过，进入空工作台',
  optSkipDesc: '之后在侧栏「Projects +」随时添加。',
  scanning: (names: string) => `正在读取 ${names} 的最近项目记录…`,
  noHistoryTitle: '暂未检测到 Agent 项目记录',
  noHistoryDescNoAgent:
    '还没有就绪的 Coding Agent，也就没有可导入的最近项目。先用「选择文件夹…」添加一个，或回第 2 步装好 Agent 后再来。',
  noHistoryDesc: '就绪的 Agent 里没有尚未加入 dudu 的最近项目。先用「选择文件夹…」添加一个。',
  found: (n: number, names: string) => `从 ${names} 找到 ${n} 个最近项目 · 按最近活跃排序`,
  selectAll: '全选',
  selectNone: '全不选',
  refresh: '重新读取',
  showMore: (n: number) => `显示更多（还有 ${n} 个）`,
  nonGit: '非 Git',
  sourceFailed: (names: string) => `${names} 读取失败，已跳过`,
  noFolder: '还没选择文件夹',
  browse: '浏览…',
  change: '更换',
  gitRepo: (branch: string) => (branch ? `Git 仓库 · ${branch}` : 'Git 仓库'),
  gitInitDone: '空文件夹 · 已 git init',
  notGitFolder: '非 Git 仓库',
  skipBanner: '没问题。空工作台会显示一个大的「新建项目」入口，不会再弹小窗打扰你。',
  importFailed: (name: string, why: string) => `添加 ${name} 失败：${why}`,

  phoneHead: '把手机连上 dudu',
  phoneLead: '离开电脑也能看进度、收阻塞提醒、一键验收。',
  pairedPill: (name: string) => `${name} · 已配对`,
  tab_install: '① 安装 App',
  tab_network: '② 选择网络',
  tab_pair: '③ 扫码配对',
  tab_notify: '④ 通知推送',
  installIntro: '先在手机上装好 dudu。用手机相机扫右侧二维码即可。',
  iosTitle: 'iOS · TestFlight 公测',
  androidTitle: 'Android · APK 直装',
  ios1: '在 App Store 安装 **TestFlight**（Apple 官方测试工具）',
  ios2: '扫码或打开链接，点 **接受** 加入 dudu 公测',
  ios3: '点 **安装**，装完回到这里继续 ②',
  and1: '扫码在浏览器下载 **dudu.apk**',
  and2: '按提示允许「安装未知来源应用」',
  and3: '打开 dudu，回到这里继续 ②',
  copyLink: '复制链接',
  installedNext: '已装好，下一步',
  warnLoopTitle: '当前网关只监听 127.0.0.1，手机连不上。',
  warnLoopBody:
    '127.0.0.1 是「本机自己」。手机扫到这个地址只会去连手机自己。请选局域网或 Tailscale，dudu 会一键切换绑定地址并重启网关。',
  warnOffTitle: '手机网关还没开启，手机连不上。',
  warnOffBody: '请选局域网或 Tailscale，dudu 会一键开启网关并切换绑定地址。',
  okBoundPre: '网关已绑定到 ',
  okBoundPost: '，手机可以连接。',
  switching: '正在切换绑定地址并重启网关…',
  optLanTitle: '局域网 Wi-Fi',
  optLanDesc: '手机和电脑连同一个 Wi-Fi 时用。最简单，出门就断。',
  optTsTitle: 'Tailscale',
  optTsDesc: '在哪都能连（4G/5G、公司网络）。需要手机和电脑都登录同一个 Tailscale 账号。',
  optTsTag: '出门也能用',
  optLoopTitle: '仅本机',
  optLoopDesc: '只给反向代理 / Cloudflare Tunnel 用，手机直连不可用。',
  optLoopTag: '手机连不上',
  notDetected: '这台电脑上未检测到',
  advancedAll: '高级：0.0.0.0 同时监听局域网与 Tailscale，在「设置 → 网关」里可选。',
  nextPair: '下一步：扫码配对',
  toastBound: (addr: string) => `网关已切换到 ${addr}`,
  blockedWarn: '网关还绑在 127.0.0.1，二维码对手机无效。',
  fixNetwork: '去切换网络',
  scanTitle: '用手机上的 dudu 扫码',
  pair1: '打开手机上的 **dudu**，点 **连接电脑**',
  pair2: '对准左侧二维码（或用系统相机扫）',
  pair3: (name: string) => `手机上确认电脑名称 **${name}**`,
  cantScan: '扫不了？在手机上手动输入',
  generateCode: '生成配对码',
  newCode: '换一个码',
  waitingScan: '等待手机扫码…',
  expiresIn: (left: string) => `有效期 ${left}`,
  expired: '已过期，请换一个码',
  pairedTitle: '配对成功',
  pairedVia: (name: string, addr: string) => `${name} · 通过 ${addr}`,
  unpair: '取消配对',
  nextAlerts: '下一步：开启通知',
  toastPaired: (name: string) => `${name} 已配对`,
  pairFirst: '建议先完成 ③ 配对；不配对也能用 Bark / ntfy 单独收通知。',
  alertsTitle: '开启通知推送',
  alertsDesc: 'Agent 卡住、等你验收时，手机第一时间知道。电脑前活跃时自动静音。',
  channel: '推送通道',
  barkDesc: 'iPhone 推荐，装 Bark App 粘贴设备链接',
  ntfyDesc: 'Android / 自建均可，订阅一个主题',
  webhookDesc: '转发到企业微信、Slack 等',
  barkUrl: 'Bark 设备链接',
  barkSaved: '已保存 · 粘贴新链接可替换',
  ntfyServer: 'ntfy 服务器',
  ntfyTopic: '主题',
  webhookUrl: 'Webhook 地址',
  webhookSaved: '已保存 · 粘贴新地址可替换',
  whenLabel: '什么时候提醒我',
  ev_blocked: '任务阻塞 / 需要决定',
  ev_review: 'dudu 发起对话 / 待验收',
  ev_reply: 'dudu 回复了我',
  sendTest: '发送测试通知',
  testSent: '测试通知已发送到手机',
  testFailed: (why: string) => `测试通知发送失败：${why}`,
  saveFailed: (why: string) => `保存失败：${why}`,
  phoneFooter: '之后在侧栏底部「手机」或 设置 → 网关 里随时重新配对。',
  later: '稍后再配',

  allSet: '一切就绪',
  changeLater: '随时可以在 设置 里调整这些选项。',
  rowAgents: 'Coding Agents',
  rowProjects: '项目',
  rowPhone: '手机',
  agentsReady: (r: number) => `${r} / 3 就绪`,
  noneYet: '暂未添加',
  phonePaired: (name: string, push: boolean) => `${name} 已配对${push ? ' · 通知已开' : ''}`,
  goFinish: '去完成',
  openWorkbench: '进入工作台',

  pvProjects: 'Projects',
  pvAgents: 'Agents',
  pvNoProjects: '暂无项目',
  pvNoAgents: '暂无 Agent',
  pvPhone: '手机',
  pvOn: '已连',
  pvOff: '未连',
  pvTasksAfter: '添加项目后显示任务流',
  pvFirstTask: '等你下达第一个任务',
  pvDemoTask1: '修复登录重试',
  pvDemoTask2: '补充接口测试',
  pvDemoTask3: '迁移到新鉴权',
  pvTasks: '任务',
  pvReview: '待验收',
  pvApprove: '验收通过',
  pvReject: '打回',
  pvConnect: '连接电脑',
  pvScanOnComputer: '扫描电脑上的二维码',
  pvInstalled: '已安装 dudu',
  pvWaitingApp: '等待安装 dudu',
  pvNow: '现在',
  pvNotifReview: 'demo-app #13 待验收',
  pvNotifReviewBody: 'Codex 完成了「补充接口测试」',
  pvNotifBlocked: '需要你决定',
  pvNotifBlockedBody: 'api-server #4 被阻塞',
  pvGateway: '网关地址 ',
  pvConnectedVia: '已连接 · 通过 ',
  phoneName: '手机',

  quickSetup: '快速设置',
  quickSetupDesc: '重新走一遍 Coding Agents、第一个项目和手机连接。',
};

export const ONBOARDING_STRINGS: Record<Lang, Record<string, StringEntry>> = { en: EN, zh: ZH };

/** Onboarding string lookup; falls back to English, then to the key. */
export function ot(lang: Lang | string | null | undefined, key: string, ...args: unknown[]): string {
  const l = normalizeLang(lang);
  const entry = ONBOARDING_STRINGS[l][key] ?? ONBOARDING_STRINGS.en[key];
  if (typeof entry === 'function') return entry(...args);
  return entry ?? key;
}

/** Split "a **b** c" into text and bold runs (the only markup the strings use). */
export function boldRuns(text: string): Array<{ text: string; bold: boolean }> {
  const out: Array<{ text: string; bold: boolean }> = [];
  const parts = text.split('**');
  parts.forEach((part, i) => {
    if (part) out.push({ text: part, bold: i % 2 === 1 });
  });
  return out;
}
