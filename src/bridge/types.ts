// Shared IPC contract between src-tauri (Rust host) and src/ (React/TS UI).

export interface BootstrapInfo {
  platform: string;
  homeDir: string;
  ledgerHome: string;
  hcAvailable: boolean;
  hcPath: string | null;
  hcVersion: string | null;
  pythonPath: string | null;
  pmlibAvailable: boolean;
  pmlibVersion: string | null;
  gitAvailable?: boolean;
  gitPath?: string | null;
  gitVersion?: string | null;
  bundledPython?: boolean;
  bundledPmlib?: boolean;
  bundledHc?: boolean;
  /** Something to tell the user about hc, as "中文 / English". */
  hcNotice?: string | null;
  /** The machine's hc speaks an older protocol generation; installDependency('hc') updates it. */
  hcIncompatible?: boolean;
}

export interface DependencyInstallResult {
  ok: boolean;
  component: string;
  message: string;
  needsRestartOrRecheck: boolean;
  bootstrap: BootstrapInfo | null;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface HcStatus {
  state: 'idle' | 'working' | 'done' | 'blocked' | 'error' | string;
  app?: string;
  kind?: string | null;
  msg?: string;
  title?: string;
  progress?: number | null;
}

export interface HcForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

export interface PmStopRequest {
  project: string;
  machine?: string;
  terminal?: string;
  turn?: number;
  createdMs?: number;
  turnSeq?: number;
  requestId: string;
}

export interface QuestionAnswerItem {
  questionIndex?: number;
  questionText?: string;
  optionIndices?: number[];
  optionLabels?: string[];
  customText?: string;
  multiSelect?: boolean;
}

export interface HcAnswerQuestionRequest {
  terminal: string;
  machine?: string | null;
  answers: QuestionAnswerItem[];
  fallbackText?: string;
}

export interface HcAnswerQuestionResult {
  ok: boolean;
  mode: 'question_menu' | 'plain_send' | string;
  answeredSteps: number;
  menuStillOpen: boolean;
  nextStep?: number | null;
  totalSteps?: number | null;
  error?: string | null;
}

export interface HcTerminal {
  address: string;
  name?: string | null;
  title?: string;
  labels: Record<string, string>;
  argv: string[];
  cwd: string;
  state: 'live' | 'finished' | string;
  status?: HcStatus | null;
  status_ms?: number | null;
  turn?: number;
  parent?: string | null;
  keep?: boolean;
  reported?: boolean;
  created_ms: number;
  finished_ms?: number | null;
  exit_code?: number | null;
  reason?: string | null;
  foreground?: HcForeground | null;
  cols?: number;
  rows?: number;
}

export interface HcMachine {
  name: string;
  target: string;
  id: string;
  host: string;
  version: string;
  state: 'connecting' | 'connected' | 'needs_login' | 'unreachable' | string;
  why?: string | null;
  since_ms?: number | null;
  temporary?: boolean;
  /** The hc session used there (`--session`), null for its default. */
  session?: string | null;
  /** Reached with a `--via` command instead of ssh. */
  via?: boolean;
}

/** hc's error for a machine command, or dudu's when hc could not run (`hc_missing`, `timeout`). */
export interface HcMachineError {
  kind: string;
  message: string;
  hint?: string;
}

/** What `hc machine …` did: hc's JSON in `result` on success. */
export interface HcMachineOutcome<T = unknown> {
  ok: boolean;
  result?: T;
  error?: HcMachineError;
}

export interface HcMachineAddInput {
  /** How ssh reaches it: `vps`, `user@host`, `user@host:2222`, a Host from ~/.ssh/config. */
  target: string;
  name?: string | null;
  /** Copy hc there without asking when it has none or one too old (default on). */
  install?: boolean;
  /** A short-lived machine (a sandbox for a task). */
  temporary?: boolean;
  /** Reach it with this command instead of ssh (needs a name). */
  via?: string | null;
  session?: string | null;
}

export interface HcMachineTestResult {
  machine: string;
  /** Its state in `hc machine ls`, null when it is not listed. */
  state: string | null;
  why: string | null;
  version: string | null;
  /** `hc exec` there ran the probe. */
  reachable: boolean;
  latencyMs: number | null;
  /** `git --version` there, null when git is missing. */
  git: string | null;
  /** pmlib's version (or `installed` / `pm.py`), null when dudu's pm cannot run there. */
  pmlib: string | null;
  error: HcMachineError | null;
}

export interface HcListPayload {
  terminals: HcTerminal[];
  machines: HcMachine[];
  hidden_finished?: number;
}

export interface HcReadResult {
  text: string;
  complete: boolean;
  how: string;
  why?: string | null;
}

export interface AttachRemoteSpaceInput {
  machine: string;
  terminal: string;
  displayName: string;
  slug?: string | null;
  reuseSpaceId?: string | null;
}

export interface AttachRemoteSpaceResult {
  ok: boolean;
  spaceId: string;
  qualifiedSpaceId: string;
  tabId: string;
  terminal: string;
  spaceRenamed: boolean;
  tabRenamed: boolean;
  setSpaceOk: boolean;
}

export interface HelperEntry {
  context_tokens?: number;
  name: string;
  terminal: string;
  pane?: string;
  parent?: string;
  owner?: string;
  owner_kind?: string;
  project?: string;
  mode?: string;
  cwd?: string;
  status: string;
  live_state?: string;
  offline?: boolean;
  profile?: string;
  kind?: string;
  model?: string;
  effort?: string;
  result?: string;
  summary?: string;
  prompt?: string;
  started?: string;
  started_ts?: number;
  ended?: string;
  for_task?: string;
  session?: {
    kind?: string;
    id?: string;
    path?: string;
  };
}

export interface HelperSessionQuery {
  name: string;
  owner?: string | null;
  project?: string | null;
  kind?: string | null;
  cwd?: string | null;
  result?: string | null;
  started?: string | null;
  startedTs?: number | null;
  session?: {
    kind?: string | null;
    id?: string | null;
    path?: string | null;
  } | null;
  before?: number | null;
  limit?: number | null;
  machine?: string | null;
}

export interface HelperSessionResponse {
  found: boolean;
  reason?: string;
  detail?: string;
  kind?: string;
  id?: string;
  started?: string;
  ended?: string;
  items: unknown[];
  from: number;
  offset?: number;
  earlier: boolean;
  more?: boolean;
  reset?: boolean;
  context?: number;
}

export type ApprovalRisk = 'high' | 'critical' | string;
export type ApprovalState =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'expired'
  | 'cancelled'
  | 'consumed'
  | string;

export interface ApprovalRecord {
  id: string;
  project: string;
  requester: string;
  tool: string;
  args: unknown;
  args_canonical: string;
  args_display?: string;
  risk: ApprovalRisk;
  reason: string;
  fingerprint: string;
  state: ApprovalState;
  expires_ms: number;
  grant_expires_ms?: number;
  decided_by?: string;
  decided_ms?: number;
  note?: string;
  consumed_ms?: number;
  created_ms?: number;
  updated_ms?: number;
}

export interface ApprovalGetRequest {
  project: string;
  approvalId: string;
  machine?: string | null;
}

export interface ApprovalGetResponse {
  ok: boolean;
  found: boolean;
  can_decide?: boolean;
  approval?: ApprovalRecord | null;
  error_key?: string;
  message?: string;
}

export interface ApprovalDecideRequest {
  project: string;
  approvalId: string;
  decision: 'approved' | 'denied';
  expectFingerprint: string;
  note?: string;
  machine?: string | null;
}

export interface ApprovalDecideResponse {
  ok: boolean;
  changed: boolean;
  approval?: ApprovalRecord | null;
  error_key?: string;
  message?: string;
}

export interface ProjectFolderEntry {
  path: string;
  alias?: string;
  git?: boolean;
  default_branch?: string;
  exists?: boolean;
}

export type AdvisorSource = 'project' | 'global' | 'none';

export interface AdvisorConfig {
  profile: string;
  max_calls: number;
}

export interface AdvisorOverride {
  profile: string | null;
  max_calls: number | null;
}

export interface PmAdvisorState {
  profile: string;
  max_calls: number;
  source: AdvisorSource;
  override: AdvisorOverride | null;
}

export interface ProfileSummary {
  name: string;
  kind: string;
  model: string;
  effort: string;
}

export type ProviderCatalogModelEntry =
  | string
  | {
      value: string;
      label?: string;
      labelZh?: string;
    };

export interface ProviderCatalogAgent {
  kind: string;
  label?: string;
  primary?: boolean;
  models?: ProviderCatalogModelEntry[];
}

export interface ProviderCatalogProfile {
  name: string;
  label?: string;
  kind: string;
  model?: string;
  effort?: string;
}

export interface ProviderCatalog {
  labels?: Record<string, string>;
  agents?: ProviderCatalogAgent[];
  profiles?: ProviderCatalogProfile[];
}

export interface AdvisorConfigResponse {
  global: AdvisorConfig;
  project: AdvisorOverride | null;
  effective: {
    profile: string;
    max_calls: number;
    source: AdvisorSource;
  };
  available_profiles: ProfileSummary[];
}

export type ArchivedTaskPreview = Pick<TaskRecord, 'id' | 'title' | 'status' | 'number' | 'archived_at'>;

export interface PmRecord {
  name: string;
  slug?: string;
  project?: string;
  display_name?: string;
  space_name?: string;
  space_id?: string;
  repo: string;
  folders?: ProjectFolderEntry[];
  pane?: string;
  terminal?: string;
  status?: string;
  kind?: string;
  model?: string;
  session?: string;
  conversation?: string;
  worktrees?: string | string[] | null;
  archived?: string | boolean | null;
  archived_count?: number;
  archived_tasks?: ArchivedTaskPreview[];
  advisor?: PmAdvisorState;
  updated?: string;
  context_tokens?: number | null;
  compact_tokens?: number | null;
  rotate_tokens?: number | null;
  waiting?: number;
  working?: number;
  helpers?: HelperEntry[];
  machine?: string;
  sourceName?: string;
  [key: string]: unknown;
}

export interface TaskStep {
  title?: string;
  text?: string;
  done?: boolean;
  status?: string;
  [key: string]: unknown;
}

export interface TaskRecord {
  archived_at?: string;
  id: string;
  number?: number | null;
  pm: string;
  title: string;
  status: string;
  folded_status?: string;
  pane?: string;
  terminal?: string;
  branch?: string;
  worktree?: string;
  base?: string;
  commit?: string;
  parent?: string | null;
  depends_on?: string[];
  steps?: TaskStep[];
  options?: string[];
  option_notes?: string[];
  recommended?: boolean | string;
  answered?: boolean;
  offline?: boolean;
  closed?: boolean;
  closed_at?: string;
  worker?: {
    profile?: string;
    kind?: string;
    model?: string;
    effort?: string;
    advisor?: string;
    escalated?: number;
  };
  context_tokens?: number | null;
  log?: Array<{ at?: string; time?: string; by?: string; text?: string; note?: string; [key: string]: unknown } | string>;
  helpers?: HelperEntry[];
  updated?: string;
  created?: string;
  machine?: string;
  sourceId?: string;
  sourcePm?: string;
  [key: string]: unknown;
}

export interface ReminderEventItem {
  item: string;
  kind?:
    | 'quick_session'
    | 'proposal'
    | 'pending_confirmation'
    | 'discussion'
    | 'approval'
    | 'task'
    | 'notice'
    | string;
  title?: string;
  text?: string;
  quick_id?: string;
  task?: string;
  discussion?: string;
  number?: number | null;
  since_ms?: number;
  idle_h?: number;
  approval?: string;
  requester?: string;
  tool?: string;
  risk?: string;
  reason?: string;
  fingerprint?: string;
  expires_ms?: number;
  [key: string]: unknown;
}

export interface ReminderEventAction {
  id: string;
  args?: string[];
  [key: string]: unknown;
}

export interface LedgerEvent {
  at?: string;
  ts?: string;
  at_ms?: number;
  kind?: string;
  type?: string;
  pm?: string;
  task?: string;
  by?: string;
  text?: string;
  title?: string;
  client_msg_id?: string;
  options?: string[];
  option_notes?: string[];
  recommended?: boolean | string;
  wake?: boolean;
  event_key?: string;
  card?: string;
  topic?: string;
  priority?: string;
  items?: ReminderEventItem[];
  failed?: Array<{ title?: string; topic?: string; [key: string]: unknown }>;
  actions?: ReminderEventAction[];
  [key: string]: unknown;
}

export interface QuickQuestionOption {
  label: string;
  why?: string;
  description?: string;
  recommended?: boolean;
}

export interface QuickQuestionItem {
  header?: string;
  question: string;
  options?: Array<string | QuickQuestionOption>;
  multiSelect?: boolean;
  questionIndex?: number;
  step?: number;
  totalSteps?: number;
}

export interface QuickSessionQuestion {
  tool?: string;
  questions?: QuickQuestionItem[];
  raw_input?: Record<string, unknown>;
  asked_at?: string;
}

export interface QuickAgentSessionRef {
  kind?: string;
  id?: string;
  path?: string;
}

export interface QuickSessionHandoffReceipt {
  target: 'pm' | 'library' | string;
  project_slug: string;
  msg_id?: string;
  status?: string;
  root?: string;
  path?: string;
  version?: string | number;
  at?: string;
  preview?: string;
}

export interface QuickSessionRecord {
  id: string;
  sourceId?: string;
  title: string;
  title_source: string;
  status: 'working' | 'blocked' | 'idle' | 'archived' | string;
  profile: string;
  kind: string;
  model: string;
  effort: string;
  machine?: string;
  terminal: string;
  pane: string;
  cwd: string;
  project_slug?: string | null;
  project_name?: string | null;
  project_folders?: Array<{ path: string; alias?: string; role?: string }>;
  turn_count: number;
  scratch_files_count: number;
  context_tokens?: number | null;
  question?: QuickSessionQuestion | null;
  agent_session?: QuickAgentSessionRef | null;
  hibernated_at?: string | null;
  created_at: string;
  updated_at: string;
  last_active_ms: number;
  last_activity_ms?: number;
  archived_at?: string | null;
  promoted_to?: string | null;
  last_prompt?: string;
  last_reply?: string;
  recent_summary?: string;
  handoffs?: QuickSessionHandoffReceipt[];
  [key: string]: unknown;
}

export interface QuickLinkResponse {
  ok?: boolean;
  id: string;
  project_slug: string;
  project_name?: string;
  previous_project_slug?: string | null;
  session?: QuickSessionRecord;
}

export interface QuickUnlinkResponse {
  ok?: boolean;
  id: string;
  project_slug: null;
  project_name: null;
  previous_project_slug?: string | null;
  unlinked?: boolean;
  session?: QuickSessionRecord;
}

export interface QuickHandoffResponse {
  ok?: boolean;
  id: string;
  target: 'pm' | 'library' | string;
  project_slug: string;
  project_name?: string;
  msg_id?: string;
  text?: string;
  delivery?: Record<string, unknown>;
  doc?: { root?: string; path?: string; version?: string | number };
}

export interface QuickScratchFile {
  path: string;
  size: number;
  mtime_ms?: number;
}

export interface QuickFilesListResponse {
  id: string;
  cwd?: string;
  machine?: string;
  files?: QuickScratchFile[];
}

export interface QuickFileReadResponse {
  id: string;
  path: string;
  size?: number;
  binary?: boolean;
  truncated?: boolean;
  text?: string;
  machine?: string;
}

export interface QuickPromptPending {
  seq?: number;
  msg_id?: string;
  text: string;
  ts?: string;
  ts_ms?: number;
  attachments?: Array<{ name?: string; path?: string }>;
}

export interface QuickSessionTurnsResponse {
  kind?: string;
  session_id?: string;
  items?: unknown[];
  from?: number;
  offset?: number;
  more?: boolean;
  earlier?: boolean;
  quick_id?: string;
  scratch_files_count?: number;
  prompts_pending?: QuickPromptPending[];
  pending_question?: {
    tool?: string;
    source?: string;
    input?: Record<string, unknown>;
  } | null;
}

export interface QuickPromoteResponse {
  ok?: boolean;
  id: string;
  slug: string;
  name?: string;
  display_name?: string;
  cwd?: string;
  terminal?: string;
  space_id?: string;
  migrated_files?: string[];
  session?: QuickSessionRecord;
}

export interface PmStatePayload {
  source_sha?: string;
  build_id?: string;
  capabilities?: string[];
  home: string;
  lang?: 'zh' | 'en' | string;
  server_now_ms?: number;
  tz_offset?: string;
  advisor?: AdvisorConfig;
  profiles?: ProfileSummary[];
  provider_catalog?: ProviderCatalog;
  pms: PmRecord[];
  tasks: TaskRecord[];
  quick_sessions?: QuickSessionRecord[];
  retired_parts?: TaskRecord[];
  events: LedgerEvent[];
  counts?: {
    projects?: number;
    active?: number;
    waiting?: number;
    running?: number;
    review?: number;
    blocked?: number;
  };
  [key: string]: unknown;
}

export interface AgentSetupFacts {
  label: string;
  home: string;
  detected: boolean;
  skill_present: boolean;
  script_matches: boolean;
  hooks_present?: boolean;
  /** The agent's CLI on PATH (null: not found). Absent from older hosts. */
  cli_path?: string | null;
  /** Non-interactive sign-in probe: true / false, null when it cannot be told. */
  signed_in?: boolean | null;
  error?: string;
}

/** A folder the user recently worked in with a coding agent (first-run setup import). */
export interface DiscoveredAgentProject {
  path: string;
  name: string;
  /** Agent ids that list it: 'claude' | 'codex' | 'agy'. */
  sources: string[];
  /** Milliseconds since the epoch; null when the agent only lists the folder. */
  lastActiveAt: number | null;
  branch: string | null;
  git: boolean;
}

export interface DiscoverAgentProjectsResult {
  projects: DiscoveredAgentProject[];
  /** Sources skipped because reading them failed or took too long. */
  warnings: Array<{ source: string; reason: string }>;
}

export interface PreparedProjectFolder {
  path: string;
  name: string;
  git: boolean;
  branch: string | null;
  empty: boolean;
  /** `git init` ran because the folder was empty. */
  initialized: boolean;
}

export interface SetupStatusPayload {
  agents: Record<string, AgentSetupFacts>;
  bundled?: { size: number; sha256: string } | null;
  summary: {
    detected: string[];
    installed: string[];
    ready: string[];
    outdated: string[];
  };
  error?: string;
}

export interface StagedAttachment {
  path: string;
  name: string;
  bytes: number;
  isImage: boolean;
}

export interface LocalFileBase64 {
  mime: string;
  dataBase64: string;
  bytes: number;
}

export interface TrayWaitingItem {
  project: string;
  machine?: string | null;
  threadId?: string | null;
  title: string;
}

export interface LedgerChangedEvent {
  kind: 'tasks' | 'pms' | 'projects' | 'quick' | 'other';
  paths: string[];
}

export interface TrayNavigateEvent {
  project: string;
  machine?: string | null;
  threadId?: string | null;
}

export interface TrayOpenSettingsEvent {
  tab?: 'pairing' | 'push' | 'preferences' | string | null;
}

export type WorkbenchIntentOp = 'open' | 'navigate' | 'reload' | 'show' | 'close';

export type WorkbenchLeaseHolder = 'none' | 'agent' | 'human';

export interface WorkbenchBoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkbenchNativeCapabilities {
  supported: boolean;
  platform: string;
  engine: string;
  isolatedWorld: boolean;
}

export interface WorkbenchLeaseState {
  holder: WorkbenchLeaseHolder;
  actorTask?: string | null;
  updatedAtMs: number;
  caption?: string | null;
  op?: string | null;
  reason?: string | null;
}

export interface WorkbenchNativeSyncArgs {
  sessionId?: string | null;
  url: string;
  previewUrl?: string | null;
  projectSlug?: string | null;
  title?: string | null;
  bounds: WorkbenchBoundsRect;
  visible: boolean;
  humanInitiated?: boolean;
  syncSeq?: number;
  zoom?: number;
}

export interface WorkbenchConsoleEntry {
  seq: number;
  level: string;
  text: string;
  ts: number;
  source?: string;
}

export interface WorkbenchNativeSyncResult {
  sessionId: string;
  url: string;
  previewUrl?: string | null;
  lease: WorkbenchLeaseState;
}

export interface WorkbenchPageSessionView {
  id: string;
  projectSlug?: string | null;
  tabId?: string;
  url: string;
  localPath?: string | null;
  previewUrl?: string | null;
  title?: string | null;
  epoch: number;
  reloadNonce: number;
  owner?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export interface WorkbenchEventPayload {
  wpp?: number;
  event?: string;
  instanceId?: string;
  eventId?: string;
  op: WorkbenchIntentOp | string;
  sessionId: string;
  tabId?: string | null;
  projectSlug?: string | null;
  url?: string | null;
  localPath?: string | null;
  previewUrl?: string | null;
  title?: string | null;
  focus?: boolean;
  reuse?: boolean;
  reused?: boolean;
  hard?: boolean;
  epoch?: number;
  reloadNonce?: number;
  session?: WorkbenchPageSessionView | null;
  tsMs?: number;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Remote Gateway, Push Alerts & Multi-Host Pairing Types
// ---------------------------------------------------------------------------

export type PushChannelKind = 'bark' | 'ntfy' | 'webhook';

export type PushSecretFieldUpdate =
  | { mode: 'keep' }
  | { mode: 'clear' }
  | { mode: 'replace'; value: string };

export interface PushConfig {
  enabled: boolean;
  quietWhenFocusedSecs: number;
  notifyBlocked: boolean;
  notifyPmDialog: boolean;
  notifyPmReply: boolean;
  channel: PushChannelKind;
  barkUrl?: string | null;
  ntfyUrl?: string | null;
  ntfyTopic?: string | null;
  webhookUrl?: string | null;
  barkConfigured?: boolean;
  webhookConfigured?: boolean;
}

export interface PushConfigSaveInput {
  enabled: boolean;
  quietWhenFocusedSecs: number;
  notifyBlocked: boolean;
  notifyPmDialog: boolean;
  notifyPmReply: boolean;
  channel: PushChannelKind;
  ntfyUrl?: string | null;
  ntfyTopic?: string | null;
  barkUrlUpdate?: PushSecretFieldUpdate;
  webhookUrlUpdate?: PushSecretFieldUpdate;
  barkUrl?: string | null;
  webhookUrl?: string | null;
}

export interface NetworkInterfaceInfo {
  name: string;
  ip: string;
  kind: 'tailscale' | 'lan' | 'vpn' | 'other' | string;
}

export interface PairedDeviceInfo {
  id: string;
  name: string;
  pairedAt: string | number;
  lastSeenAt: string | number;
}

export interface PairCodeInfo {
  code: string;
  uri: string;
  expiresAtMs: number;
}

export interface GatewayStatusPayload {
  running: boolean;
  enabled: boolean;
  bindHost: string;
  port: number;
  listenAddr?: string | null;
  lastError?: string | null;
  listenUrls: string[];
  publicOrigin: string | null;
  hostName: string;
  interfaces: NetworkInterfaceInfo[];
  activePairCode: PairCodeInfo | null;
  devices: PairedDeviceInfo[];
  pushConfig: PushConfig;
}

export interface GatewayConfigureInput {
  enabled: boolean;
  bindHost: string;
  port: number;
  publicOrigin?: string | null;
  hostName?: string | null;
}

export interface RemoteHostProfile {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  pairedAt: string;
  lastConnectedAt?: string;
}

export type RemoteConnectionStatus =
  | 'local'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'polling'
  | 'unauthorized'
  | 'offline';

export type ParsedDuduDeepLink =
  | { kind: 'pair'; url: string; altUrl?: string; code: string; name?: string }
  | { kind: 'project'; project: string; machine?: string; threadId?: string };

export interface GatewayHealthInfo {
  ok: boolean;
  version?: string;
  hostName?: string;
  serverNowMs?: number;
  authenticated?: boolean;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Token Analytics Types
// ---------------------------------------------------------------------------

export type TokenRangeKey = 'today' | '7d' | '30d' | 'all';
export type TokenMetricKey = 'tokens' | 'cost' | 'requests';
export type TokenDimKey = 'task' | 'model' | 'agent';
export type TokenRuntimeAgent = 'claude' | 'agy' | 'codex' | 'pi';
export type TokenAgentFilter = 'all' | TokenRuntimeAgent;

export interface TokenKpiSummary {
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  prompt_tokens: number;
  requests: number;
  errors: number;
  tasks: number;
  sessions: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  cache_savings_usd: number;
  cache_hit_rate: number;
  pm_tokens?: number;
  pm_weighted_tokens?: number;
  pm_cost_usd?: number;
  pm_estimated_cost_usd?: number;
  pm_requests?: number;
  pm_sessions?: number;
  by_agent_hit_rate?: Record<string, number>;
  by_agent_requests?: Record<string, number>;
}

export interface TokenPmSummary {
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  prompt_tokens: number;
  requests: number;
  errors: number;
  sessions: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  cache_savings_usd: number;
  cache_hit_rate: number;
  share: number;
  agents?: string[];
  models?: string[];
  by_agent?: Record<string, Partial<TokenPmSummary>>;
}

export interface TokenRawBucket {
  key: string;
  label: string;
  start_epoch?: number;
  end_epoch?: number;
  total_tokens: number;
  weighted_tokens?: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  requests: number;
  errors?: number;
  advisor_tokens?: number;
  advisor_cost?: number;
  by_agent_tokens?: Record<string, number>;
  by_agent_cost?: Record<string, number>;
  by_agent_requests?: Record<string, number>;
}

export interface TokenModelRow {
  model: string;
  agent: string;
  is_advisor?: boolean;
  requests: number;
  errors?: number;
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_available?: boolean;
  cache_hit_rate: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  cache_savings_usd?: number;
  pm_tokens?: number;
  pm_weighted_tokens?: number;
  pm_cost_usd?: number;
  pm_estimated_cost_usd?: number;
  pm_requests?: number;
}

export interface TokenTaskRow {
  id: string;
  number: number;
  title: string;
  project?: string;
  pm?: string;
  role?: string;
  status?: string;
  agents?: string[];
  models?: string[];
  sessions?: number;
  requests: number;
  errors?: number;
  total_tokens: number;
  weighted_tokens?: number;
  work_tokens?: number;
  review_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  work_cost_usd?: number;
  review_cost_usd?: number;
  cache_savings_usd?: number;
  share: number;
  by_agent?: Record<string, number>;
  by_agent_cost?: Record<string, number>;
  by_agent_requests?: Record<string, number>;
  by_agent_io?: Record<string, {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    models?: string[];
  }>;
}

export interface TokenAgentRow {
  agent: TokenRuntimeAgent | string;
  label: string;
  requests: number;
  errors?: number;
  sessions: number;
  tasks: number;
  total_tokens: number;
  weighted_tokens?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_available: boolean;
  cache_hit_rate: number;
  cost_usd: number;
  estimated_cost_usd?: number;
  cache_savings_usd?: number;
  pm_tokens?: number;
  pm_weighted_tokens?: number;
  pm_cost_usd?: number;
  pm_estimated_cost_usd?: number;
  pm_requests?: number;
  pm_sessions?: number;
}

export interface TokenRangeSlice {
  range: TokenRangeKey | string;
  bucket_mode: 'hour' | 'day' | 'week' | string;
  kpi: TokenKpiSummary;
  pm?: TokenPmSummary;
  buckets: TokenRawBucket[];
  by_model: TokenModelRow[];
  by_task: TokenTaskRow[];
  by_agent: TokenAgentRow[];
}

export interface TokenProjectScopeEntry {
  slug?: string;
  pm_name?: string;
  project?: string;
  ranges: Partial<Record<TokenRangeKey, TokenRangeSlice>>;
}

export interface TokenQueryResult {
  payload: TokenAnalyticsPayload;
  degraded_machines: string[];
}

export interface TokenAnalyticsPayload {
  contract_version?: number;
  lang?: string;
  version?: number;
  ok?: boolean;
  scope?: string;
  machine?: string;
  scan_ms?: number;
  generated_at?: string;
  projects: Record<string, TokenProjectScopeEntry>;
}



export interface DirectoryListing {
  current: string;
  parent: string | null;
  home: string;
  dirs: { name: string; path: string; isGit: boolean }[];
}

export interface DirEntryItem {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  isSymlink: boolean;
}

export interface DirEntriesListing {
  current: string;
  entries: DirEntryItem[];
  truncated: boolean;
}

export interface SpawnWorkbenchShellInput {
  cwd?: string | null;
  machine?: string | null;
  project?: string | null;
  quickId?: string | null;
}

export interface OpenWorkbenchPtyOptions {
  terminal: string;
  machine?: string | null;
  project?: string | null;
  quickId?: string | null;
  cols: number;
  rows: number;
  history?: number;
  onData: (data: Uint8Array) => void;
  onExit?: (code: number | null) => void;
  onError?: (message: string) => void;
}

export interface WorkbenchPtyConnection {
  write: (data: string | Uint8Array) => void;
  resize: (cols: number, rows: number) => void;
  close: () => void;
}

export interface WorkbenchFrameElement {
  ref: string;
  role: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WorkbenchFramePayload {
  sessionId: string;
  projectSlug?: string | null;
  url: string;
  title?: string | null;
  epoch: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  capturedAtMs: number;
  masked: boolean;
  stale: boolean;
  mimeType: string;
  imageDataUrl: string;
  elements: WorkbenchFrameElement[];
}

export interface WorkbenchMirrorSession {
  sessionId: string;
  projectSlug?: string | null;
  url: string;
  title?: string | null;
  epoch: number;
  owner: string;
  lease: WorkbenchLeaseState;
  updatedAtMs: number;
  hasLiveView: boolean;
  hasCachedFrame: boolean;
  lastCapturedAtMs?: number | null;
}

export interface WorkbenchMirrorSessionsResponse {
  sessions: WorkbenchMirrorSession[];
  hostRole?: boolean;
}

export interface SaveAnnotationImageInput {
  projectSlug?: string | null;
  sessionId?: string | null;
  pngBase64: string;
  machine?: string | null;
  terminal?: string | null;
}
