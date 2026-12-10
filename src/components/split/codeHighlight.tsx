import React, { useMemo, useState } from 'react';
import { Check, Copy, WrapText } from 'lucide-react';
import {
  highlightSegments,
  type Lang,
  quickCodeLanguageLabel,
} from '../../domain';
import { copyTextToClipboard } from '../../domain/clipboard';

const CODE_KEYWORD_SETS: Record<string, Set<string>> = {
  python: new Set([
    'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'try', 'except', 'finally',
    'with', 'as', 'import', 'from', 'in', 'not', 'and', 'or', 'is', 'None', 'True', 'False',
    'async', 'await', 'yield', 'lambda', 'pass', 'break', 'continue', 'raise', 'assert', 'global', 'nonlocal',
  ]),
  js: new Set([
    'function', 'const', 'let', 'var', 'return', 'if', 'else', 'for', 'while', 'switch', 'case',
    'default', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends',
    'import', 'export', 'from', 'as', 'async', 'await', 'typeof', 'instanceof', 'void', 'null',
    'undefined', 'true', 'false', 'type', 'interface', 'enum', 'implements', 'readonly', 'public', 'private',
  ]),
  rust: new Set([
    'fn', 'let', 'mut', 'const', 'pub', 'struct', 'enum', 'impl', 'trait', 'for', 'in', 'while',
    'loop', 'if', 'else', 'match', 'return', 'use', 'mod', 'crate', 'self', 'Self', 'super',
    'async', 'await', 'where', 'type', 'true', 'false', 'Some', 'None', 'Ok', 'Err', 'move', 'ref',
  ]),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'local', 'export', 'return', 'exit', 'echo', 'set', 'unset', 'true', 'false',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'GROUP', 'BY',
    'ORDER', 'LIMIT', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE',
    'AS', 'AND', 'OR', 'NOT', 'NULL', 'IN', 'IS', 'DISTINCT', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  ]),
};

function resolveKeywordGroup(codeLang: string): {
  keywords: Set<string>;
  hashComment: boolean;
  slashComment: boolean;
} {
  if (codeLang === 'python' || codeLang === 'ruby' || codeLang === 'yaml' || codeLang === 'toml') {
    return { keywords: CODE_KEYWORD_SETS.python, hashComment: true, slashComment: false };
  }
  if (codeLang === 'shell' || codeLang === 'bash' || codeLang === 'zsh' || codeLang === 'fish') {
    return { keywords: CODE_KEYWORD_SETS.shell, hashComment: true, slashComment: false };
  }
  if (codeLang === 'rust') {
    return { keywords: CODE_KEYWORD_SETS.rust, hashComment: false, slashComment: true };
  }
  if (codeLang === 'sql') {
    return { keywords: CODE_KEYWORD_SETS.sql, hashComment: false, slashComment: false };
  }
  if (
    codeLang === 'typescript' ||
    codeLang === 'tsx' ||
    codeLang === 'javascript' ||
    codeLang === 'jsx' ||
    codeLang === 'java' ||
    codeLang === 'go' ||
    codeLang === 'swift' ||
    codeLang === 'kotlin' ||
    codeLang === 'c' ||
    codeLang === 'cpp' ||
    codeLang === 'csharp'
  ) {
    return { keywords: CODE_KEYWORD_SETS.js, hashComment: false, slashComment: true };
  }
  return { keywords: new Set<string>(), hashComment: false, slashComment: false };
}

export interface CodeToken {
  text: string;
  color?: string;
}

export function tokenizeCodeLine(line: string, codeLang: string): CodeToken[] {
  if (!line) return [{ text: '' }];
  const { keywords, hashComment, slashComment } = resolveKeywordGroup(codeLang);
  if (
    keywords.size === 0 &&
    !hashComment &&
    !slashComment &&
    codeLang !== 'json' &&
    codeLang !== 'jsonc'
  ) {
    return [{ text: line }];
  }

  const out: CodeToken[] = [];
  let i = 0;
  const n = line.length;

  const pushText = (text: string, color?: string) => {
    if (!text) return;
    const prev = out[out.length - 1];
    if (prev && prev.color === color) {
      prev.text += text;
    } else {
      out.push({ text, color });
    }
  };

  while (i < n) {
    const ch = line[i];
    const next = i + 1 < n ? line[i + 1] : '';

    if ((hashComment && ch === '#') || (slashComment && ch === '/' && next === '/')) {
      pushText(line.slice(i), 'var(--dim)');
      break;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < n) {
        if (line[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      const strText = line.slice(i, j);
      const isJsonKey =
        (codeLang === 'json' || codeLang === 'jsonc') && /^\s*:/.test(line.slice(j));
      pushText(strText, isJsonKey ? 'var(--ansi4)' : 'var(--ansi2)');
      i = j;
      continue;
    }

    if (ch === '@' && /[A-Za-z_]/.test(next)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.]/.test(line[j])) j += 1;
      pushText(line.slice(i, j), 'var(--ansi6)');
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB_.]/.test(line[j])) j += 1;
      pushText(line.slice(i, j), 'var(--ansi3)');
      i = j;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      if (keywords.has(word) || (codeLang === 'sql' && keywords.has(word.toUpperCase()))) {
        pushText(word, 'var(--ansi5)');
      } else {
        pushText(word);
      }
      i = j;
      continue;
    }

    pushText(ch);
    i += 1;
  }

  return out;
}

export function renderHighlightedWithSearch(
  text: string,
  color: string | undefined,
  findTerms: string[],
  keyPrefix: string,
): React.ReactNode {
  if (!findTerms.length) {
    return color ? <span style={{ color }}>{text}</span> : text;
  }
  const segs = highlightSegments(text, findTerms);
  if (segs.length === 1 && !segs[0].match) {
    return color ? <span style={{ color }}>{text}</span> : text;
  }
  return (
    <span style={color ? { color } : undefined}>
      {segs.map((seg, idx) =>
        seg.match ? (
          <mark key={`${keyPrefix}-${idx}`} className="m-search-mark">
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={`${keyPrefix}-${idx}`}>{seg.text}</React.Fragment>
        ),
      )}
    </span>
  );
}

export interface HighlightedCodeViewerProps {
  code: string;
  filePath: string;
  lang: Lang;
  findTerms?: string[];
  testId?: string;
}

export const HighlightedCodeViewer: React.FC<HighlightedCodeViewerProps> = ({
  code,
  filePath,
  lang,
  findTerms = [],
  testId = 'doc-code-viewer',
}) => {
  const zh = lang === 'zh';
  const [wrapLines, setWrapLines] = useState(false);
  const [copied, setCopied] = useState(false);
  const codeLang = useMemo(() => quickCodeLanguageLabel(filePath), [filePath]);
  const lines = useMemo(() => code.split('\n'), [code]);

  const handleCopy = () => {
    void copyTextToClipboard(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      data-testid={testId}
      style={{
        borderRadius: 'var(--radius-lg)',
        backgroundColor: 'var(--surface)',
        border: '1px solid var(--border)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '5px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--raised)',
          fontSize: 11,
          color: 'var(--dim)',
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <span className="font-mono" style={{ fontWeight: 600, color: 'var(--muted)' }}>
            {codeLang}
          </span>
          <span className="tabular-nums">
            {zh ? `${lines.length} 行` : `${lines.length} lines`}
          </span>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            onClick={() => setWrapLines((v) => !v)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '2px 6px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: wrapLines ? 'var(--selected)' : 'transparent',
              color: wrapLines ? 'var(--accent)' : 'var(--muted)',
              fontSize: 11,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            <WrapText size={11.5} />
            <span>{zh ? '折行' : 'Wrap'}</span>
          </button>
          <button
            type="button"
            onClick={handleCopy}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '2px 6px',
              borderRadius: 'var(--radius-sm)',
              color: copied ? 'var(--done)' : 'var(--muted)',
              fontSize: 11,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
            <span>{copied ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}</span>
          </button>
        </div>
      </div>

      <div style={{ overflowX: wrapLines ? 'hidden' : 'auto', padding: '8px 0' }}>
        <table
          className="font-mono selectable-text"
          style={{
            width: '100%',
            borderCollapse: 'collapse',
            fontSize: 12,
            lineHeight: 1.55,
            color: 'var(--foreground)',
          }}
        >
          <tbody>
            {lines.map((line, idx) => {
              const tokens = tokenizeCodeLine(line, codeLang);
              return (
                <tr key={idx}>
                  <td
                    className="tabular-nums"
                    style={{
                      width: 1,
                      padding: '0 10px 0 12px',
                      textAlign: 'right',
                      color: 'var(--dim)',
                      userSelect: 'none',
                      verticalAlign: 'top',
                      opacity: 0.65,
                    }}
                  >
                    {idx + 1}
                  </td>
                  <td
                    style={{
                      padding: '0 12px 0 4px',
                      whiteSpace: wrapLines ? 'pre-wrap' : 'pre',
                      wordBreak: wrapLines ? 'break-word' : 'normal',
                      overflowWrap: wrapLines ? 'anywhere' : 'normal',
                    }}
                  >
                    {tokens.map((tok, tIdx) => (
                      <React.Fragment key={tIdx}>
                        {renderHighlightedWithSearch(
                          tok.text,
                          tok.color,
                          findTerms,
                          `l${idx}-t${tIdx}`,
                        )}
                      </React.Fragment>
                    ))}
                    {line === '' ? '\u00a0' : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
