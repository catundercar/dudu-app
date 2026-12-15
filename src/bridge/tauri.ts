import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { clampAppZoom, type AppZoomAction } from '../domain/appZoom';
import { normalizeGatewayStatusPayload } from './gatewayStatus';
import {
  addOrUpdateRemoteHost,
  checkGatewayHealth,
  consumeWebPairParamsFromLocation,
  defaultDeviceName,
  emptyTokenAnalytics,
  getActiveHostEpoch,
  getActiveHostId,
  getActiveRemoteHost,
  remoteHcMachineCall,
  remoteHcMachineList,
  remoteHcMachineTest,
  getConnectionStatus,
  getWebGatewayOriginFallback,
  isAndroidPlatform,
  isIosOrMobilePlatform,
  isRemoteModeActive,
  listRemoteHosts,
  normalizeGatewayUrl,
  normalizeHcTerminalTarget,
  onActiveHostChange,
  onConnectionStatusChange,
  pairWithGateway,
  parseDuduDeepLink,
  readBrowserFileAsBase64,
  remoteAppBootstrap,
  remoteHcAttachRemoteSpace,
  remoteHcAnswerQuestion,
  remoteHcCloseWorkbenchShell,
  remoteHcInterrupt,
  remoteHcKeys,
  remoteHcLabel,
  remoteHcRead,
  remoteHcSend,
  remoteHcSpawnWorkbenchShell,
  remoteHcTerminals,
  remoteHcVerifyWorkbenchShell,
  remoteOnHcEvent,
  remoteOnLedgerChanged,
  remoteOnWorkbenchEvent,
  remoteOpenWorkbenchPty,
  remotePmApprovalDecide,
  remotePmApprovalGet,
  remotePmExec,
  remotePmHelperSession,
  remotePmProjectQuery,
  remotePmQuickQuery,
  remotePmRemoteStates,
  remotePmSetupRun,
  remotePmSetupStatus,
  remotePmState,
  remotePmStopTurn,
  remotePmTokens,
  remoteTokenQuery,
  remoteReadLocalFileBase64,
  remoteListDirs,
  remoteListDirEntries,
  remoteRepoFiles,
  remoteUploadBrowserFile,
  remoteWorkbenchCaptureFrame,
  remoteWorkbenchListSessions,
  remoteWorkbenchSaveAnnotationImage,
  removeRemoteHost,
  revokeRemoteHostToken,
  setActiveHostId,
  unpairAndRemoveRemoteHost,
  updateRemoteHost,
  validateAndNormalizeGatewayUrl,
  type GatewayUrlValidationErrorCode,
  type GatewayUrlValidationResult,
  type RemoteHostRevokeResult,
  type UpdateRemoteHostPatch,
  type UploadBrowserFileOptions,
} from './remote';
import type {
  ApprovalDecideRequest,
  ApprovalDecideResponse,
  ApprovalGetRequest,
  ApprovalGetResponse,
  AttachRemoteSpaceInput,
  AttachRemoteSpaceResult,
  BootstrapInfo,
  DirEntriesListing,
  DirectoryListing,
  CommandResult,
  DependencyInstallResult,
  GatewayConfigureInput,
  GatewayStatusPayload,
  HcAnswerQuestionRequest,
  HcAnswerQuestionResult,
  HcListPayload,
  HcReadResult,
  HcTerminal,
  HelperSessionQuery,
  HelperSessionResponse,
  LedgerChangedEvent,
  LocalFileBase64,
  OpenWorkbenchPtyOptions,
  PairCodeInfo,
  PmStatePayload,
  PmStopRequest,
  PushConfig,
  PushConfigSaveInput,
  PushSecretFieldUpdate,
  SaveAnnotationImageInput,
  SetupStatusPayload,
  DiscoverAgentProjectsResult,
  PreparedProjectFolder,
  SpawnWorkbenchShellInput,
  StagedAttachment,
  TokenAnalyticsPayload,
  TokenQueryResult,
  TrayNavigateEvent,
  TrayOpenSettingsEvent,
  TrayWaitingItem,
  WorkbenchConsoleEntry,
  WorkbenchEventPayload,
  WorkbenchFramePayload,
  WorkbenchLeaseState,
  WorkbenchMirrorSession,
  WorkbenchNativeCapabilities,
  WorkbenchNativeSyncArgs,
  WorkbenchNativeSyncResult,
  WorkbenchPtyConnection,
  HcMachineAddInput,
  HcMachineOutcome,
  HcMachineTestResult,
} from './types';

export type {
  GatewayUrlValidationErrorCode,
  GatewayUrlValidationResult,
  RemoteHostRevokeResult,
  UpdateRemoteHostPatch,
  UploadBrowserFileOptions,
} from './remote';
export {
  addOrUpdateRemoteHost,
  checkGatewayHealth,
  consumeWebPairParamsFromLocation,
  defaultDeviceName,
  getActiveHostEpoch,
  getActiveHostId,
  getActiveRemoteHost,
  getConnectionStatus,
  getWebGatewayOriginFallback,
  isAndroidPlatform,
  isIosOrMobilePlatform,
  isRemoteModeActive,
  listRemoteHosts,
  normalizeGatewayUrl,
  normalizeHcTerminalTarget,
  onActiveHostChange,
  onConnectionStatusChange,
  pairWithGateway,
  parseDuduDeepLink,
  removeRemoteHost,
  revokeRemoteHostToken,
  setActiveHostId,
  unpairAndRemoveRemoteHost,
  updateRemoteHost,
  validateAndNormalizeGatewayUrl,
};

export interface HcStreamEventPayload {
  method: 'snapshot' | 'event' | 'missed' | string;
  params?: {
    seq?: number;
    terminals?: HcTerminal[];
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface HcSendOptions {
  force?: boolean;
  wait?: boolean;
}

export interface OpenExternalTerminalOptions {
  terminal?: string | null;
  cwd?: string | null;
  appName?: string | null;
  /** Run `hc machine login <name>` instead: the machine asks for a password or code. */
  machineLogin?: string | null;
}

export interface PmExecOptions {
  machine?: string | null;
  cwd?: string | null;
}

export interface PmSetupRunOptions {
  agents?: string[];
  uninstall?: boolean;
}

export interface PickFilesOptions {
  multiple?: boolean;
  extensions?: string[];
  defaultPath?: string;
}

export interface SendNotificationOptions {
  project?: string | null;
  threadId?: string | null;
}

export interface HcPutResult {
  path: string;
  bytes?: number;
  [key: string]: unknown;
}

export interface GatewayTestPushResult {
  ok: boolean;
  message: string;
}

const NOOP_UNLISTEN: UnlistenFn = () => {};

/**
 * Returns true when running inside the Tauri v2 WebView runtime.
 * Safe in SSR, Vitest/jsdom unit tests, and standalone Vite browser previews.
 */
export function isTauri(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const win = window as unknown as Record<string, unknown>;
  return Boolean(win.__TAURI_INTERNALS__ || win.__TAURI__);
}

/**
 * Returns true when native desktop webview zoom is supported (Tauri desktop only;
 * mobile WebViews and standalone browsers degrade safely to platform/browser zoom).
 */
export function isDesktopAppZoomSupported(): boolean {
  return tauriBridge.isTauri() && !tauriBridge.isIosOrMobilePlatform();
}

/**
 * Sets the native desktop main WebView zoom factor via Tauri `WebviewWindow::set_zoom`.
 * Applies to the local desktop window regardless of local vs remote host mode.
 * Safely degrades to a no-op on mobile and standalone browsers.
 */
export async function appSetZoom(zoom: number): Promise<number> {
  const clamped = clampAppZoom(zoom);
  if (!tauriBridge.isDesktopAppZoomSupported()) {
    return clamped;
  }
  return invoke<number>('app_set_zoom', { zoom: clamped });
}

export async function onAppZoomAction(
  handler: (action: AppZoomAction) => void,
): Promise<UnlistenFn> {
  if (!tauriBridge.isDesktopAppZoomSupported()) {
    return NOOP_UNLISTEN;
  }
  return listen<string>('app://zoom-action', (event) => {
    const action = event.payload;
    if (action === 'in' || action === 'out' || action === 'reset') {
      handler(action);
    }
  });
}

// ---------------------------------------------------------------------------
// Bootstrap & pmlib commands (Dual-Mode: Local Tauri IPC vs Remote Gateway)
// ---------------------------------------------------------------------------

export async function appBootstrap(): Promise<BootstrapInfo> {
  if (isRemoteModeActive()) {
    return remoteAppBootstrap();
  }
  if (!isTauri()) {
    return {
      platform: 'browser',
      homeDir: '~',
      ledgerHome: '~/.dudu',
      hcAvailable: false,
      hcPath: null,
      hcVersion: null,
      pythonPath: null,
      pmlibAvailable: false,
      pmlibVersion: null,
    };
  }
  return invoke<BootstrapInfo>('app_bootstrap');
}

export async function installDependency(
  component: 'python' | 'git' | 'hc',
): Promise<DependencyInstallResult> {
  if (isRemoteModeActive() || !isTauri()) {
    return {
      ok: false,
      component,
      message: 'Local dependency installer is only available in desktop host mode.',
      needsRestartOrRecheck: false,
      bootstrap: null,
    };
  }
  return invoke<DependencyInstallResult>('install_dependency', { component });
}

export async function pmState(): Promise<PmStatePayload> {
  if (isRemoteModeActive()) {
    return remotePmState();
  }
  if (!isTauri()) {
    return {
      home: '~/.dudu',
      lang: 'zh',
      server_now_ms: Date.now(),
      pms: [],
      tasks: [],
      events: [],
      counts: { projects: 0, active: 0, waiting: 0, running: 0, review: 0, blocked: 0 },
    };
  }
  return invoke<PmStatePayload>('pm_state');
}

export async function pmTokens(
  scope?: string | null,
  force?: boolean,
  machine?: string | null,
): Promise<TokenAnalyticsPayload> {
  if (isRemoteModeActive()) {
    return remotePmTokens(scope, force, machine);
  }
  if (!isTauri()) {
    return emptyTokenAnalytics(scope);
  }
  return invoke<TokenAnalyticsPayload>('pm_tokens', {
    scope: scope ?? null,
    force: force ?? null,
    machine: machine ?? null,
  });
}

export async function pmTokensWithStatus(
  scope?: string | null,
  force?: boolean,
  machine?: string | null,
): Promise<TokenQueryResult> {
  if (isRemoteModeActive()) return remoteTokenQuery(scope, force, machine, true);
  if (!isTauri()) return { payload: emptyTokenAnalytics(scope), degraded_machines: [] };
  return invoke<TokenQueryResult>('pm_tokens_with_status', {
    scope: scope ?? null,
    force: force ?? null,
    machine: machine ?? null,
  });
}

export async function pmProjectQuery<T = unknown>(
  subcommand: string,
  args: string[] = [],
  machine?: string | null,
): Promise<T> {
  if (isRemoteModeActive()) {
    return remotePmProjectQuery<T>(subcommand, args, machine);
  }
  if (!isTauri()) {
    return {} as T;
  }
  return invoke<T>('pm_project_query', {
    subcommand,
    args,
    machine: machine ?? null,
  });
}

export async function pmQuickQuery<T = unknown>(
  subcommand: string,
  args: string[] = [],
  machine?: string | null,
): Promise<T> {
  if (isRemoteModeActive()) {
    return remotePmQuickQuery<T>(subcommand, args, machine);
  }
  if (!isTauri()) {
    return {} as T;
  }
  return invoke<T>('pm_quick_query', {
    subcommand,
    args,
    machine: machine ?? null,
  });
}

export async function pmHelperSession(
  query: HelperSessionQuery,
): Promise<HelperSessionResponse> {
  if (isRemoteModeActive()) {
    return remotePmHelperSession(query);
  }
  if (!isTauri()) {
    return {
      found: false,
      reason: 'not_tauri',
      items: [],
      from: 0,
      earlier: false,
    };
  }
  const res = await invoke<Partial<HelperSessionResponse>>('pm_helper_session', {
    query: {
      name: query.name,
      owner: query.owner ?? null,
      project: query.project ?? null,
      kind: query.kind ?? null,
      cwd: query.cwd ?? null,
      result: query.result ?? null,
      started: query.started ?? null,
      startedTs: query.startedTs ?? null,
      session: query.session ?? null,
      before: query.before ?? null,
      limit: query.limit ?? 80,
      machine: query.machine ?? null,
    },
  });
  return {
    found: Boolean(res?.found),
    reason: res?.reason,
    detail: res?.detail,
    kind: res?.kind,
    id: res?.id,
    started: res?.started,
    ended: res?.ended,
    items: Array.isArray(res?.items) ? res.items : [],
    from: Math.max(0, Number(res?.from) || 0),
    offset: typeof res?.offset === 'number' ? res.offset : undefined,
    earlier: Boolean(res?.earlier),
    more: res?.more,
    reset: res?.reset,
    context: typeof res?.context === 'number' ? res.context : undefined,
  };
}

export async function pmApprovalGet(
  req: ApprovalGetRequest,
): Promise<ApprovalGetResponse> {
  if (isRemoteModeActive()) {
    return remotePmApprovalGet(req);
  }
  if (!isTauri()) {
    return {
      ok: false,
      found: false,
      can_decide: false,
      error_key: 'not_tauri',
    };
  }
  return invoke<ApprovalGetResponse>('pm_approval_get', {
    req: {
      project: req.project,
      approvalId: req.approvalId,
      machine: req.machine ?? null,
    },
  });
}

export async function pmApprovalDecide(
  req: ApprovalDecideRequest,
): Promise<ApprovalDecideResponse> {
  if (isRemoteModeActive()) {
    return remotePmApprovalDecide(req);
  }
  if (!isTauri()) {
    return {
      ok: false,
      changed: false,
      error_key: 'not_tauri',
      message: 'Approval decisions require the desktop app or a paired mobile device.',
    };
  }
  return invoke<ApprovalDecideResponse>('pm_approval_decide', {
    req: {
      project: req.project,
      approvalId: req.approvalId,
      decision: req.decision,
      expectFingerprint: req.expectFingerprint,
      note: req.note ?? null,
      machine: req.machine ?? null,
    },
  });
}

export async function pmExec(
  args: string[],
  optionsOrMachine?: PmExecOptions | string | null,
  cwd?: string | null,
): Promise<CommandResult> {
  const resolved: PmExecOptions =
    typeof optionsOrMachine === 'string' || optionsOrMachine == null
      ? { machine: optionsOrMachine ?? null, cwd: cwd ?? null }
      : optionsOrMachine;

  if (isRemoteModeActive()) {
    return remotePmExec(args, resolved.machine ?? null, resolved.cwd ?? null);
  }
  if (!isTauri()) {
    return { code: 127, stdout: '', stderr: 'Tauri runtime is not active' };
  }

  return invoke<CommandResult>('pm_exec', {
    args,
    machine: resolved.machine ?? null,
    cwd: resolved.cwd ?? null,
  });
}

export async function pmSetupStatus(): Promise<SetupStatusPayload> {
  if (isRemoteModeActive()) {
    return remotePmSetupStatus();
  }
  if (!isTauri()) {
    return {
      agents: {},
      bundled: null,
      summary: { detected: [], installed: [], ready: [], outdated: [] },
    };
  }
  return invoke<SetupStatusPayload>('pm_setup_status');
}

export async function pmSetupRun(
  optionsOrAgents?: PmSetupRunOptions | string[] | null,
  uninstall?: boolean,
): Promise<CommandResult> {
  const resolved: PmSetupRunOptions = Array.isArray(optionsOrAgents)
    ? { agents: optionsOrAgents, uninstall }
    : optionsOrAgents ?? { uninstall };

  if (isRemoteModeActive()) {
    return remotePmSetupRun(resolved.agents ?? null, resolved.uninstall ?? false);
  }
  if (!isTauri()) {
    return { code: 127, stdout: '', stderr: 'Tauri runtime is not active' };
  }

  return invoke<CommandResult>('pm_setup_run', {
    agents: resolved.agents ?? null,
    uninstall: resolved.uninstall ?? false,
  });
}

/** Read-only: projects recently opened in the given agents (all three when omitted). */
export async function discoverAgentProjects(
  agents?: string[] | null,
  exclude?: string[] | null,
): Promise<DiscoverAgentProjectsResult> {
  if (isRemoteModeActive() || !isTauri()) {
    return { projects: [], warnings: [] };
  }
  return invoke<DiscoverAgentProjectsResult>('discover_agent_projects', {
    agents: agents ?? null,
    exclude: exclude ?? null,
  });
}

/** Inspect a folder chosen in setup; `git init` it when it is empty and `initIfEmpty` is set. */
export async function prepareProjectFolder(
  path: string,
  initIfEmpty = false,
): Promise<PreparedProjectFolder> {
  if (isRemoteModeActive() || !isTauri()) {
    const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
    return { path, name, git: false, branch: null, empty: false, initialized: false };
  }
  return invoke<PreparedProjectFolder>('onboarding_prepare_folder', { path, initIfEmpty });
}

// ---------------------------------------------------------------------------
// herdr-core (hc) terminal & remote machine commands
// ---------------------------------------------------------------------------

export async function hcTerminals(all = false): Promise<HcListPayload> {
  if (isRemoteModeActive()) {
    return remoteHcTerminals(all);
  }
  if (!isTauri()) {
    return { terminals: [], machines: [], hidden_finished: 0 };
  }
  return invoke<HcListPayload>('hc_terminals', { all });
}

export async function hcRead(terminal: string, lines?: number): Promise<HcReadResult> {
  const normalized = normalizeHcTerminalTarget(terminal);
  if (!normalized) {
    throw new Error('hc_read requires a non-empty terminal address');
  }
  if (isRemoteModeActive()) {
    return remoteHcRead(normalized, lines);
  }
  if (!isTauri()) {
    return { text: '', complete: true, how: 'screen', why: null };
  }
  return invoke<HcReadResult>('hc_read', {
    terminal: normalized,
    lines: lines ?? null,
  });
}

export async function hcSend(
  terminal: string,
  text: string,
  optionsOrForce?: HcSendOptions | boolean,
  wait?: boolean,
): Promise<CommandResult> {
  const resolved: HcSendOptions =
    typeof optionsOrForce === 'object' && optionsOrForce !== null
      ? optionsOrForce
      : { force: Boolean(optionsOrForce), wait: Boolean(wait) };

  if (isRemoteModeActive()) {
    return remoteHcSend(terminal, text, resolved.force ?? false, resolved.wait ?? false);
  }
  if (!isTauri()) {
    return { code: 127, stdout: '', stderr: 'Tauri runtime is not active' };
  }

  return invoke<CommandResult>('hc_send', {
    terminal,
    text,
    force: resolved.force ?? false,
    wait: resolved.wait ?? false,
  });
}

export async function hcKeys(terminal: string, keys: string[]): Promise<CommandResult> {
  if (isRemoteModeActive()) {
    return remoteHcKeys(terminal, keys);
  }
  if (!isTauri()) {
    return { code: 127, stdout: '', stderr: 'Tauri runtime is not active' };
  }
  return invoke<CommandResult>('hc_keys', { terminal, keys });
}

export async function hcAnswerQuestion(
  request: HcAnswerQuestionRequest,
): Promise<HcAnswerQuestionResult> {
  if (isRemoteModeActive()) {
    return remoteHcAnswerQuestion(request);
  }
  if (!isTauri()) {
    throw new Error('Tauri runtime is not active');
  }
  return invoke<HcAnswerQuestionResult>('hc_answer_question', { request });
}

export async function pmStopTurn(request: PmStopRequest): Promise<void> {
  if (isRemoteModeActive()) return remotePmStopTurn(request);
  if (!isTauri()) throw new Error('Tauri runtime is not active');
  return invoke('pm_stop_turn', { request });
}

export async function hcInterrupt(terminal: string): Promise<CommandResult> {
  if (isRemoteModeActive()) {
    return remoteHcInterrupt(terminal);
  }
  if (!isTauri()) {
    return { code: 127, stdout: '', stderr: 'Tauri runtime is not active' };
  }
  return invoke<CommandResult>('hc_interrupt', { terminal });
}

export async function hcSpawnWorkbenchShell(
  input: SpawnWorkbenchShellInput = {},
): Promise<HcTerminal> {
  if (isRemoteModeActive()) {
    return remoteHcSpawnWorkbenchShell(input);
  }
  if (!isTauri()) {
    throw new Error('Dedicated shell requires the desktop app or a paired Gateway host.');
  }
  return invoke<HcTerminal>('hc_spawn_workbench_shell', {
    cwd: input.cwd ?? null,
    machine: input.machine ?? null,
    project: input.project ?? null,
    quickId: input.quickId ?? null,
  });
}

export async function hcVerifyWorkbenchShell(
  terminal: string,
  project?: string | null,
  machine?: string | null,
  quickId?: string | null,
): Promise<HcTerminal | null> {
  if (isRemoteModeActive()) {
    return remoteHcVerifyWorkbenchShell(terminal, project, machine, quickId);
  }
  if (!isTauri()) {
    return null;
  }
  return invoke<HcTerminal>('hc_verify_workbench_shell', {
    terminal,
    machine: machine ?? null,
    project: project ?? null,
    quickId: quickId ?? null,
  });
}

export async function hcCloseWorkbenchShell(
  terminal: string,
  machine?: string | null,
  project?: string | null,
  quickId?: string | null,
): Promise<CommandResult> {
  if (isRemoteModeActive()) {
    return remoteHcCloseWorkbenchShell(terminal, machine, project, quickId);
  }
  if (!isTauri()) {
    return { code: 0, stdout: '', stderr: '' };
  }
  return invoke<CommandResult>('hc_close_workbench_shell', {
    terminal,
    machine: machine ?? null,
    project: project ?? null,
    quickId: quickId ?? null,
  });
}

function encodeBytesBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

function decodeTauriBase64Bytes(b64: string): Uint8Array {
  const clean = String(b64 ?? '').replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  return new Uint8Array(0);
}

export async function openWorkbenchPty(
  opts: OpenWorkbenchPtyOptions,
): Promise<WorkbenchPtyConnection> {
  if (isRemoteModeActive()) {
    return remoteOpenWorkbenchPty(opts);
  }
  if (!isTauri()) {
    throw new Error('Interactive PTY terminal requires the desktop app or a paired Gateway host.');
  }

  let sessionId = '';
  let closed = false;
  let exitEmitted = false;
  const earlyChunks: Array<{ sessionId: string; dataBase64: string }> = [];
  const earlyExits: Array<{ sessionId: string; code: number | null }> = [];

  const unlistenData = await listen<{ sessionId?: string; dataBase64?: string }>(
    'workbench-pty://data',
    (event) => {
      if (closed) return;
      const sid = String(event.payload?.sessionId ?? '');
      const b64 = String(event.payload?.dataBase64 ?? '');
      if (!sid || !b64) return;
      if (!sessionId) {
        earlyChunks.push({ sessionId: sid, dataBase64: b64 });
        return;
      }
      if (sid === sessionId) {
        opts.onData(decodeTauriBase64Bytes(b64));
      }
    },
  );

  const unlistenExit = await listen<{ sessionId?: string; code?: number | null }>(
    'workbench-pty://exit',
    (event) => {
      if (closed) return;
      const sid = String(event.payload?.sessionId ?? '');
      const code = typeof event.payload?.code === 'number' ? event.payload.code : null;
      if (!sid) return;
      if (!sessionId) {
        earlyExits.push({ sessionId: sid, code });
        return;
      }
      if (sid === sessionId && !exitEmitted) {
        exitEmitted = true;
        opts.onExit?.(code);
      }
    },
  );

  let opened: { sessionId: string; terminal: string; cols: number; rows: number };
  try {
    opened = await invoke<{ sessionId: string; terminal: string; cols: number; rows: number }>(
      'workbench_pty_open',
      {
        terminal: opts.terminal ?? null,
        machine: opts.machine ?? null,
        project: opts.project ?? null,
        quickId: opts.quickId ?? null,
        cols: opts.cols,
        rows: opts.rows,
        history: opts.history ?? 1000,
      },
    );
  } catch (err) {
    closed = true;
    unlistenData();
    unlistenExit();
    throw err;
  }

  sessionId = opened.sessionId;
  for (const chunk of earlyChunks) {
    if (chunk.sessionId === sessionId && !closed) {
      opts.onData(decodeTauriBase64Bytes(chunk.dataBase64));
    }
  }
  earlyChunks.length = 0;

  for (const ex of earlyExits) {
    if (ex.sessionId === sessionId && !closed && !exitEmitted) {
      exitEmitted = true;
      opts.onExit?.(ex.code);
    }
  }
  earlyExits.length = 0;

  const encoder = new TextEncoder();
  let writeChain: Promise<void> = Promise.resolve();

  return {
    write(data: string | Uint8Array) {
      if (closed) return;
      const bytes = typeof data === 'string' ? encoder.encode(data) : data;
      if (!bytes.length) return;
      const b64 = encodeBytesBase64(bytes);
      writeChain = writeChain
        .then(async () => {
          if (closed) return;
          await invoke<void>('workbench_pty_write', {
            sessionId,
            dataBase64: b64,
          });
        })
        .catch((err) => {
          if (!closed) {
            opts.onError?.(err instanceof Error ? err.message : String(err));
          }
        });
    },
    resize(cols: number, rows: number) {
      if (closed) return;
      const c = Math.max(10, Math.min(500, Math.round(cols)));
      const r = Math.max(3, Math.min(200, Math.round(rows)));
      void invoke<void>('workbench_pty_resize', {
        sessionId,
        cols: c,
        rows: r,
      }).catch(() => {});
    },
    close() {
      if (closed) return;
      closed = true;
      unlistenData();
      unlistenExit();
      void invoke<void>('workbench_pty_close', { sessionId }).catch(() => {});
    },
  };
}

export async function hcPut(terminal: string, localPath: string): Promise<HcPutResult> {
  if (!isTauri() || isRemoteModeActive()) {
    throw new Error('hcPut requires the local Tauri desktop runtime');
  }
  return invoke<HcPutResult>('hc_put', { terminal, localPath });
}

export async function hcLabel(
  terminal: string,
  labels: string[],
  machine?: string | null,
): Promise<CommandResult> {
  if (isRemoteModeActive()) {
    return remoteHcLabel(terminal, labels, machine);
  }
  if (!isTauri()) {
    return { code: 127, stdout: '', stderr: 'Tauri runtime is not active' };
  }
  const qualified =
    machine && !terminal.startsWith(`${machine}/`) ? `${machine}/${terminal}` : terminal;
  return invoke<CommandResult>('hc_label', { terminal: qualified, labels });
}

export async function hcAttachRemoteSpace(
  input: AttachRemoteSpaceInput,
): Promise<AttachRemoteSpaceResult> {
  if (isRemoteModeActive()) {
    return remoteHcAttachRemoteSpace(input);
  }
  if (!isTauri()) {
    throw new Error('hcAttachRemoteSpace requires Tauri desktop or paired Gateway runtime');
  }
  return invoke<AttachRemoteSpaceResult>('hc_attach_remote_space', {
    machine: input.machine,
    terminal: input.terminal,
    displayName: input.displayName,
    slug: input.slug ?? null,
    reuseSpaceId: input.reuseSpaceId ?? null,
  });
}

export async function pmRemoteStates(): Promise<Record<string, PmStatePayload>> {
  if (isRemoteModeActive()) {
    return remotePmRemoteStates();
  }
  if (!isTauri()) {
    return {};
  }
  return invoke<Record<string, PmStatePayload>>('pm_remote_states');
}

export async function openExternalTerminal(
  optionsOrTerminal?: OpenExternalTerminalOptions | string | null,
  cwd?: string | null,
  appName?: string | null,
): Promise<void> {
  if (!isTauri() || isRemoteModeActive()) {
    return;
  }
  const resolved: OpenExternalTerminalOptions =
    typeof optionsOrTerminal === 'string' || optionsOrTerminal == null
      ? {
          terminal: optionsOrTerminal ?? null,
          cwd: cwd ?? null,
          appName: appName ?? null,
        }
      : optionsOrTerminal;

  return invoke<void>('open_external_terminal', {
    terminal: resolved.terminal ?? null,
    cwd: resolved.cwd ?? null,
    appName: resolved.appName ?? null,
    machineLogin: resolved.machineLogin ?? null,
  });
}

// ---------------------------------------------------------------------------
// Remote machines (`hc machine …`). On a paired client these go to the host's gateway, which
// lets only its owner add, rename, remove or update one.
// ---------------------------------------------------------------------------

const NOT_DESKTOP: HcMachineOutcome<never> = {
  ok: false,
  error: { kind: 'hc_missing', message: 'Remote machines are managed in the desktop app' },
};

export async function hcMachineList(): Promise<HcMachineOutcome> {
  if (isRemoteModeActive()) return remoteHcMachineList();
  if (!isTauri()) return NOT_DESKTOP;
  return invoke<HcMachineOutcome>('hc_machine_list');
}

export async function hcMachineAdd(input: HcMachineAddInput): Promise<HcMachineOutcome> {
  if (isRemoteModeActive()) return remoteHcMachineCall('add', { ...input });
  if (!isTauri()) return NOT_DESKTOP;
  return invoke<HcMachineOutcome>('hc_machine_add', { input });
}

export async function hcMachineRename(machine: string, newName: string): Promise<HcMachineOutcome> {
  if (isRemoteModeActive()) return remoteHcMachineCall('rename', { machine, newName });
  if (!isTauri()) return NOT_DESKTOP;
  return invoke<HcMachineOutcome>('hc_machine_rename', { machine, newName });
}

export async function hcMachineRemove(machine: string): Promise<HcMachineOutcome> {
  if (isRemoteModeActive()) return remoteHcMachineCall('remove', { machine });
  if (!isTauri()) return NOT_DESKTOP;
  return invoke<HcMachineOutcome>('hc_machine_remove', { machine });
}

export async function hcMachineUpdate(machine: string): Promise<HcMachineOutcome> {
  if (isRemoteModeActive()) return remoteHcMachineCall('update', { machine });
  if (!isTauri()) return NOT_DESKTOP;
  return invoke<HcMachineOutcome>('hc_machine_update', { machine });
}

export async function hcMachineTest(machine: string): Promise<HcMachineTestResult> {
  if (isRemoteModeActive()) return remoteHcMachineTest(machine);
  if (!isTauri()) {
    return {
      machine,
      state: null,
      why: null,
      version: null,
      reachable: false,
      latencyMs: null,
      git: null,
      pmlib: null,
      error: NOT_DESKTOP.error ?? null,
    };
  }
  return invoke<HcMachineTestResult>('hc_machine_test', { machine });
}

// ---------------------------------------------------------------------------
// OS file dialogs, clipboard image, staging, Finder, and repo file index
// ---------------------------------------------------------------------------

export async function pickFolder(defaultPath?: string): Promise<string | null> {
  if (!isTauri() || isRemoteModeActive()) {
    return null;
  }
  return invoke<string | null>('pick_folder', {
    defaultPath: defaultPath ?? null,
  });
}

export async function pickFiles(options?: PickFilesOptions): Promise<string[]> {
  if (!isTauri() || isRemoteModeActive()) {
    return [];
  }
  return invoke<string[]>('pick_files', {
    multiple: options?.multiple ?? true,
    extensions: options?.extensions ?? null,
    defaultPath: options?.defaultPath ?? null,
  });
}

export async function saveClipboardImage(destDir?: string): Promise<string | null> {
  if (!isTauri() || isRemoteModeActive()) {
    return null;
  }
  return invoke<string | null>('save_clipboard_image', {
    destDir: destDir ?? null,
  });
}

export async function stageAttachment(
  sourcePath: string,
  destDir?: string,
): Promise<StagedAttachment> {
  if (!isTauri() || isRemoteModeActive()) {
    const name = sourcePath.split(/[\\/]/).pop() || 'attachment';
    return { path: sourcePath, name, bytes: 0, isImage: false };
  }
  return invoke<StagedAttachment>('stage_attachment', {
    sourcePath,
    destDir: destDir ?? null,
  });
}

export async function uploadBrowserFile(
  file: File,
  opts?: UploadBrowserFileOptions,
): Promise<StagedAttachment> {
  if (isRemoteModeActive()) {
    return remoteUploadBrowserFile(file, opts);
  }

  // Local desktop: if File carries a native path, stage directly on disk
  // (and upload to remote terminal via `hc put` when both machine and terminal are specified).
  const nativePath = (file as File & { path?: string }).path;
  if (nativePath && isTauri()) {
    const staged = await stageAttachment(nativePath, opts?.destDir);
    const cleanMachine = opts?.machine?.trim() || null;
    const cleanTerminal = opts?.terminal
      ? normalizeHcTerminalTarget(opts.terminal, cleanMachine)
      : null;
    if (cleanMachine && cleanTerminal) {
      const putRes = await hcPut(cleanTerminal, staged.path);
      const remotePath = String(putRes?.path || '').trim();
      if (remotePath) {
        return { ...staged, path: remotePath };
      }
    }
    return staged;
  }

  const encoded = await readBrowserFileAsBase64(file);
  if (isTauri()) {
    const cleanMachine = opts?.machine?.trim() || null;
    const cleanTerminal = opts?.terminal
      ? normalizeHcTerminalTarget(opts.terminal, cleanMachine)
      : null;
    return invoke<StagedAttachment>('stage_browser_file', {
      name: encoded.name,
      fileName: encoded.name,
      mime: encoded.mime,
      dataBase64: encoded.dataBase64,
      projectSlug: opts?.projectSlug ?? null,
      destDir: opts?.destDir ?? null,
      machine: cleanMachine,
      terminal: cleanTerminal || null,
    });
  }

  const baseDir = opts?.destDir ? opts.destDir.replace(/\/+$/, '') : '';
  return {
    path: baseDir ? `${baseDir}/${encoded.name}` : encoded.name,
    name: encoded.name,
    bytes: encoded.bytes,
    isImage: encoded.isImage,
  };
}

export async function readLocalFileBase64(
  path: string,
  machine?: string | null,
  maxBytes?: number,
): Promise<LocalFileBase64> {
  if (isRemoteModeActive()) {
    return remoteReadLocalFileBase64(path, machine, maxBytes);
  }
  if (!isTauri()) {
    return { mime: 'application/octet-stream', dataBase64: '', bytes: 0 };
  }
  return invoke<LocalFileBase64>('read_local_file_base64', {
    path,
    machine: machine ?? null,
    maxBytes: maxBytes ?? null,
  });
}

export async function revealInFinder(path: string): Promise<void> {
  if (!isTauri() || isRemoteModeActive()) {
    return;
  }
  return invoke<void>('reveal_in_finder', { path });
}

export async function openInSystem(path: string): Promise<void> {
  if (typeof window !== 'undefined' && /^(?:https?:\/\/|mailto:)/i.test(path)) {
    const nativeUi = (window as Window & {
      webkit?: { messageHandlers?: { duduNativeUi?: { postMessage: (message: unknown) => void } } };
    }).webkit?.messageHandlers?.duduNativeUi;
    if (nativeUi) {
      nativeUi.postMessage({ action: 'openUrl', url: path });
      return;
    }
  }
  if (!isTauri() || isRemoteModeActive()) {
    if (typeof window !== 'undefined' && /^https?:\/\//i.test(path)) {
      window.open(path, '_blank', 'noopener,noreferrer');
    }
    return;
  }
  return invoke<void>('open_in_system', { path });
}

export async function listDirs(path?: string, machine?: string | null): Promise<DirectoryListing> {
  if (isRemoteModeActive()) return remoteListDirs(path, machine);
  if (!isTauri()) throw new Error('Connect to a gateway to browse directories.');
  return invoke('list_dirs', { path: path ?? null, machine: machine ?? null });
}

export async function listDirEntries(
  path: string,
  machine?: string | null,
): Promise<DirEntriesListing> {
  if (isRemoteModeActive()) return remoteListDirEntries(path, machine);
  if (!isTauri()) {
    return { current: path, entries: [], truncated: false };
  }
  return invoke<DirEntriesListing>('list_dir_entries', {
    path,
    machine: machine ?? null,
  });
}

export async function repoFiles(
  repo: string,
  machine?: string | null,
  limit?: number,
): Promise<string[]> {
  if (isRemoteModeActive()) {
    return remoteRepoFiles(repo, machine, limit);
  }
  if (!isTauri()) {
    return [];
  }
  return invoke<string[]>('repo_files', {
    repo,
    machine: machine ?? null,
    limit: limit ?? null,
  });
}

// ---------------------------------------------------------------------------
// Desktop Gateway & Push Management Commands
// ---------------------------------------------------------------------------

let fallbackGatewayState: GatewayStatusPayload = {
  running: false,
  enabled: false,
  bindHost: '127.0.0.1',
  port: 7341,
  listenUrls: [],
  publicOrigin: null,
  hostName: 'MacBook-Pro',
  interfaces: [
    { name: 'lo0', ip: '127.0.0.1', kind: 'other' },
  ],
  activePairCode: null,
  devices: [],
  pushConfig: {
    enabled: false,
    quietWhenFocusedSecs: 60,
    notifyBlocked: true,
    notifyPmDialog: true,
    notifyPmReply: false,
    channel: 'bark',
    barkUrl: null,
    ntfyUrl: 'https://ntfy.sh',
    ntfyTopic: null,
    webhookUrl: null,
  },
};

export async function gatewayStatus(): Promise<GatewayStatusPayload> {
  if (!isTauri()) {
    return { ...fallbackGatewayState };
  }
  const raw = await invoke<unknown>('gateway_status');
  return normalizeGatewayStatusPayload(raw);
}

export async function gatewayConfigure(
  input: GatewayConfigureInput,
): Promise<GatewayStatusPayload> {
  const payload: GatewayConfigureInput = {
    enabled: Boolean(input.enabled),
    bindHost: String(input.bindHost || '127.0.0.1').trim(),
    port: Number(input.port) || 7341,
    publicOrigin: input.publicOrigin?.trim() || null,
    hostName: input.hostName?.trim() || null,
  };

  if (!isTauri()) {
    const listenUrls = payload.enabled ? [`http://${payload.bindHost}:${payload.port}`] : [];
    fallbackGatewayState = {
      ...fallbackGatewayState,
      enabled: payload.enabled,
      running: payload.enabled,
      bindHost: payload.bindHost,
      port: payload.port,
      publicOrigin: payload.publicOrigin ?? null,
      hostName: payload.hostName || fallbackGatewayState.hostName,
      listenUrls,
    };
    return { ...fallbackGatewayState };
  }

  const raw = await invoke<unknown>('gateway_configure', {
    input: payload,
    config: {
      ...payload,
      clearPublicOrigin: !payload.publicOrigin,
    },
    enabled: payload.enabled,
    bindHost: payload.bindHost,
    port: payload.port,
    publicOrigin: payload.publicOrigin ?? null,
    clearPublicOrigin: !payload.publicOrigin,
    hostName: payload.hostName ?? null,
  });
  return normalizeGatewayStatusPayload(raw);
}

export async function gatewayCreatePairCode(ttlSecs?: number): Promise<PairCodeInfo> {
  if (!isTauri()) {
    const randomDigits = Array.from({ length: 8 }, () => Math.floor(Math.random() * 10)).join('');
    const origin =
      fallbackGatewayState.publicOrigin ||
      fallbackGatewayState.listenUrls[0] ||
      `http://${fallbackGatewayState.bindHost}:${fallbackGatewayState.port}`;
    const uri = `dudu://pair?url=${encodeURIComponent(origin)}&code=${randomDigits}&name=${encodeURIComponent(fallbackGatewayState.hostName)}`;
    const pairCode: PairCodeInfo = {
      code: randomDigits,
      uri,
      expiresAtMs: Date.now() + (ttlSecs ?? 300) * 1000,
    };
    fallbackGatewayState = { ...fallbackGatewayState, activePairCode: pairCode };
    return pairCode;
  }

  const res = await invoke<PairCodeInfo | GatewayStatusPayload>('gateway_create_pair_code', {
    ttlSecs: ttlSecs ?? null,
  });
  if (res && typeof res === 'object' && 'activePairCode' in res && res.activePairCode) {
    return res.activePairCode;
  }
  return res as PairCodeInfo;
}

export async function gatewayRevokeDevice(deviceId: string): Promise<GatewayStatusPayload> {
  if (!isTauri()) {
    fallbackGatewayState = {
      ...fallbackGatewayState,
      devices: fallbackGatewayState.devices.filter((d) => d.id !== deviceId),
    };
    return { ...fallbackGatewayState };
  }

  const res = await invoke<unknown>('gateway_revoke_device', {
    deviceId,
    id: deviceId,
  });
  if (res && typeof res === 'object' && 'devices' in res) {
    return normalizeGatewayStatusPayload(res);
  }
  return gatewayStatus();
}

function maskPreviewPushUrlSummary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const withoutFrag = trimmed.split('#', 1)[0] ?? '';
  const base = withoutFrag.split('?', 1)[0] ?? '';
  const schemeIdx = base.indexOf('://');
  if (schemeIdx > 0) {
    const scheme = base.slice(0, schemeIdx).trim().toLowerCase();
    const rest = base.slice(schemeIdx + 3);
    const authority = rest.split('/', 1)[0] ?? '';
    const atIdx = authority.lastIndexOf('@');
    const host = (atIdx >= 0 ? authority.slice(atIdx + 1) : authority).trim();
    if (host && !host.includes('*')) {
      return `${scheme}://${host}/***`;
    }
    return '***';
  }
  const slashIdx = base.indexOf('/');
  if (slashIdx > 0) {
    const rawHost = base.slice(0, slashIdx);
    const atIdx = rawHost.lastIndexOf('@');
    const host = (atIdx >= 0 ? rawHost.slice(atIdx + 1) : rawHost).trim();
    if (host && (host.includes('.') || host.includes(':')) && !host.includes('*') && !/\s/.test(host)) {
      return `${host}/***`;
    }
  }
  return '***';
}

function applyPreviewSecretUpdate(
  update: PushSecretFieldUpdate | undefined,
  legacyValue: string | null | undefined,
  existingSummary: string | null | undefined,
  existingConfigured: boolean,
): { summary: string | null; configured: boolean } {
  if (update) {
    if (update.mode === 'keep') {
      return { summary: existingSummary ?? null, configured: existingConfigured };
    }
    if (update.mode === 'clear') {
      return { summary: null, configured: false };
    }
    const clean = update.value.trim();
    if (!clean) {
      return { summary: null, configured: false };
    }
    return { summary: maskPreviewPushUrlSummary(clean), configured: true };
  }
  if (legacyValue === undefined) {
    return { summary: existingSummary ?? null, configured: existingConfigured };
  }
  const clean = legacyValue?.trim() ?? '';
  if (!clean) {
    return { summary: null, configured: false };
  }
  if (clean === '***' || clean.endsWith('/***')) {
    return { summary: existingSummary ?? clean, configured: existingConfigured || true };
  }
  return { summary: maskPreviewPushUrlSummary(clean), configured: true };
}

export async function gatewaySavePushConfig(
  pushConfig: PushConfigSaveInput,
): Promise<GatewayStatusPayload> {
  if (!isTauri()) {
    const prev = fallbackGatewayState.pushConfig;
    const nextBark = applyPreviewSecretUpdate(
      pushConfig.barkUrlUpdate,
      pushConfig.barkUrl,
      prev.barkUrl,
      Boolean(prev.barkConfigured ?? prev.barkUrl),
    );
    const nextWebhook = applyPreviewSecretUpdate(
      pushConfig.webhookUrlUpdate,
      pushConfig.webhookUrl,
      prev.webhookUrl,
      Boolean(prev.webhookConfigured ?? prev.webhookUrl),
    );
    fallbackGatewayState = {
      ...fallbackGatewayState,
      pushConfig: {
        enabled: pushConfig.enabled,
        quietWhenFocusedSecs: pushConfig.quietWhenFocusedSecs,
        notifyBlocked: pushConfig.notifyBlocked,
        notifyPmDialog: pushConfig.notifyPmDialog,
        notifyPmReply: pushConfig.notifyPmReply,
        channel: pushConfig.channel,
        ntfyUrl: pushConfig.ntfyUrl ?? null,
        ntfyTopic: pushConfig.ntfyTopic ?? null,
        barkUrl: nextBark.summary,
        barkConfigured: nextBark.configured,
        webhookUrl: nextWebhook.summary,
        webhookConfigured: nextWebhook.configured,
      },
    };
    return { ...fallbackGatewayState };
  }

  const res = await invoke<unknown>('gateway_save_push_config', {
    pushConfig,
    config: pushConfig,
  });
  if (res && typeof res === 'object' && ('pushConfig' in res || 'push_config' in res)) {
    return normalizeGatewayStatusPayload(res);
  }
  return gatewayStatus();
}

export async function gatewayTestPush(
  pushConfig?: PushConfigSaveInput,
): Promise<GatewayTestPushResult> {
  if (!isTauri()) {
    return {
      ok: true,
      message: 'Preview mode: simulated test push notification dispatched.',
    };
  }

  const res = await invoke<
    CommandResult | { ok?: boolean; message?: string } | string | null
  >('gateway_test_push', {
    pushConfig: pushConfig ?? null,
    config: pushConfig ?? null,
  });

  if (typeof res === 'string') {
    return { ok: true, message: res || 'Test push sent' };
  }
  if (res && typeof res === 'object') {
    if ('code' in res && typeof res.code === 'number') {
      const ok = res.code === 0;
      return {
        ok,
        message: (ok ? res.stdout : res.stderr || res.stdout)?.trim() || (ok ? 'Test push sent' : `Exit ${res.code}`),
      };
    }
    if ('ok' in res) {
      return {
        ok: Boolean(res.ok),
        message: String(res.message ?? (res.ok ? 'Test push sent' : 'Push failed')),
      };
    }
  }
  return { ok: true, message: 'Test push sent' };
}

// ---------------------------------------------------------------------------
// macOS MenuBar Tray & Native Notifications
// ---------------------------------------------------------------------------

export async function updateTraySummary(
  waitingCount: number,
  items: TrayWaitingItem[],
): Promise<void> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform()) {
    return;
  }
  return invoke<void>('update_tray_summary', { waitingCount, items });
}

export async function sendNotification(
  title: string,
  body: string,
  optionsOrProject?: SendNotificationOptions | string | null,
  threadId?: string | null,
): Promise<void> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform()) {
    return;
  }
  const resolved: SendNotificationOptions =
    typeof optionsOrProject === 'string' || optionsOrProject == null
      ? { project: optionsOrProject ?? null, threadId: threadId ?? null }
      : optionsOrProject;

  return invoke<void>('send_notification', {
    title,
    body,
    project: resolved.project ?? null,
    threadId: resolved.threadId ?? null,
  });
}

export async function takePendingTrayNavigate(): Promise<TrayNavigateEvent | null> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform()) {
    return null;
  }
  return invoke<TrayNavigateEvent | null>('take_pending_tray_navigate');
}

export async function takePendingTrayOpenSettings(): Promise<TrayOpenSettingsEvent | null> {
  if (!isTauri() || isIosOrMobilePlatform()) {
    return null;
  }
  return invoke<TrayOpenSettingsEvent | null>('take_pending_tray_open_settings');
}

export async function takePendingWorkbenchEvents(): Promise<WorkbenchEventPayload[]> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform()) {
    return [];
  }
  const events = await invoke<WorkbenchEventPayload[] | null>('take_pending_workbench_events');
  return Array.isArray(events) ? events : [];
}

const UNSUPPORTED_NATIVE_CAPABILITIES: WorkbenchNativeCapabilities = {
  supported: false,
  platform: 'web',
  engine: 'none',
  isolatedWorld: false,
};

let workbenchNativeSyncCounter = 0;

export function nextWorkbenchNativeSyncSeq(): number {
  workbenchNativeSyncCounter += 1;
  return workbenchNativeSyncCounter;
}

export async function workbenchNativeCapabilities(): Promise<WorkbenchNativeCapabilities> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform()) {
    return UNSUPPORTED_NATIVE_CAPABILITIES;
  }
  try {
    const res = await invoke<WorkbenchNativeCapabilities>('workbench_native_capabilities');
    if (res && typeof res.supported === 'boolean') {
      return res;
    }
    return UNSUPPORTED_NATIVE_CAPABILITIES;
  } catch {
    return UNSUPPORTED_NATIVE_CAPABILITIES;
  }
}

export async function workbenchNativeSync(
  args: WorkbenchNativeSyncArgs,
): Promise<WorkbenchNativeSyncResult | null> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform()) {
    return null;
  }
  try {
    return await invoke<WorkbenchNativeSyncResult>('workbench_native_sync', { args });
  } catch {
    return null;
  }
}

export async function workbenchNativeHide(sessionId: string, syncSeq?: number): Promise<void> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return;
  }
  try {
    await invoke<void>('workbench_native_hide', {
      sessionId,
      syncSeq: typeof syncSeq === 'number' ? syncSeq : null,
    });
  } catch {
    // Graceful no-op when native view is not mounted
  }
}

export async function workbenchNativeHideAll(syncSeq?: number): Promise<void> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform()) {
    return;
  }
  try {
    await invoke<void>('workbench_native_hide_all', {
      syncSeq: typeof syncSeq === 'number' ? syncSeq : null,
    });
  } catch {
    // Graceful no-op
  }
}

export async function workbenchNativeNavigate(
  sessionId: string,
  url: string,
  projectSlug?: string | null,
): Promise<WorkbenchNativeSyncResult | null> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return null;
  }
  try {
    return await invoke<WorkbenchNativeSyncResult>('workbench_native_navigate', {
      sessionId,
      url,
      projectSlug: projectSlug ?? null,
    });
  } catch {
    return null;
  }
}

export async function workbenchNativeReload(sessionId: string, hard = false): Promise<void> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return;
  }
  try {
    await invoke<void>('workbench_native_reload', { sessionId, hard });
  } catch {
    // Graceful no-op
  }
}

export async function workbenchNativeSetZoom(
  sessionId: string,
  zoom: number,
): Promise<number | null> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return null;
  }
  try {
    return await invoke<number>('workbench_native_set_zoom', { sessionId, zoom });
  } catch {
    return null;
  }
}

export async function workbenchNativeClearCache(sessionId: string): Promise<void> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return;
  }
  try {
    await invoke<void>('workbench_native_clear_cache', { sessionId });
  } catch {
    // Graceful no-op
  }
}

export async function workbenchNativeConsole(
  sessionId: string,
  limit = 100,
): Promise<WorkbenchConsoleEntry[]> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return [];
  }
  try {
    const res = await invoke<{ entries?: WorkbenchConsoleEntry[] }>('workbench_native_console', {
      sessionId,
      limit,
    });
    return Array.isArray(res?.entries) ? res.entries : [];
  } catch {
    return [];
  }
}

export async function workbenchNativeClose(sessionId: string): Promise<void> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return;
  }
  try {
    await invoke<void>('workbench_native_close', { sessionId });
  } catch {
    // Graceful no-op
  }
}

export async function workbenchNativeCapturePreview(sessionId: string): Promise<string | null> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return null;
  }
  try {
    return await invoke<string | null>('workbench_native_capture_preview', { sessionId });
  } catch {
    return null;
  }
}

export async function workbenchLeaseTakeover(
  sessionId: string,
): Promise<WorkbenchLeaseState | null> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return null;
  }
  try {
    return await invoke<WorkbenchLeaseState | null>('workbench_lease_takeover', { sessionId });
  } catch {
    return null;
  }
}

export async function workbenchLeaseRelease(
  sessionId: string,
): Promise<WorkbenchLeaseState | null> {
  if (!isTauri() || isRemoteModeActive() || isIosOrMobilePlatform() || !sessionId.trim()) {
    return null;
  }
  try {
    return await invoke<WorkbenchLeaseState | null>('workbench_lease_release', { sessionId });
  } catch {
    return null;
  }
}

export async function workbenchListSessions(
  projectSlug?: string | null,
): Promise<WorkbenchMirrorSession[]> {
  if (isRemoteModeActive() || !isTauri()) {
    const res = await remoteWorkbenchListSessions(projectSlug);
    return res.sessions;
  }
  return await invoke<WorkbenchMirrorSession[]>('workbench_list_sessions', {
    projectSlug: projectSlug ?? null,
  });
}

export async function workbenchCaptureFrame(
  sessionId: string,
  opts?: { refresh?: boolean; includeSnapshot?: boolean },
): Promise<WorkbenchFramePayload> {
  const sid = sessionId.trim();
  if (!sid) {
    throw new Error('sessionId is required');
  }
  if (isRemoteModeActive() || !isTauri()) {
    return await remoteWorkbenchCaptureFrame(sid, opts);
  }
  return await invoke<WorkbenchFramePayload>('workbench_capture_frame', {
    sessionId: sid,
    refresh: opts?.refresh ?? true,
    includeSnapshot: opts?.includeSnapshot ?? true,
  });
}

export async function workbenchSaveAnnotationImage(
  input: SaveAnnotationImageInput,
): Promise<StagedAttachment> {
  if (isRemoteModeActive() || !isTauri()) {
    return await remoteWorkbenchSaveAnnotationImage(input);
  }
  return await invoke<StagedAttachment>('workbench_save_annotation_image', {
    projectSlug: input.projectSlug ?? null,
    sessionId: input.sessionId ?? null,
    pngBase64: input.pngBase64,
    machine: input.machine ?? null,
    terminal: input.terminal ?? null,
  });
}

// ---------------------------------------------------------------------------
// Live Event Subscriptions (Seamless Runtime Switching Local <-> Remote)
// ---------------------------------------------------------------------------

export async function onHcEvent(
  handler: (payload: HcStreamEventPayload) => void,
): Promise<UnlistenFn> {
  const unlistenRemote = await remoteOnHcEvent((payload) => {
    if (isRemoteModeActive()) {
      handler(payload);
    }
  });

  let unlistenTauri: UnlistenFn = NOOP_UNLISTEN;
  if (isTauri()) {
    unlistenTauri = await listen<HcStreamEventPayload>('hc://event', (event) => {
      if (!isRemoteModeActive()) {
        handler(event.payload);
      }
    });
  }

  return () => {
    unlistenRemote();
    unlistenTauri();
  };
}

export async function onLedgerChanged(
  handler: (payload: LedgerChangedEvent) => void,
): Promise<UnlistenFn> {
  const unlistenRemote = await remoteOnLedgerChanged((payload) => {
    if (isRemoteModeActive()) {
      handler(payload);
    }
  });

  let unlistenTauri: UnlistenFn = NOOP_UNLISTEN;
  if (isTauri()) {
    unlistenTauri = await listen<LedgerChangedEvent>('ledger://changed', (event) => {
      if (!isRemoteModeActive()) {
        handler(event.payload);
      }
    });
  }

  return () => {
    unlistenRemote();
    unlistenTauri();
  };
}

export async function onTrayNavigate(
  handler: (payload: TrayNavigateEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    return NOOP_UNLISTEN;
  }
  return listen<TrayNavigateEvent>('tray://navigate', (event) => {
    handler(event.payload);
  });
}

export async function onTrayOpenSettings(
  handler: (payload: TrayOpenSettingsEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri() || isIosOrMobilePlatform()) {
    return NOOP_UNLISTEN;
  }
  return listen<TrayOpenSettingsEvent>('tray://open-gateway-settings', (event) => {
    handler(event.payload ?? { tab: 'pairing' });
  });
}

export async function onWorkbenchEvent(
  handler: (payload: WorkbenchEventPayload) => void,
): Promise<UnlistenFn> {
  const unlistenRemote = await remoteOnWorkbenchEvent((payload) => {
    if (isRemoteModeActive()) {
      handler(payload);
    }
  });

  let unlistenTauri: UnlistenFn = NOOP_UNLISTEN;
  if (isTauri()) {
    unlistenTauri = await listen<WorkbenchEventPayload>('workbench://event', (event) => {
      if (!isRemoteModeActive()) {
        handler(event.payload);
      }
    });
  }

  return () => {
    unlistenRemote();
    unlistenTauri();
  };
}

export const tauriBridge = {
  isTauri,
  isDesktopAppZoomSupported,
  appSetZoom,
  onAppZoomAction,
  isAndroidPlatform,
  isIosOrMobilePlatform,
  defaultDeviceName,
  isRemoteModeActive,
  appBootstrap,
  installDependency,
  pmState,
  pmTokens,
  pmTokensWithStatus,
  pmProjectQuery,
  pmQuickQuery,
  pmHelperSession,
  pmApprovalGet,
  pmApprovalDecide,
  pmExec,
  pmSetupStatus,
  pmSetupRun,
  discoverAgentProjects,
  prepareProjectFolder,
  hcTerminals,
  hcRead,
  hcSend,
  hcKeys,
  hcAnswerQuestion,
  hcInterrupt,
  hcSpawnWorkbenchShell,
  hcVerifyWorkbenchShell,
  hcCloseWorkbenchShell,
  openWorkbenchPty,
  pmStopTurn,
  hcPut,
  hcLabel,
  hcAttachRemoteSpace,
  pmRemoteStates,
  openExternalTerminal,
  hcMachineList,
  hcMachineAdd,
  hcMachineRename,
  hcMachineRemove,
  hcMachineUpdate,
  hcMachineTest,
  pickFolder,
  pickFiles,
  saveClipboardImage,
  stageAttachment,
  uploadBrowserFile,
  readLocalFileBase64,
  revealInFinder,
  openInSystem,
  listDirs,
  listDirEntries,
  repoFiles,
  updateTraySummary,
  takePendingTrayNavigate,
  takePendingTrayOpenSettings,
  takePendingWorkbenchEvents,
  nextWorkbenchNativeSyncSeq,
  workbenchNativeCapabilities,
  workbenchNativeSync,
  workbenchNativeHide,
  workbenchNativeHideAll,
  workbenchNativeNavigate,
  workbenchNativeReload,
  workbenchNativeSetZoom,
  workbenchNativeClearCache,
  workbenchNativeConsole,
  workbenchNativeClose,
  workbenchNativeCapturePreview,
  workbenchListSessions,
  workbenchCaptureFrame,
  workbenchSaveAnnotationImage,
  workbenchLeaseTakeover,
  workbenchLeaseRelease,
  sendNotification,
  onHcEvent,
  onLedgerChanged,
  onTrayNavigate,
  onTrayOpenSettings,
  onWorkbenchEvent,
  // Desktop Gateway & Push management
  gatewayStatus,
  gatewayConfigure,
  gatewayCreatePairCode,
  gatewayRevokeDevice,
  gatewaySavePushConfig,
  gatewayTestPush,
  // Remote Host & Deep Link management
  normalizeGatewayUrl,
  validateAndNormalizeGatewayUrl,
  normalizeHcTerminalTarget,
  getWebGatewayOriginFallback,
  consumeWebPairParamsFromLocation,
  checkGatewayHealth,
  pairWithGateway,
  parseDuduDeepLink,
  listRemoteHosts,
  getActiveHostId,
  getActiveHostEpoch,
  onActiveHostChange,
  getActiveRemoteHost,
  setActiveHostId,
  addOrUpdateRemoteHost,
  updateRemoteHost,
  removeRemoteHost,
  revokeRemoteHostToken,
  unpairAndRemoveRemoteHost,
  getConnectionStatus,
  onConnectionStatusChange,
} as const;

export default tauriBridge;
