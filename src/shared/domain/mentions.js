// GENERATED from shared/domain/mentions.js@da60d9162b0e — DO NOT EDIT DIRECTLY
// Both the inline composer and the pending-chip reader recognize these Markdown targets.
// Keep the encoded target and original offsets for host-specific validation and replacements.
export const MENTION_SCHEMES = Object.freeze(['thread', 'library', 'file', 'session']);
const LINK = new RegExp(String.raw`\[([^\[\]\n]+)\]\((${MENTION_SCHEMES.join('|')}):([^)\s]+)\)`, 'g');

export function extractMentionLinks(text) {
  return Array.from(String(text ?? '').matchAll(LINK), match => ({
    start: match.index,
    end: match.index + match[0].length,
    raw: match[0],
    label: match[1],
    scheme: match[2],
    rawTarget: match[3],
  }));
}
