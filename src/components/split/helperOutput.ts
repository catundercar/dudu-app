import type {
  HcReadResult,
  HelperSessionQuery,
  HelperSessionResponse,
  LocalFileBase64,
} from '../../bridge/types';
import { type Lang, normalizeSessionKind, type ProjectHelperItem, t } from '../../domain';

export type HelperOutputSource = 'transcript' | 'terminal' | 'helper-file' | 'helper-record';

export interface HelperOutputData {
  text: string;
  source: HelperOutputSource;
  prompt: string;
  items?: unknown[];
  from?: number;
  earlier?: boolean;
  sessionId?: string;
  sessionKind?: string;
  conclusionText?: string;
  conclusionSource?: 'helper-file' | 'helper-record';
  waitingForTranscript?: boolean;
}

export const HELPER_RESULT_MAX_BYTES = 512 * 1024;

const AGENT_HELPER_KINDS = new Set([
  'agy',
  'antigravity',
  'claude',
  'claude-code',
  'claude_code',
  'codex',
  'openai-codex',
  'pi',
]);

const SHELL_HELPER_KINDS = new Set([
  'shell',
  'sh',
  'bash',
  'zsh',
  'fish',
  'exec',
  'cmd',
  'powershell',
  'pwsh',
]);

// eslint-disable-next-line no-control-regex
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ANSI_ESC_SINGLE_RE = /\x1b[@-Z\\-_]/g;
const WIDE_RULE_LINE_RE = /^([ \t]*)([─━═_=\-~·•])\2{31,}([ \t]*)$/;

export function normalizeHelperKind(raw: string | undefined | null): string {
  return normalizeSessionKind(raw);
}

export function isAgentHelperKind(raw: string | undefined | null): boolean {
  const k = normalizeHelperKind(raw);
  return k.length > 0 && AGENT_HELPER_KINDS.has(k);
}

export function isShellHelperKind(raw: string | undefined | null): boolean {
  const k = normalizeHelperKind(raw);
  return k.length > 0 && SHELL_HELPER_KINDS.has(k);
}

/**
 * Returns true when this helper can have a structured agent transcript (agy/claude/codex/pi).
 * Explicit shell/exec kinds return false so they skip transcript discovery and render terminal output.
 */
export function isAgentHelperItem(item: ProjectHelperItem | null | undefined): boolean {
  if (!item) return false;
  const rawKind = item.record?.session?.kind || item.record?.kind || item.kind || '';
  if (isShellHelperKind(rawKind)) return false;
  if (isAgentHelperKind(rawKind)) return true;
  if (String(item.record?.mode ?? '').trim().toLowerCase() === 'shell') return false;
  // When kind is omitted on an unrecorded live helper, still allow lookup if we have a name or model badge
  return Boolean(item.name || item.record?.result || item.modelBadge);
}

/**
 * Cleans raw terminal fallback text: strips leaked ANSI escape codes and clamps ultra-wide
 * separator rules (e.g. 80-col `____` / `────` bars) so narrow panes never wrap stray overflow chars.
 */
export function sanitizeHelperTerminalText(raw: string): string {
  const cleaned = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_SINGLE_RE, '');
  const lines = cleaned.split('\n').map((line) => {
    const trimmedRight = line.replace(/[ \t]+$/, '');
    const m = WIDE_RULE_LINE_RE.exec(trimmedRight);
    if (m) {
      return `${m[1]}${m[2].repeat(28)}`;
    }
    return trimmedRight;
  });
  while (lines.length > 0 && !lines[0].trim()) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join('\n');
}

export function stripRemoteOwnerPrefix(
  raw: string | undefined | null,
  machine?: string | null,
): string {
  const clean = String(raw ?? '').trim();
  if (!clean) return '';
  const m = String(machine ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (m && clean.startsWith(`${m}/`)) {
    return clean.slice(m.length + 1).trim();
  }
  if (clean.includes('/')) {
    return (clean.split('/').pop() || clean).trim();
  }
  return clean;
}

export function buildHelperSessionQuery(opts: {
  item: ProjectHelperItem | null;
  projectSlug?: string | null;
  repo?: string | null;
  machine?: string | null;
  before?: number;
  limit?: number;
}): HelperSessionQuery | null {
  const item = opts.item;
  if (!item) return null;
  const rec = item.record ?? null;
  const name = String(rec?.name ?? item.name ?? '').trim();
  const result = String(rec?.result ?? '').trim();
  const session = rec?.session;
  if (!name && !result && !session?.id && !session?.path) return null;

  const rawKind = String(session?.kind ?? rec?.kind ?? item.kind ?? '').trim();
  if (isShellHelperKind(rawKind)) return null;

  const slug = stripRemoteOwnerPrefix(rec?.project ?? opts.projectSlug, opts.machine)
    .replace(/^pm-/, '')
    .trim();
  const rawOwner = rec?.owner ?? (item.taskId ? item.taskId : slug ? `pm-${slug}` : '');
  const owner = stripRemoteOwnerPrefix(rawOwner, opts.machine);
  const cwd = String(rec?.cwd ?? opts.repo ?? '').trim();
  const started = String(rec?.started ?? item.started ?? '').trim();
  const startedTs =
    typeof rec?.started_ts === 'number' && Number.isFinite(rec.started_ts) && rec.started_ts > 0
      ? rec.started_ts
      : undefined;

  return {
    name,
    owner: owner || null,
    project: slug || null,
    kind: normalizeHelperKind(rawKind) || null,
    cwd: cwd || null,
    result: result || null,
    started: started || null,
    startedTs: startedTs ?? null,
    session:
      session && (session.id || session.path)
        ? {
            kind: normalizeHelperKind(session.kind) || null,
            id: session.id ?? null,
            path: session.path ?? null,
          }
        : null,
    before: opts.before && opts.before > 0 ? opts.before : null,
    limit: opts.limit ?? 80,
    machine: opts.machine ?? null,
  };
}

export function qualifyHelperTerminalAddress(
  machine: string | undefined,
  rawAddr: string | undefined,
): string {
  const clean = String(rawAddr ?? '').trim().replace(/^hc:/, '').trim();
  if (!clean) return '';
  const m = String(machine ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!m) return clean;
  let bare = clean;
  const prefix = `${m}/`;
  while (bare.startsWith(prefix) && bare.length > prefix.length) {
    bare = bare.slice(prefix.length);
  }
  return bare.includes('/') ? bare : `${m}/${bare}`;
}

export function decodeBase64Utf8(b64: string): string | null {
  try {
    const clean = String(b64 ?? '').replace(/\s+/g, '');
    if (!clean) return '';
    let bytes: Uint8Array;
    if (typeof atob === 'function') {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(clean, 'base64'));
    } else {
      return null;
    }
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    return String.fromCharCode(...bytes);
  } catch {
    return null;
  }
}

export function isHelperResultFilePath(rawResult: string): boolean {
  const clean = rawResult.trim();
  return (
    clean.length > 0 &&
    /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(clean) &&
    /\.(?:md|txt|log)$/i.test(clean)
  );
}

export function helperOutputExcerpt(item: ProjectHelperItem): string {
  const rec = item.record;
  if (!rec) return '';
  const summary = String(rec.summary ?? '').trim();
  if (summary) return summary.replace(/\s+/g, ' ');
  const result = String(rec.result ?? '').trim();
  if (result && !isHelperResultFilePath(result)) {
    return result.replace(/\s+/g, ' ');
  }
  const prompt = String(rec.prompt ?? '').trim();
  if (prompt) return prompt.replace(/\s+/g, ' ');
  return '';
}

export function formatHelperStateLabel(item: ProjectHelperItem, lang: Lang): string {
  if (item.active) {
    if (item.status === 'blocked') return t(lang, 'blocked');
    if (item.status === 'working') return t(lang, 'working');
    if (item.status === 'idle') return t(lang, 'idle');
    if (item.status === 'done') return t(lang, 'done');
    return t(lang, 'working');
  }
  const raw = String(item.record?.status ?? '').trim().toLowerCase();
  if (raw === 'timeout' || raw === 'timed_out') return lang === 'zh' ? '已超时' : 'Timed out';
  if (raw === 'stopped' || raw === 'cancelled' || raw === 'canceled') {
    return lang === 'zh' ? '已停止' : 'Stopped';
  }
  if (raw === 'failed' || raw === 'error') return lang === 'zh' ? '失败' : 'Failed';
  if (item.status === 'done' || raw === 'done') return t(lang, 'done');
  return lang === 'zh' ? '已结束' : 'Ended';
}

export interface LoadHelperDetailOptions {
  item: ProjectHelperItem | null;
  terminalAddress: string;
  machine?: string | null;
  projectSlug?: string | null;
  repo?: string | null;
  lines?: number;
  before?: number;
  limit?: number;
  pmHelperSession?: (query: HelperSessionQuery) => Promise<HelperSessionResponse>;
  hcRead: (terminal: string, lines?: number) => Promise<HcReadResult>;
  readLocalFileBase64?: (
    path: string,
    machine?: string | null,
    maxBytes?: number,
  ) => Promise<LocalFileBase64>;
  maxBytes?: number;
}

/**
 * Loads a Helper's display output:
 * 1. For Agent helpers (agy/claude/codex/pi), queries `pmHelperSession` for structured
 *    conversation transcript items (identical schema to normal worker threads). When finished
 *    or when a conclusion report exists, also loads the conclusion markdown alongside it.
 * 2. When the helper is a pure shell/exec command OR its transcript has not produced its first
 *    turn yet, falls back to reading its live terminal via `hcRead(addr, 120)` (sanitized so
 *    wide separator rules don't overflow).
 * 3. When offline/ended without a transcript, reads the helper's `result` file via
 *    `readLocalFileBase64`, then inline `result` / `summary` from the ledger record.
 */
export async function loadHelperDetailOutput(
  opts: LoadHelperDetailOptions,
): Promise<{ data: HelperOutputData | null; error: string }> {
  const rec = opts.item?.record ?? null;
  const prompt = String(rec?.prompt ?? '').trim();
  const rawResult = String(rec?.result ?? '').trim();
  const rawSummary = String(rec?.summary ?? '').trim();
  const resultIsFile = isHelperResultFilePath(rawResult);
  const targetAddr = String(opts.terminalAddress ?? '').trim();
  const lines = opts.lines ?? 120;
  const maxBytes = opts.maxBytes ?? HELPER_RESULT_MAX_BYTES;

  const loadFallbackConclusion = async (): Promise<HelperOutputData | null> => {
    if (resultIsFile && typeof opts.readLocalFileBase64 === 'function') {
      try {
        const rawFile = await opts.readLocalFileBase64(rawResult, opts.machine, maxBytes);
        if (rawFile?.dataBase64) {
          const decoded = decodeBase64Utf8(rawFile.dataBase64);
          if (decoded && decoded.trim()) {
            return { text: decoded.trim(), source: 'helper-file', prompt };
          }
        }
      } catch {
        /* fall through to summary/result text */
      }
    }
    // Never treat an uncreated result file path as conclusion body text.
    const inlineText = resultIsFile ? rawSummary : rawResult || rawSummary;
    if (inlineText) {
      return { text: inlineText, source: 'helper-record', prompt };
    }
    return null;
  };

  let waitingForTranscript = false;
  let sessionError = '';

  if (typeof opts.pmHelperSession === 'function' && isAgentHelperItem(opts.item)) {
    const query = buildHelperSessionQuery({
      item: opts.item,
      projectSlug: opts.projectSlug,
      repo: opts.repo,
      machine: opts.machine,
      before: opts.before,
      limit: opts.limit,
    });
    if (query) {
      try {
        const sess = await opts.pmHelperSession(query);
        const items = Array.isArray(sess?.items) ? sess.items : [];
        if (sess?.found && items.length > 0) {
          const shouldLoadConclusion =
            !opts.item?.active || Boolean(rawSummary) || Boolean(resultIsFile);
          const conclusion = shouldLoadConclusion ? await loadFallbackConclusion() : null;
          const conclusionText = conclusion?.text?.trim() || '';
          const conclusionSource =
            conclusion?.source === 'helper-file' || conclusion?.source === 'helper-record'
              ? conclusion.source
              : undefined;
          return {
            data: {
              text: conclusionText,
              source: 'transcript',
              prompt,
              items,
              from: Math.max(0, Number(sess.from) || 0),
              earlier: Boolean(sess.earlier),
              sessionId: sess.id,
              sessionKind: sess.kind,
              ...(conclusionText ? { conclusionText, conclusionSource } : {}),
            },
            error: '',
          };
        }
        if (targetAddr && (!sess?.found || items.length === 0)) {
          waitingForTranscript = sess?.reason !== 'unsupported_kind';
        }
      } catch (err) {
        sessionError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  if (targetAddr) {
    try {
      const screen = await opts.hcRead(targetAddr, lines);
      const text = sanitizeHelperTerminalText(String(screen?.text ?? ''));
      if (text.trim().length > 0) {
        return {
          data: {
            text,
            source: 'terminal',
            prompt,
            ...(waitingForTranscript ? { waitingForTranscript: true } : {}),
          },
          error: '',
        };
      }
      const fb = await loadFallbackConclusion();
      if (fb) {
        return { data: fb, error: '' };
      }
      return {
        data: {
          text: '',
          source: 'terminal',
          prompt,
          ...(waitingForTranscript ? { waitingForTranscript: true } : {}),
        },
        error: '',
      };
    } catch (err) {
      const fb = await loadFallbackConclusion();
      if (fb) {
        return { data: fb, error: '' };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return { data: null, error: msg || sessionError };
    }
  }

  const fb = await loadFallbackConclusion();
  if (fb) {
    return { data: fb, error: '' };
  }
  return {
    data: { text: '', source: 'helper-record', prompt },
    error: '',
  };
}
