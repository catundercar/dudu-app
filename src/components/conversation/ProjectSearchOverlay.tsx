import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  FileText,
  Hash,
  MessageSquare,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type { LedgerEvent, PmRecord, TaskRecord } from '../../bridge/types';
import {
  highlightSegments,
  type Lang,
  type LibraryFileEntry,
  type MemoryFileEntry,
  type ProjectSearchHit,
  searchProject,
  type SearchScope,
  stepSearchEscape,
  stepSearchScope,
  stepSearchSelection,
  t,
  type TimelineBlock,
} from '../../domain';
import { useApp } from '../../state/AppContext';

export interface ProjectSearchOverlayProps {
  open: boolean;
  onClose: () => void;
  pm: PmRecord;
  tasks: TaskRecord[];
  events: LedgerEvent[];
  timelineBlocks: TimelineBlock[];
  libraryDocs?: LibraryFileEntry[];
  memories?: MemoryFileEntry[];
  onJumpToConversationItem: (itemKey: string) => void;
  lang?: Lang;
}

function HighlightedText({
  text,
  terms,
}: {
  text: string;
  terms: string[];
}) {
  const segs = useMemo(() => highlightSegments(text, terms), [text, terms]);
  return (
    <>
      {segs.map((seg, idx) =>
        seg.match ? (
          <mark
            key={idx}
            style={{
              backgroundColor: 'color-mix(in srgb, var(--accent) 24%, transparent)',
              color: 'var(--foreground)',
              borderRadius: 'var(--radius-xs)',
              padding: '0 1.5px',
              fontWeight: 600,
            }}
          >
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={idx}>{seg.text}</React.Fragment>
        ),
      )}
    </>
  );
}

export const ProjectSearchOverlay: React.FC<ProjectSearchOverlayProps> = ({
  open,
  onClose,
  pm,
  tasks,
  events,
  timelineBlocks,
  libraryDocs = [],
  memories = [],
  onJumpToConversationItem,
  lang: langProp,
}) => {
  const app = useApp();
  const lang = langProp ?? app.lang;

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const [query, setQuery] = useState<string>('');
  const [scope, setScope] = useState<SearchScope>('all');
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [selectedKey, setSelectedKey] = useState<string>('');

  useEffect(() => {
    if (open) {
      setSelectedIndex(0);
      setSelectedKey('');
      const id = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
      return () => window.cancelAnimationFrame(id);
    }
  }, [open]);

  const result = useMemo(
    () =>
      searchProject(query, scope, {
        tasks,
        events,
        timelineBlocks,
        libraryDocs,
        memories,
        pm,
        lang,
      }),
    [query, scope, tasks, events, timelineBlocks, libraryDocs, memories, pm, lang],
  );

  // Keep selection clamped to current flat list
  useEffect(() => {
    if (!result.flat.length) {
      setSelectedIndex(0);
      setSelectedKey('');
      return;
    }
    const existingIdx = selectedKey
      ? result.flat.findIndex((item) => item.key === selectedKey)
      : -1;
    if (existingIdx >= 0) {
      setSelectedIndex(existingIdx);
    } else {
      setSelectedIndex(0);
      setSelectedKey(result.flat[0]?.key || '');
    }
  }, [result.flat, selectedKey]);

  // Keep active row visible when navigating with ArrowUp / ArrowDown
  useEffect(() => {
    const container = listRef.current;
    if (!container || !selectedKey) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(selectedKey)
        : selectedKey.replace(/"/g, '\\"');
    const row = container.querySelector<HTMLElement>(`[data-search-key="${escaped}"]`);
    if (row && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedKey]);

  const activateHit = useCallback(
    (hit: ProjectSearchHit | undefined) => {
      if (!hit) return;

      if (hit.kind === 'more') {
        setScope(hit.scope);
        setSelectedIndex(0);
        setSelectedKey('');
        inputRef.current?.focus();
        return;
      }

      if (hit.kind === 'thread') {
        onClose();
        app.openThreadInPanel(hit.task, { title: hit.title });
        return;
      }

      if (hit.kind === 'message') {
        onClose();
        onJumpToConversationItem(hit.itemKey);
        return;
      }

      if (hit.kind === 'decisionEvent') {
        onClose();
        if (hit.itemKey) {
          onJumpToConversationItem(hit.itemKey);
        }
        return;
      }

      if (hit.kind === 'memory') {
        onClose();
        const root = hit.root || 'memory';
        const path = hit.path || '';
        app.openDocInPanel({
          kind: 'memory',
          id: `${root}/${path}`,
          title: hit.title,
          payload: { root, path },
        });
        return;
      }

      if (hit.kind === 'library') {
        onClose();
        app.openDocInPanel({
          kind: 'doc',
          id: `${hit.root}/${hit.path}`,
          title: hit.title,
          payload: { root: hit.root, path: hit.path },
        });
      }
    },
    [onClose, app, onJumpToConversationItem],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.nativeEvent.isComposing) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = stepSearchSelection(result.flat, selectedIndex, selectedKey, 1);
        setSelectedIndex(next.index);
        setSelectedKey(next.key);
        return;
      }

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const next = stepSearchSelection(result.flat, selectedIndex, selectedKey, -1);
        setSelectedIndex(next.index);
        setSelectedKey(next.key);
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        const nextScope = stepSearchScope(scope, result.scopes, e.shiftKey ? -1 : 1);
        setScope(nextScope);
        setSelectedIndex(0);
        setSelectedKey('');
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        const target = result.flat[selectedIndex] ?? result.flat[0];
        activateHit(target);
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        const esc = stepSearchEscape({ query, scope });
        if (esc.action === 'clear') {
          setQuery('');
        } else if (esc.action === 'resetScope') {
          setScope('all');
        } else {
          onClose();
        }
      }
    },
    [result.flat, result.scopes, selectedIndex, selectedKey, scope, query, activateHit, onClose],
  );

  if (!open) return null;

  return (
    <div
      data-testid="project-search-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 120,
        backgroundColor: 'var(--scrim-soft)',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'flex-start',
        paddingTop: '11vh',
        paddingLeft: 16,
        paddingRight: 16,
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t(lang, 'searchProject')}
        className="animate-fade-in"
        style={{
          width: '100%',
          maxWidth: 620,
          maxHeight: '72vh',
          borderRadius: 'var(--radius-modal)',
          backgroundColor: 'var(--background)',
          border: '1px solid var(--border)',
          boxShadow: 'var(--shadow-float)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        {/* Search Input Row */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            height: 48,
            padding: '0 14px',
            borderBottom: '1px solid var(--border-subtle)',
            flexShrink: 0,
          }}
        >
          <Search size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            data-testid="project-search-input"
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
              setSelectedKey('');
            }}
            placeholder={t(lang, 'searchProjectPlaceholder')}
            style={{
              flex: 1,
              minWidth: 0,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: 'var(--foreground)',
              fontSize: 14,
            }}
          />
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              style={{
                width: 22,
                height: 22,
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--muted)',
              }}
            >
              <X size={13.5} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            title={t(lang, 'searchCloseTip')}
            className="font-mono"
            style={{
              padding: '2px 6px',
              borderRadius: 'var(--radius-sm)',
              fontSize: 10.5,
              color: 'var(--dim)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            Esc
          </button>
        </div>

        {/* Scope Tabs (`All | Threads | Messages | Decisions | Library`) */}
        <div
          role="tablist"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '7px 12px',
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--surface)',
            flexShrink: 0,
            overflowX: 'auto',
          }}
        >
          {result.scopes.map((sc) => {
            const isActive = sc.id === result.activeScope;
            return (
              <button
                key={sc.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => {
                  setScope(sc.id);
                  setSelectedIndex(0);
                  setSelectedKey('');
                  inputRef.current?.focus();
                }}
                className="transition-craft"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  height: 26,
                  padding: '0 10px',
                  borderRadius: 'var(--radius-md)',
                  fontSize: 12,
                  fontWeight: isActive ? 600 : 400,
                  color: isActive ? 'var(--foreground)' : 'var(--muted)',
                  backgroundColor: isActive ? 'var(--raised)' : 'transparent',
                  whiteSpace: 'nowrap',
                }}
              >
                <span>{sc.label}</span>
                {sc.count > 0 ? (
                  <span
                    className="tabular-nums"
                    style={{
                      fontSize: 10.5,
                      color: isActive ? 'var(--accent)' : 'var(--dim)',
                    }}
                  >
                    {sc.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* Grouped Results List */}
        <div
          ref={listRef}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: '8px 8px 10px',
          }}
        >
          {result.groups.length === 0 ? (
            <div
              style={{
                padding: '34px 16px',
                textAlign: 'center',
                fontSize: 12.5,
                color: 'var(--muted)',
              }}
            >
              {result.terms.length > 0
                ? t(lang, 'searchNoMatches')
                : t(lang, 'searchEmptyHint')}
            </div>
          ) : (
            result.groups.map((group) => (
              <div key={group.id} style={{ marginBottom: 10 }}>
                <div
                  style={{
                    padding: '4px 10px 5px',
                    fontSize: 11,
                    fontWeight: 600,
                    color: 'var(--dim)',
                    letterSpacing: '0.02em',
                    textTransform: 'uppercase',
                  }}
                >
                  {group.title}
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {group.items.map((hit, localIdx) => {
                    const flatIdx = group.startIndex + localIdx;
                    const isSelected = flatIdx === selectedIndex;
                    return (
                      <SearchResultRow
                        key={hit.key}
                        hit={hit}
                        terms={result.terms}
                        selected={isSelected}
                        lang={lang}
                        onHover={() => {
                          setSelectedIndex(flatIdx);
                          setSelectedKey(hit.key);
                        }}
                        onSelect={() => activateHit(hit)}
                      />
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Navigation Hint Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            height: 30,
            padding: '0 14px',
            borderTop: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--surface)',
            fontSize: 11,
            color: 'var(--dim)',
            flexShrink: 0,
          }}
        >
          <span>{t(lang, 'searchNavHint')}</span>
        </div>
      </div>
    </div>
  );
};

function SearchResultRow({
  hit,
  terms,
  selected,
  lang,
  onHover,
  onSelect,
}: {
  hit: ProjectSearchHit;
  terms: string[];
  selected: boolean;
  lang: Lang;
  onHover: () => void;
  onSelect: () => void;
}) {
  if (hit.kind === 'more') {
    return (
      <button
        type="button"
        data-search-key={hit.key}
        onMouseEnter={onHover}
        onClick={onSelect}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 10px',
          borderRadius: 'var(--radius-lg)',
          backgroundColor: selected ? 'var(--selected)' : 'transparent',
          color: 'var(--accent)',
          fontSize: 12,
          fontWeight: 500,
        }}
      >
        <span>{t(lang, 'searchShowAll', hit.total)}</span>
        <ChevronRight size={13} />
      </button>
    );
  }

  let icon: React.ReactNode = <FileText size={14} />;
  let primaryTitle = '';
  let badge = '';
  let rightMeta = '';
  let snippet = '';

  if (hit.kind === 'thread') {
    icon = <Hash size={14} style={{ color: 'var(--accent)' }} />;
    primaryTitle = hit.title;
    badge = hit.numTag;
    rightMeta = [hit.statusText, hit.ageText].filter(Boolean).join(' · ');
    snippet = hit.snippet;
  } else if (hit.kind === 'message') {
    icon = <MessageSquare size={14} style={{ color: 'var(--muted)' }} />;
    primaryTitle = hit.speaker;
    rightMeta = hit.timeLabel;
    snippet = hit.snippet;
  } else if (hit.kind === 'memory' || hit.kind === 'decisionEvent') {
    icon =
      hit.kind === 'decisionEvent' ? (
        <CheckCircle2 size={14} style={{ color: 'var(--done)' }} />
      ) : (
        <Sparkles size={14} style={{ color: 'var(--ansi5)' }} />
      );
    primaryTitle = hit.title;
    rightMeta = [hit.typeLabel, hit.modified].filter(Boolean).join(' · ');
    snippet = hit.desc;
  } else if (hit.kind === 'library') {
    icon = <FileText size={14} style={{ color: 'var(--accent)' }} />;
    primaryTitle = hit.title;
    rightMeta = [hit.kindLabel, hit.modified].filter(Boolean).join(' · ');
    snippet = hit.desc;
  }

  return (
    <button
      type="button"
      data-search-key={hit.key}
      onMouseEnter={onHover}
      onClick={onSelect}
      style={{
        width: '100%',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 9,
        padding: '7px 10px',
        borderRadius: 'var(--radius-lg)',
        backgroundColor: selected ? 'var(--selected)' : 'transparent',
        textAlign: 'left',
      }}
    >
      <span style={{ marginTop: 2, flexShrink: 0, display: 'inline-flex' }}>{icon}</span>

      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
          }}
        >
          {badge ? (
            <span
              className="font-mono tabular-nums"
              style={{
                fontSize: 11.5,
                fontWeight: 600,
                color: 'var(--accent)',
                flexShrink: 0,
              }}
            >
              <HighlightedText text={badge} terms={terms} />
            </span>
          ) : null}

          <span
            style={{
              fontSize: 13,
              fontWeight: 500,
              color: 'var(--foreground)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              flex: 1,
              minWidth: 0,
            }}
          >
            <HighlightedText text={primaryTitle} terms={terms} />
          </span>

          {rightMeta ? (
            <span
              className="tabular-nums"
              style={{
                fontSize: 11,
                color: 'var(--dim)',
                flexShrink: 0,
                whiteSpace: 'nowrap',
              }}
            >
              {rightMeta}
            </span>
          ) : null}
        </div>

        {snippet ? (
          <div
            style={{
              fontSize: 12,
              color: 'var(--muted)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            <HighlightedText text={snippet} terms={terms} />
          </div>
        ) : null}
      </div>
    </button>
  );
};

export default ProjectSearchOverlay;
