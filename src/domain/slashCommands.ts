import { SLASH_COMMANDS as sharedCommands, detectSlashTrigger } from '../shared/domain/slash.js';
import { type Lang, normalizeLang, t } from './i18n';

export type SlashCommandName = 'advisor' | 'advise';

export type SlashCommandMode = 'action' | 'argument';

export interface SlashCommandDef {
  readonly name: SlashCommandName;
  readonly command: `/${SlashCommandName}`;
  readonly mode: SlashCommandMode;
  readonly aliases?: readonly string[];
  readonly keywords?: readonly string[];
  readonly argPlaceholderKey?: string;
  readonly descriptionKey: string;
  readonly badgeKey: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = sharedCommands;

export interface SlashCommandTrigger {
  start: number;
  end: number;
  query: string;
}

export { detectSlashTrigger };

function isSubsequence(needle: string, hay: string): boolean {
  if (!needle) return true;
  if (needle.length > hay.length) return false;
  let j = 0;
  for (let i = 0; i < hay.length && j < needle.length; i++) {
    if (hay[i] === needle[j]) j++;
  }
  return j === needle.length;
}

export function filterSlashCommands(
  query: string,
  commands: readonly SlashCommandDef[] = SLASH_COMMANDS,
): SlashCommandDef[] {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [...commands];

  const scored: Array<{ cmd: SlashCommandDef; score: number }> = [];
  for (const cmd of commands) {
    const nameLow = cmd.name.toLowerCase();
    let score = 0;
    if (nameLow === q) {
      score = 1000;
    } else if (nameLow.startsWith(q)) {
      score = 800;
    } else if (nameLow.includes(q)) {
      score = 600;
    } else if (cmd.aliases?.some((a) => a.toLowerCase().startsWith(q))) {
      score = 500;
    } else if (cmd.keywords?.some((k) => k.toLowerCase().includes(q))) {
      score = 350;
    } else if (q.length >= 2 && isSubsequence(q, nameLow)) {
      score = 200;
    }
    if (score > 0) {
      scored.push({ cmd, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.cmd);
}

export function applySlashCompletion(
  text: string,
  trigger: SlashCommandTrigger,
  cmd: SlashCommandDef,
): { text: string; cursorIndex: number } {
  if (cmd.mode === 'action') {
    return { text: '', cursorIndex: 0 };
  }
  const str = String(text ?? '');
  const before = str.slice(0, trigger.start);
  const after = str.slice(trigger.end);
  const trailingSpace = after.startsWith(' ') ? '' : ' ';
  const inserted = `${cmd.command}${trailingSpace}`;
  const nextText = `${before}${inserted}${after}`;
  const nextCursor = before.length + cmd.command.length + 1;
  return {
    text: nextText,
    cursorIndex: Math.min(nextCursor, nextText.length),
  };
}

export type ParsedSlashCommand =
  | { kind: 'advisor'; rawArgs: string }
  | { kind: 'advise'; question: string };

/**
 * Parses submitted composer text to detect executable slash commands (`/advisor`, `/advise <question>`).
 * Returns `null` for ordinary messages (including paths like `/Users/foo/bar.ts`).
 */
export function parseSlashSubmission(text: string): ParsedSlashCommand | null {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  const command = SLASH_COMMANDS.find(cmd => cmd.name === name || cmd.aliases?.includes(name));
  if (!command) return null;
  const args = (match[2] ?? '').trim();
  return command.name === 'advise' ? { kind: 'advise', question: args } : { kind: 'advisor', rawArgs: args };
}

export function slashCommandUsage(cmd: SlashCommandDef, lang: Lang | string = 'en'): string {
  const resolved = normalizeLang(lang);
  if (cmd.argPlaceholderKey) {
    return `${cmd.command} ${t(resolved, cmd.argPlaceholderKey)}`;
  }
  return cmd.command;
}
