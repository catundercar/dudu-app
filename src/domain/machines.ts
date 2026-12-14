// Remote machines (`hc machine …`): the Machines dialog's strings and the small rules behind it.

import type { HcMachineAddInput, HcMachineError, HcMachineTestResult } from '../bridge/types';
import type { Lang } from './i18n';

type Entry = string | ((...args: never[]) => string);

const EN = {
  title: 'Machines & Remote Nodes',
  subtitle: (connected: number, total: number) =>
    `Local host online · ${connected}/${total} remote nodes connected`,
  emptyHint:
    'No remote machines yet. Add one below, or run hc machine add <ssh-target> in a terminal (for example hc machine add dev@mac-mini). It shows up here once it is connected.',
  addMachine: 'Add remote machine',
  addTitle: 'Add a remote machine',
  target: 'Target',
  targetPlaceholder: 'vps, user@host or user@host:2222',
  targetHelp: 'How ssh reaches it: a Host from ~/.ssh/config, user@host or user@host:port. ssh must log in without a password prompt (keys or an agent).',
  name: 'Name (optional)',
  namePlaceholder: 'Defaults to the host',
  install: 'Install hc there automatically',
  installHelp: 'Copies this hc there when it has none or an older one.',
  temporary: 'Temporary machine',
  temporaryHelp: 'A short-lived sandbox for a task, shown apart from machines that stay.',
  advanced: 'Advanced',
  via: 'Reach it with a command (--via)',
  viaPlaceholder: 'ssh -p 2222 -i key user@ip',
  viaHelp: 'Used instead of ssh. It gets the line to run there as its last argument and must ask nothing. Needs a name.',
  session: 'hc session there (--session)',
  sessionPlaceholder: 'default',
  add: 'Add',
  adding: 'Adding…',
  cancel: 'Cancel',
  added: (name: string) => `Added ${name}`,
  needTarget: 'Enter a target, or a --via command.',
  viaNeedsName: '--via needs a name.',
  noDash: 'Cannot start with “-”.',
  test: 'Test',
  reconnect: 'Reconnect',
  testing: 'Testing…',
  testOk: (ms: number) => `Reachable · ${ms} ms`,
  gitOk: (v: string) => `Git ${v}`,
  gitMissing: 'Git missing',
  pmlibOk: (v: string) => `pmlib ${v}`,
  pmlibMissing: 'pmlib missing',
  login: 'Log in in terminal',
  loginOpened: (name: string) => `A terminal is running hc machine login ${name}. Finish there, then test again.`,
  update: 'Update hc',
  updating: 'Updating…',
  updated: (v: string) => `Updated to ${v}`,
  rename: 'Rename',
  renameSave: 'Save',
  renaming: 'Renaming…',
  remove: 'Remove',
  removing: 'Removing…',
  removeConfirm: (name: string) =>
    `Remove ${name}? dudu stops showing its projects and terminals; they keep running there. You can add it again later.`,
  removeYes: 'Remove',
  ownerOnly: 'Only the computer that runs these machines can add, rename, update or remove them.',
  proj: 'proj',
  temp: 'temp',
  localHost: 'Local Host',
  online: 'Online',
  env: 'Env',
  sync: 'Sync Now',
  syncing: 'Syncing…',
  synced: 'Synced all nodes',
  syncHint: 'Remote projects and terminals sync over hc tunnels',
  close: 'Close',
  state_connected: 'Connected',
  state_connecting: 'Connecting…',
  state_needs_login: 'Needs login',
  state_unreachable: 'Unreachable',
  err_hc_missing: 'hc is not installed on this computer.',
  err_timeout: 'It took too long to answer.',
  err_unreachable: 'Cannot reach it over ssh.',
  err_login_needed: 'It needs you to log in (a password or code).',
  err_auth_failed: 'ssh refused the login.',
  err_host_key: 'Its ssh host key is new or changed: confirm it in a terminal first.',
  err_machine_unknown: 'No machine by that name.',
  err_incompatible: 'Its hc is too old or incompatible: update hc there.',
  err_failed: 'It didn’t work.',
} satisfies Record<string, Entry>;

type Key = keyof typeof EN;

const ZH: Record<Key, Entry> = {
  title: 'Machines 节点与同步',
  subtitle: (connected: number, total: number) => `本机始终在线 · ${connected}/${total} 台远程节点已连接`,
  emptyHint:
    '尚未添加远程节点。可在下方添加，或在终端运行 hc machine add <ssh 目标>（如 hc machine add dev@mac-mini），连接后会自动出现在这里。',
  addMachine: '添加远程节点',
  addTitle: '添加远程节点',
  target: '目标',
  targetPlaceholder: 'vps、user@host 或 user@host:2222',
  targetHelp: 'ssh 如何连到它：~/.ssh/config 里的 Host、user@host 或 user@host:端口。ssh 需能免密登录（密钥或 agent）。',
  name: '名称（可选）',
  namePlaceholder: '默认用主机名',
  install: '自动安装 hc',
  installHelp: '对方没有 hc 或版本过旧时，把本机的 hc 复制过去。',
  temporary: '临时节点',
  temporaryHelp: '为某个任务临时开的沙盒，与常驻节点分开显示。',
  advanced: '高级选项',
  via: '用命令连接（--via）',
  viaPlaceholder: 'ssh -p 2222 -i key user@ip',
  viaHelp: '代替 ssh 使用：要在对方执行的命令行会作为最后一个参数传给它，且不能有交互提问。需要填写名称。',
  session: '对方的 hc 会话（--session）',
  sessionPlaceholder: 'default',
  add: '添加',
  adding: '添加中…',
  cancel: '取消',
  added: (name: string) => `已添加 ${name}`,
  needTarget: '请填写目标，或填写 --via 命令。',
  viaNeedsName: '使用 --via 时需要填写名称。',
  noDash: '不能以“-”开头。',
  test: '测试',
  reconnect: '重连',
  testing: '测试中…',
  testOk: (ms: number) => `可连通 · ${ms} ms`,
  gitOk: (v: string) => `Git ${v}`,
  gitMissing: '缺少 Git',
  pmlibOk: (v: string) => `pmlib ${v}`,
  pmlibMissing: '缺少 pmlib',
  login: '在终端登录',
  loginOpened: (name: string) => `已在终端运行 hc machine login ${name}，完成后再点测试。`,
  update: '更新 hc',
  updating: '更新中…',
  updated: (v: string) => `已更新到 ${v}`,
  rename: '重命名',
  renameSave: '保存',
  renaming: '重命名中…',
  remove: '移除',
  removing: '移除中…',
  removeConfirm: (name: string) =>
    `移除 ${name}？dudu 不再显示它的项目和终端，它们仍在那台机器上运行，之后可以再添加回来。`,
  removeYes: '确认移除',
  ownerOnly: '只有运行这些节点的那台电脑可以添加、重命名、更新或移除它们。',
  proj: '项目',
  temp: '临时',
  localHost: 'Local Host · 本机',
  online: '在线',
  env: '本机环境',
  sync: '立即同步',
  syncing: '同步中…',
  synced: '已同步全部节点状态',
  syncHint: '通过 hc 隧道自动聚合远程项目与终端',
  close: '关闭',
  state_connected: '在线',
  state_connecting: '连接中…',
  state_needs_login: '需登录',
  state_unreachable: '不可达',
  err_hc_missing: '本机未安装 hc。',
  err_timeout: '等待响应超时。',
  err_unreachable: '无法通过 ssh 连到它。',
  err_login_needed: '需要登录（输入密码或验证码）。',
  err_auth_failed: 'ssh 拒绝了登录。',
  err_host_key: '它的 ssh 主机密钥是新的或已变化：请先在终端确认。',
  err_machine_unknown: '没有这个名称的节点。',
  err_incompatible: '对方的 hc 过旧或不兼容：请更新那边的 hc。',
  err_failed: '操作失败。',
};

export const MACHINE_STRINGS: Record<Lang, Record<Key, Entry>> = { en: EN, zh: ZH };

export function mt(lang: Lang | string | null | undefined, key: Key, ...args: unknown[]): string {
  const table = lang === 'zh' ? ZH : EN;
  const entry = table[key] ?? EN[key];
  return typeof entry === 'function' ? (entry as (...a: unknown[]) => string)(...args) : entry;
}

/** The state pill's label. */
export function machineStateLabel(state: string | null | undefined, lang: Lang | string): string {
  switch (state) {
    case 'connected':
    case 'connecting':
    case 'needs_login':
      return mt(lang, `state_${state}` as Key);
    default:
      return mt(lang, 'state_unreachable');
  }
}

/** A short, plain sentence for an error, then hc's own message and hint. */
export function machineErrorText(error: HcMachineError | null | undefined, lang: Lang | string): string {
  if (!error) return '';
  const known = `err_${error.kind}` as Key;
  const lead = known in EN ? mt(lang, known) : mt(lang, 'err_failed');
  const detail = [error.message, error.hint].map((s) => (s ?? '').trim()).filter(Boolean);
  const unique = detail.filter((d, i) => detail.indexOf(d) === i && d !== lead);
  return [lead, ...unique].join(' · ');
}

/** The machine wants a person to log in: its state says so, or the last test or call did. */
export function machineNeedsLogin(state: string | null | undefined, error?: HcMachineError | null): boolean {
  return state === 'needs_login' || error?.kind === 'login_needed' || error?.kind === 'auth_failed';
}

/** A one-line summary of a test: round trip, git and pmlib there. */
export function machineTestSummary(test: HcMachineTestResult, lang: Lang | string): string {
  if (!test.reachable) return machineErrorText(test.error, lang);
  const parts = [mt(lang, 'testOk', test.latencyMs ?? 0)];
  parts.push(test.git ? mt(lang, 'gitOk', test.git.replace(/^git version\s*/i, '')) : mt(lang, 'gitMissing'));
  parts.push(test.pmlib ? mt(lang, 'pmlibOk', test.pmlib) : mt(lang, 'pmlibMissing'));
  return parts.join(' · ');
}

export interface MachineAddForm {
  target: string;
  name: string;
  install: boolean;
  temporary: boolean;
  via: string;
  session: string;
}

export const EMPTY_MACHINE_ADD_FORM: MachineAddForm = {
  target: '',
  name: '',
  install: true,
  temporary: false,
  via: '',
  session: '',
};

/** The form's input for `hc machine add`, or what is wrong with it. */
export function machineAddInput(
  form: MachineAddForm,
  lang: Lang | string,
): { input: HcMachineAddInput; error: null } | { input: null; error: string } {
  const target = form.target.trim();
  const name = form.name.trim();
  const via = form.via.trim();
  const session = form.session.trim();
  if (!target && !via) return { input: null, error: mt(lang, 'needTarget') };
  if (via && !name) return { input: null, error: mt(lang, 'viaNeedsName') };
  if ([target, name, session].some((v) => v.startsWith('-'))) return { input: null, error: mt(lang, 'noDash') };
  return {
    input: {
      target,
      name: name || null,
      install: form.install,
      temporary: form.temporary,
      via: via || null,
      session: session || null,
    },
    error: null,
  };
}

/** The name a renamed machine gets, or null when there is nothing to do or it is invalid. */
export function cleanMachineRename(current: string, next: string): string | null {
  const value = next.trim();
  if (!value || value === current || value.startsWith('-') || /\s/.test(value)) return null;
  return value;
}
