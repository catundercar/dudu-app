import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot,
  Calendar,
  Check,
  ChevronDown,
  CircleDot,
  FolderKanban,
  Laptop,
  Search,
  Server,
  X,
} from 'lucide-react';
import {
  ACTIVE_STATUS_PRESET,
  ATTENTION_STATUS_PRESET,
  t,
  type BoardFilterFacets,
  type BoardFilterState,
  type BoardStatusFilter,
  type BoardTimeRange,
  type Lang,
} from '../../domain';
import styles from './BoardView.module.css';

type OpenPopoverKey = 'project' | 'host' | 'status' | 'agent' | 'time' | null;

export interface BoardFilterBarProps {
  lang: Lang;
  isScoped: boolean;
  filters: BoardFilterState;
  facets: BoardFilterFacets;
  matchedCount: number;
  totalCount: number;
  hasAnyFilter: boolean;
  onChangeFilters: (updater: (prev: BoardFilterState) => BoardFilterState) => void;
  onClearFilters: () => void;
}

export function statusFilterLabel(status: BoardStatusFilter, lang: Lang): string {
  switch (status) {
    case 'proposed':
      return t(lang, 'boardColProposed');
    case 'in_progress':
      return t(lang, 'boardColInProgress');
    case 'review':
      return t(lang, 'boardColReview');
    case 'blocked':
      return t(lang, 'boardColBlocked');
    case 'paused':
      return t(lang, 'boardColPaused');
    case 'done':
      return t(lang, 'boardColDone');
    case 'dropped':
      return lang === 'zh' ? '已放弃' : 'Abandoned';
    default:
      return status;
  }
}

function statusDotColor(status: BoardStatusFilter): string {
  switch (status) {
    case 'blocked':
      return 'var(--blocked)';
    case 'in_progress':
      return 'var(--working)';
    case 'review':
      return 'var(--status-review-fg)';
    case 'done':
      return 'var(--done)';
    case 'paused':
      return 'var(--muted)';
    case 'proposed':
    case 'dropped':
    default:
      return 'var(--dim)';
  }
}

function timeRangeLabel(range: BoardTimeRange, lang: Lang): string {
  switch (range) {
    case 'today':
      return t(lang, 'boardTimeToday');
    case '7d':
      return t(lang, 'boardTime7d');
    case '30d':
      return t(lang, 'boardTime30d');
    case 'all':
    default:
      return t(lang, 'boardTimeAll');
  }
}

const TIME_OPTIONS: readonly BoardTimeRange[] = ['all', 'today', '7d', '30d'] as const;

export function BoardFilterBar({
  lang,
  isScoped,
  filters,
  facets,
  matchedCount,
  totalCount,
  hasAnyFilter,
  onChangeFilters,
  onClearFilters,
}: BoardFilterBarProps) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [openMenu, setOpenMenu] = useState<OpenPopoverKey>(null);

  // Close popover on outside click or Escape
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  // Global `/` shortcut focuses search input when not typing in another field
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const toggleMenu = useCallback((key: Exclude<OpenPopoverKey, null>) => {
    setOpenMenu((prev) => (prev === key ? null : key));
  }, []);

  const toggleInArray = <T extends string>(arr: T[], val: T): T[] =>
    arr.includes(val) ? arr.filter((item) => item !== val) : [...arr, val];

  const showProjectFilter = !isScoped && facets.projects.length > 0;
  const showHostFilter = !isScoped && facets.machines.length >= 2;
  const engineOptions = facets.agents.filter((a) => a.group === 'engine');
  const modelOptions = facets.agents.filter((a) => a.group === 'model');

  const isPresetActive =
    filters.statuses.length === ACTIVE_STATUS_PRESET.length &&
    ACTIVE_STATUS_PRESET.every((s) => filters.statuses.includes(s));
  const isPresetAttention =
    filters.statuses.length === ATTENTION_STATUS_PRESET.length &&
    ATTENTION_STATUS_PRESET.every((s) => filters.statuses.includes(s));

  return (
    <div ref={barRef} className={styles.filterBar} data-testid="board-filter-bar">
      <div className={styles.filterLeft}>
        {/* 1. Keyword Search */}
        <div className={styles.filterSearchWrap}>
          <Search size={13} className={styles.filterSearchIcon} />
          <input
            ref={searchInputRef}
            type="text"
            value={filters.search}
            data-testid="board-filter-search"
            placeholder={t(lang, 'boardSearchPlaceholder')}
            aria-label={t(lang, 'boardSearchPlaceholder')}
            onChange={(e) => {
              const val = e.target.value;
              onChangeFilters((prev) => ({ ...prev, search: val }));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (filters.search) {
                  e.stopPropagation();
                  onChangeFilters((prev) => ({ ...prev, search: '' }));
                } else {
                  e.currentTarget.blur();
                }
              }
            }}
            className={styles.filterSearchInput}
          />
          {filters.search ? (
            <button
              type="button"
              data-testid="board-filter-search-clear"
              onClick={() => onChangeFilters((prev) => ({ ...prev, search: '' }))}
              className={styles.filterSearchClear}
              aria-label={t(lang, 'boardFilterClear')}
            >
              <X size={11.5} />
            </button>
          ) : (
            <kbd className={`${styles.filterKbd} font-mono`}>/</kbd>
          )}
        </div>

        {/* 2. Project Multi-select (hidden in single-project scoped board) */}
        {showProjectFilter && (
          <div className={styles.filterMenuWrap}>
            <button
              type="button"
              data-testid="board-filter-project-btn"
              aria-expanded={openMenu === 'project'}
              onClick={() => toggleMenu('project')}
              className={`${styles.filterTrigger} ${
                filters.projects.length > 0 ? styles.filterTriggerActive : ''
              }`}
            >
              <FolderKanban size={12} />
              <span>{t(lang, 'boardFilterProject')}</span>
              {filters.projects.length > 0 && (
                <span className={`${styles.filterBadge} tabular-nums`}>
                  {filters.projects.length}
                </span>
              )}
              <ChevronDown size={11.5} className={styles.filterChevron} />
            </button>

            {openMenu === 'project' && (
              <div
                className={styles.filterPopover}
                data-testid="board-filter-project-popover"
                role="menu"
              >
                {facets.projects.map((p) => {
                  const selected = filters.projects.includes(p.key);
                  return (
                    <button
                      key={p.key}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={selected}
                      data-testid={`board-filter-project-opt-${p.key}`}
                      onClick={() =>
                        onChangeFilters((prev) => ({
                          ...prev,
                          projects: toggleInArray(prev.projects, p.key),
                        }))
                      }
                      className={`${styles.filterOption} ${
                        selected ? styles.filterOptionSelected : ''
                      }`}
                    >
                      <span
                        className={styles.filterCheckBox}
                        data-checked={selected ? 'true' : 'false'}
                      >
                        {selected && <Check size={10} />}
                      </span>
                      <span
                        className={styles.filterColorDot}
                        style={{ backgroundColor: `var(--${p.colorToken})` }}
                      />
                      <span className={styles.filterOptionLabel}>{p.label}</span>
                      <span className={`${styles.filterOptionCount} tabular-nums`}>{p.count}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 3. Host / Machine Multi-select (shown only in global board with >= 2 machines) */}
        {showHostFilter && (
          <div className={styles.filterMenuWrap}>
            <button
              type="button"
              data-testid="board-filter-host-btn"
              aria-expanded={openMenu === 'host'}
              onClick={() => toggleMenu('host')}
              className={`${styles.filterTrigger} ${
                filters.machines.length > 0 ? styles.filterTriggerActive : ''
              }`}
            >
              <Server size={12} />
              <span>{t(lang, 'boardFilterHost')}</span>
              {filters.machines.length > 0 && (
                <span className={`${styles.filterBadge} tabular-nums`}>
                  {filters.machines.length}
                </span>
              )}
              <ChevronDown size={11.5} className={styles.filterChevron} />
            </button>

            {openMenu === 'host' && (
              <div
                className={styles.filterPopover}
                data-testid="board-filter-host-popover"
                role="menu"
              >
                {facets.machines.map((m) => {
                  const selected = filters.machines.includes(m.key);
                  return (
                    <button
                      key={m.key}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={selected}
                      data-testid={`board-filter-host-opt-${m.isLocal ? 'local' : m.key}`}
                      onClick={() =>
                        onChangeFilters((prev) => ({
                          ...prev,
                          machines: toggleInArray(prev.machines, m.key),
                        }))
                      }
                      className={`${styles.filterOption} ${
                        selected ? styles.filterOptionSelected : ''
                      }`}
                    >
                      <span
                        className={styles.filterCheckBox}
                        data-checked={selected ? 'true' : 'false'}
                      >
                        {selected && <Check size={10} />}
                      </span>
                      {m.isLocal ? <Laptop size={11.5} /> : <Server size={11.5} />}
                      <span
                        className={`${styles.filterOptionLabel} ${m.isLocal ? '' : 'font-mono'}`}
                      >
                        {m.label}
                      </span>
                      <span className={`${styles.filterOptionCount} tabular-nums`}>
                        {m.projectCount}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 4. Status Multi-select + Quick Presets */}
        <div className={styles.filterMenuWrap}>
          <button
            type="button"
            data-testid="board-filter-status-btn"
            aria-expanded={openMenu === 'status'}
            onClick={() => toggleMenu('status')}
            className={`${styles.filterTrigger} ${
              filters.statuses.length > 0 ? styles.filterTriggerActive : ''
            }`}
          >
            <CircleDot size={12} />
            <span>{t(lang, 'boardFilterStatus')}</span>
            {filters.statuses.length > 0 && (
              <span className={`${styles.filterBadge} tabular-nums`}>
                {filters.statuses.length}
              </span>
            )}
            <ChevronDown size={11.5} className={styles.filterChevron} />
          </button>

          {openMenu === 'status' && (
            <div
              className={styles.filterPopover}
              data-testid="board-filter-status-popover"
              role="menu"
            >
              <div className={styles.filterPresetRow}>
                <button
                  type="button"
                  data-testid="board-filter-preset-active"
                  onClick={() =>
                    onChangeFilters((prev) => ({
                      ...prev,
                      statuses: isPresetActive ? [] : [...ACTIVE_STATUS_PRESET],
                    }))
                  }
                  className={`${styles.filterPresetBtn} ${
                    isPresetActive ? styles.filterPresetBtnActive : ''
                  }`}
                >
                  {t(lang, 'boardFilterPresetActive')}
                </button>
                <button
                  type="button"
                  data-testid="board-filter-preset-attention"
                  onClick={() =>
                    onChangeFilters((prev) => ({
                      ...prev,
                      statuses: isPresetAttention ? [] : [...ATTENTION_STATUS_PRESET],
                    }))
                  }
                  className={`${styles.filterPresetBtn} ${
                    isPresetAttention ? styles.filterPresetBtnActive : ''
                  }`}
                >
                  {t(lang, 'boardFilterPresetAttention')}
                </button>
              </div>
              <div className={styles.filterDivider} />
              {facets.statuses.map((st) => {
                const selected = filters.statuses.includes(st.key);
                return (
                  <button
                    key={st.key}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={selected}
                    data-testid={`board-filter-status-opt-${st.key}`}
                    onClick={() =>
                      onChangeFilters((prev) => ({
                        ...prev,
                        statuses: toggleInArray(prev.statuses, st.key),
                      }))
                    }
                    className={`${styles.filterOption} ${
                      selected ? styles.filterOptionSelected : ''
                    }`}
                  >
                    <span
                      className={styles.filterCheckBox}
                      data-checked={selected ? 'true' : 'false'}
                    >
                      {selected && <Check size={10} />}
                    </span>
                    <span
                      className={styles.filterColorDot}
                      style={{ backgroundColor: statusDotColor(st.key) }}
                    />
                    <span className={styles.filterOptionLabel}>
                      {statusFilterLabel(st.key, lang)}
                    </span>
                    <span className={`${styles.filterOptionCount} tabular-nums`}>{st.count}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* 5. Agent / Engine & Model Multi-select */}
        <div className={styles.filterMenuWrap}>
          <button
            type="button"
            data-testid="board-filter-agent-btn"
            aria-expanded={openMenu === 'agent'}
            onClick={() => toggleMenu('agent')}
            className={`${styles.filterTrigger} ${
              filters.agents.length > 0 ? styles.filterTriggerActive : ''
            }`}
          >
            <Bot size={12} />
            <span>{t(lang, 'boardFilterAgent')}</span>
            {filters.agents.length > 0 && (
              <span className={`${styles.filterBadge} tabular-nums`}>
                {filters.agents.length}
              </span>
            )}
            <ChevronDown size={11.5} className={styles.filterChevron} />
          </button>

          {openMenu === 'agent' && (
            <div
              className={styles.filterPopover}
              data-testid="board-filter-agent-popover"
              role="menu"
            >
              {engineOptions.length === 0 && modelOptions.length === 0 ? (
                <div className={styles.filterEmptyOption}>
                  {lang === 'zh' ? '暂无可用引擎' : 'No agents found'}
                </div>
              ) : (
                <>
                  {engineOptions.length > 0 && (
                    <>
                      <div className={styles.filterGroupHeading}>
                        {t(lang, 'boardFilterEngineGroup')}
                      </div>
                      {engineOptions.map((ag) => {
                        const selected = filters.agents.includes(ag.key);
                        return (
                          <button
                            key={ag.key}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={selected}
                            data-testid={`board-filter-agent-opt-${ag.key}`}
                            onClick={() =>
                              onChangeFilters((prev) => ({
                                ...prev,
                                agents: toggleInArray(prev.agents, ag.key),
                              }))
                            }
                            className={`${styles.filterOption} ${
                              selected ? styles.filterOptionSelected : ''
                            }`}
                          >
                            <span
                              className={styles.filterCheckBox}
                              data-checked={selected ? 'true' : 'false'}
                            >
                              {selected && <Check size={10} />}
                            </span>
                            <span className={styles.filterOptionLabel}>{ag.label}</span>
                            <span className={`${styles.filterOptionCount} tabular-nums`}>
                              {ag.count}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  )}
                  {modelOptions.length > 0 && (
                    <>
                      {engineOptions.length > 0 && <div className={styles.filterDivider} />}
                      <div className={styles.filterGroupHeading}>
                        {t(lang, 'boardFilterModelGroup')}
                      </div>
                      {modelOptions.map((ag) => {
                        const selected = filters.agents.includes(ag.key);
                        return (
                          <button
                            key={ag.key}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={selected}
                            data-testid={`board-filter-agent-opt-${ag.key}`}
                            onClick={() =>
                              onChangeFilters((prev) => ({
                                ...prev,
                                agents: toggleInArray(prev.agents, ag.key),
                              }))
                            }
                            className={`${styles.filterOption} ${
                              selected ? styles.filterOptionSelected : ''
                            }`}
                          >
                            <span
                              className={styles.filterCheckBox}
                              data-checked={selected ? 'true' : 'false'}
                            >
                              {selected && <Check size={10} />}
                            </span>
                            <span className={`${styles.filterOptionLabel} font-mono`}>
                              {ag.label}
                            </span>
                            <span className={`${styles.filterOptionCount} tabular-nums`}>
                              {ag.count}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* 6. Time Range Single-select */}
        <div className={styles.filterMenuWrap}>
          <button
            type="button"
            data-testid="board-filter-time-btn"
            aria-expanded={openMenu === 'time'}
            onClick={() => toggleMenu('time')}
            className={`${styles.filterTrigger} ${
              filters.timeRange !== 'all' ? styles.filterTriggerActive : ''
            }`}
          >
            <Calendar size={12} />
            <span>
              {filters.timeRange === 'all'
                ? t(lang, 'boardFilterTime')
                : timeRangeLabel(filters.timeRange, lang)}
            </span>
            <ChevronDown size={11.5} className={styles.filterChevron} />
          </button>

          {openMenu === 'time' && (
            <div
              className={styles.filterPopover}
              data-testid="board-filter-time-popover"
              role="menu"
            >
              {TIME_OPTIONS.map((opt) => {
                const selected = filters.timeRange === opt;
                return (
                  <button
                    key={opt}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    data-testid={`board-filter-time-opt-${opt}`}
                    onClick={() => {
                      onChangeFilters((prev) => ({ ...prev, timeRange: opt }));
                      setOpenMenu(null);
                    }}
                    className={`${styles.filterOption} ${
                      selected ? styles.filterOptionSelected : ''
                    }`}
                  >
                    <span
                      className={styles.filterRadioDot}
                      data-checked={selected ? 'true' : 'false'}
                    />
                    <span className={styles.filterOptionLabel}>
                      {timeRangeLabel(opt, lang)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right: Match count + Clear all filters */}
      {hasAnyFilter && (
        <div className={styles.filterRight}>
          <span
            className={`${styles.filterMatchCount} tabular-nums`}
            data-testid="board-filter-match-count"
          >
            {t(lang, 'boardFilterMatched', matchedCount, totalCount)}
          </span>
          <button
            type="button"
            data-testid="board-filter-clear-btn"
            onClick={onClearFilters}
            className={styles.filterClearBtn}
          >
            <X size={11.5} />
            <span>{t(lang, 'boardFilterClear')}</span>
          </button>
        </div>
      )}
    </div>
  );
}
