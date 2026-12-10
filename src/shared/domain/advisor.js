// GENERATED from shared/domain/advisor.js@7803473784c1 — DO NOT EDIT DIRECTLY
export const DEFAULT_ADVISOR_MAX_CALLS = 2;
export const ADVISOR_MAX_CALLS_MIN = 1;
export const ADVISOR_MAX_CALLS_MAX = 20;
export const ADVISOR_PROFILE_INHERIT = '__inherit__';
export const ADVISOR_PROFILE_OFF = '__off__';

export function normalizeAdvisorProfileValue(raw) {
  const value = String(raw ?? '').trim();
  return /^(off|none)$/i.test(value) ? '' : value;
}

// Reads must preserve positive integers written by older, unbounded clients.
export function readAdvisorMaxCalls(raw) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * @param {{ scope?: 'global' | 'project', slug?: string | null, projectSlug?: string | null,
 *   machine?: string | null, profile?: string | null, maxCalls?: number | string | null,
 *   previousMaxCalls?: number | null, show?: boolean, clear?: boolean, force?: boolean, json?: boolean }} options
 */
export function buildAdviseConfigArgv({
  scope = 'project', slug, projectSlug = slug, machine = '', profile,
  maxCalls, previousMaxCalls, show = false, clear = false, force = false, json = true,
} = {}) {
  const argv = ['advise', 'config'];
  const project = scope === 'project';
  if (project) {
    let target = String(projectSlug ?? '').trim();
    const prefix = String(machine ?? '').trim().replace(/^\/+|\/+$/g, '') + '/';
    while (prefix.length > 1 && target.startsWith(prefix) && target.length > prefix.length) {
      target = target.slice(prefix.length);
    }
    if (!target) throw new Error('buildAdviseConfigArgv requires slug for project scope');
    argv.push('--project', target);
  }

  const calls = readAdvisorMaxCalls(maxCalls);
  const off = profile === ADVISOR_PROFILE_OFF;
  if (clear || (project && profile === ADVISOR_PROFILE_INHERIT) ||
      (!project && off && calls === DEFAULT_ADVISOR_MAX_CALLS)) {
    argv.push('--clear');
  } else if (show) {
    argv.push('--show');
  } else {
    if (profile != null) argv.push('--profile', off ? 'off' : normalizeAdvisorProfileValue(profile) || 'off');
    // Omitting an unchanged legacy value preserves the backend field during a profile edit.
    const keepLegacy = calls > ADVISOR_MAX_CALLS_MAX && calls === readAdvisorMaxCalls(previousMaxCalls);
    if (maxCalls != null && !keepLegacy && !(project && off)) {
      argv.push('--max-calls', String(Math.min(calls ?? DEFAULT_ADVISOR_MAX_CALLS, ADVISOR_MAX_CALLS_MAX)));
    }
    if (force) argv.push('--force');
  }
  if (json) argv.push('--json');
  return argv;
}
