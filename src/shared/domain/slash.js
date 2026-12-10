// GENERATED from shared/domain/slash.js@e9789a55b18d — DO NOT EDIT DIRECTLY
export const SLASH_COMMANDS = Object.freeze([
  Object.freeze({
    name: 'advisor',
    command: '/advisor',
    mode: 'action',
    icon: 'advisor',
    badgeKey: 'slashBadgeConfig',
    keywords: Object.freeze(['config', 'model', 'setting', '顾问', '配置', '模型']),
    aliases: Object.freeze(['config-advisor', 'advisor-config', 'adv-config', '顾问']),
    labelKey: 'slashAdvisorLabel',
    descriptionKey: 'slashAdvisorDesc',
    usage: '/advisor',
    usageZh: '/advisor',
  }),
  Object.freeze({
    name: 'advise',
    command: '/advise',
    mode: 'argument',
    icon: 'spark',
    badgeKey: 'slashBadgeAsk',
    argPlaceholderKey: 'slashAdviseArgPlaceholder',
    keywords: Object.freeze(['ask', 'consult', 'review', '顾问', '咨询', '请教']),
    aliases: Object.freeze(['ask', 'ask-advisor', 'consult', '咨询']),
    labelKey: 'slashAdviseLabel',
    descriptionKey: 'slashAdviseDesc',
    usage: '/advise <question>',
    usageZh: '/advise <问题>',
  }),
]);

// Horizontal indentation is allowed on the first line. Replace the entire command token
// when completing in its middle, and leave pasted filesystem paths alone.
/**
 * @param {string} text
 * @param {number} [cursor]
 * @param {{ dismissedAt?: number | null, tokens?: Array<{range?: {start: number, end: number}}> }} [options]
 */
export function detectSlashTrigger(text, cursor, { dismissedAt = null, tokens = [] } = {}) {
  const str = String(text ?? '');
  const end = Number.isFinite(cursor) ? Math.max(0, Math.min(Math.floor(cursor), str.length)) : str.length;
  const match = /^([ \t]*)\/([\p{L}\p{N}_-]*)$/u.exec(str.slice(0, end));
  if (!match) return null;
  const start = match[1].length;
  const suffix = /^\S*/.exec(str.slice(end))[0];
  if (suffix.includes('/') || dismissedAt === start) return null;
  const tokenEnd = end + suffix.length;
  if (tokens.some(span => span?.range?.start < tokenEnd && span?.range?.end > start)) return null;
  return { start, end: tokenEnd, query: match[2] };
}
