// GENERATED from shared/tokens/status.js@0329e9a3fb1b — DO NOT EDIT DIRECTLY
// Shared semantic status metadata table (`STATUS_META`).
// Consumed by Sidebar, Board, Threads, Conversation QuestionCard, and Mobile so every client
// agrees on color role, pill background/border alpha, indicator shape, pulse flag, and i18n label key.

export const STATUS_KEYS = Object.freeze([
  'working',
  'blocked',
  'review',
  'done',
  'paused',
  'proposed',
  'archived',
  'offline',
]);

/**
 * @typedef {Object} StatusMeta
 * @property {string} key
 * @property {'working' | 'blocked' | 'accent' | 'done' | 'muted' | 'dim'} colorRole
 * @property {string} fallbackRole
 * @property {{ dark: number, light: number }} bgAlpha
 * @property {{ dark: number, light: number }} borderAlpha
 * @property {'solid' | 'ring' | 'hollow' | 'check' | 'pause' | 'dash'} dot
 * @property {boolean} pulse
 * @property {string} icon
 * @property {string} labelKey
 * @property {{ en: string, zh: string }} labels
 */

/** @type {Readonly<Record<string, Readonly<StatusMeta>>>} */
export const STATUS_META = Object.freeze({
  working: Object.freeze({
    key: 'working',
    colorRole: 'working',
    fallbackRole: 'ansi2',
    bgAlpha: Object.freeze({ dark: 0.14, light: 0.11 }),
    borderAlpha: Object.freeze({ dark: 0.30, light: 0.26 }),
    dot: 'solid',
    pulse: true,
    icon: 'spinner',
    labelKey: 'working',
    labels: Object.freeze({ en: 'Working', zh: '在干活' }),
  }),
  blocked: Object.freeze({
    key: 'blocked',
    colorRole: 'blocked',
    fallbackRole: 'ansi3',
    bgAlpha: Object.freeze({ dark: 0.16, light: 0.12 }),
    borderAlpha: Object.freeze({ dark: 0.36, light: 0.30 }),
    dot: 'solid',
    pulse: false,
    icon: 'alert',
    labelKey: 'blocked',
    labels: Object.freeze({ en: 'Needs you', zh: '等你' }),
  }),
  review: Object.freeze({
    key: 'review',
    colorRole: 'accent',
    fallbackRole: 'ansi4',
    bgAlpha: Object.freeze({ dark: 0.15, light: 0.11 }),
    borderAlpha: Object.freeze({ dark: 0.34, light: 0.28 }),
    dot: 'ring',
    pulse: false,
    icon: 'eye',
    labelKey: 'review',
    labels: Object.freeze({ en: 'In review', zh: '审查中' }),
  }),
  done: Object.freeze({
    key: 'done',
    colorRole: 'done',
    fallbackRole: 'ansi2',
    bgAlpha: Object.freeze({ dark: 0.13, light: 0.10 }),
    borderAlpha: Object.freeze({ dark: 0.28, light: 0.24 }),
    dot: 'check',
    pulse: false,
    icon: 'check',
    labelKey: 'done',
    labels: Object.freeze({ en: 'Done', zh: '已完成' }),
  }),
  paused: Object.freeze({
    key: 'paused',
    colorRole: 'muted',
    fallbackRole: 'dim',
    bgAlpha: Object.freeze({ dark: 0.10, light: 0.08 }),
    borderAlpha: Object.freeze({ dark: 0.24, light: 0.20 }),
    dot: 'pause',
    pulse: false,
    icon: 'pause',
    labelKey: 'paused',
    labels: Object.freeze({ en: 'Paused', zh: '已暂停' }),
  }),
  proposed: Object.freeze({
    key: 'proposed',
    colorRole: 'muted',
    fallbackRole: 'dim',
    bgAlpha: Object.freeze({ dark: 0.09, light: 0.07 }),
    borderAlpha: Object.freeze({ dark: 0.24, light: 0.22 }),
    dot: 'hollow',
    pulse: false,
    icon: 'circle',
    labelKey: 'proposed',
    labels: Object.freeze({ en: 'Proposed', zh: '待派发' }),
  }),
  archived: Object.freeze({
    key: 'archived',
    colorRole: 'dim',
    fallbackRole: 'muted',
    bgAlpha: Object.freeze({ dark: 0.08, light: 0.06 }),
    borderAlpha: Object.freeze({ dark: 0.20, light: 0.18 }),
    dot: 'dash',
    pulse: false,
    icon: 'archive',
    labelKey: 'archived',
    labels: Object.freeze({ en: 'Archived', zh: '已归档' }),
  }),
  offline: Object.freeze({
    key: 'offline',
    colorRole: 'dim',
    fallbackRole: 'muted',
    bgAlpha: Object.freeze({ dark: 0.09, light: 0.07 }),
    borderAlpha: Object.freeze({ dark: 0.22, light: 0.20 }),
    dot: 'hollow',
    pulse: false,
    icon: 'unplug',
    labelKey: 'disconnected',
    labels: Object.freeze({ en: 'Disconnected', zh: '已断开' }),
  }),
});

const STATUS_ALIASES = Object.freeze({
  in_progress: 'working',
  running: 'working',
  active: 'working',
  waiting: 'blocked',
  error: 'blocked',
  reviewing: 'review',
  merged: 'done',
  released: 'done',
  completed: 'done',
  abandoned: 'archived',
  cancelled: 'archived',
  disconnected: 'offline',
  idle: 'paused',
  unknown: 'offline',
});

/**
 * Look up semantic status metadata, normalizing ledger/live aliases
 * (e.g. `in_progress` -> `working`, `merged` -> `done`, `error` -> `blocked`).
 *
 * @param {string | null | undefined} status
 * @returns {Readonly<StatusMeta>}
 */
export function getStatusMeta(status) {
  const raw = String(status || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(STATUS_META, raw)) {
    return STATUS_META[raw];
  }
  const alias = STATUS_ALIASES[raw];
  if (alias && Object.prototype.hasOwnProperty.call(STATUS_META, alias)) {
    return STATUS_META[alias];
  }
  return STATUS_META.offline;
}

/**
 * Resolve the concrete color token from any host theme for a given status.
 *
 * @param {string | null | undefined} status
 * @param {Record<string, string> | null | undefined} theme
 * @returns {string}
 */
export function resolveStatusColor(status, theme) {
  const meta = getStatusMeta(status);
  if (!theme || typeof theme !== 'object') return '';
  return (
    theme[meta.colorRole] ||
    theme[meta.fallbackRole] ||
    theme.muted ||
    theme.foreground ||
    ''
  );
}
