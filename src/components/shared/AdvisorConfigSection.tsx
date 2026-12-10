import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, ChevronDown, Compass, Minus, Plus, RotateCcw } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type {
  AdvisorConfig,
  AdvisorConfigResponse,
  PmAdvisorState,
  PmRecord,
  ProfileSummary,
} from '../../bridge/types';
import {
  type AdvisorScope,
  advisorResponseToPmState,
  buildAdviseConfigArgv,
  buildAdviseConfigShowArgv,
  extractCommandError,
  formatProfileMetadata,
  isProjectExplicitlyDisabled,
  isUnsupportedAdviseConfig,
  type Lang,
  ADVISOR_PROFILE_INHERIT as VALUE_INHERIT,
  ADVISOR_PROFILE_OFF as VALUE_OFF,
  MAX_ADVISOR_MAX_CALLS,
  MIN_ADVISOR_MAX_CALLS,
  normalizeAdvisorConfig,
  normalizePmAdvisorState,
  normalizeProfileSummaries,
  parseAdviseConfigResponse,
  recomputePmAdvisorWithGlobal,
  resolveProjectSlug,
  t,
} from '../../domain';
import { Badge, Button, SegmentedControl, type SegmentedOption } from '../ui';
import styles from './AdvisorConfigSection.module.css';

export interface AdvisorConfigSectionProps {
  pm: PmRecord | null;
  projectSlug?: string;
  globalAdvisor?: AdvisorConfig | null;
  profiles?: ProfileSummary[];
  lang: Lang;
  variant: 'desktop' | 'mobile';
  highlighted?: boolean;
  focusSelectNonce?: number;
  onRefreshState?: () => Promise<void> | void;
  onPatchedPmAdvisor?: (next: PmAdvisorState) => void;
}

export const AdvisorConfigSection: React.FC<AdvisorConfigSectionProps> = ({
  pm,
  projectSlug,
  globalAdvisor,
  profiles = [],
  lang,
  variant,
  highlighted = false,
  focusSelectNonce = 0,
  onRefreshState,
  onPatchedPmAdvisor,
}) => {
  const hasProject = Boolean(pm);
  const resolvedSlug = useMemo(
    () => (projectSlug?.trim() || (pm ? resolveProjectSlug(pm) : '')),
    [projectSlug, pm],
  );
  const machine = pm?.machine?.trim() || null;

  const [scope, setScope] = useState<AdvisorScope>(hasProject ? 'project' : 'global');
  const [liveConfig, setLiveConfig] = useState<AdvisorConfigResponse | null>(null);
  const [hydratedProfiles, setHydratedProfiles] = useState<ProfileSummary[]>([]);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [activeOption, setActiveOption] = useState<number | null>(null);
  const listId = React.useId();
  useEffect(() => {
    if (activeOption !== null) document.getElementById(`${listId}-${activeOption}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeOption, listId]);
  const mountedRef = useRef(true);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setScope(pm ? 'project' : 'global');
    setLiveConfig(null);
    setError(null);
    setSavedFlash(false);
  }, [pm?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  // Clear local optimistic cache whenever authoritative state updates externally
  useEffect(() => {
    setLiveConfig(null);
  }, [
    pm?.advisor?.profile,
    pm?.advisor?.max_calls,
    pm?.advisor?.source,
    pm?.advisor?.override?.profile,
    pm?.advisor?.override?.max_calls,
    globalAdvisor?.profile,
    globalAdvisor?.max_calls,
  ]);

  // Focus profile select when opened via `/advisor`
  useEffect(() => {
    if (!focusSelectNonce) return;
    setScope(pm ? 'project' : 'global');
    const raf = window.requestAnimationFrame(() => {
      (triggerRef.current ?? selectRef.current)?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [focusSelectNonce, pm]);

  useEffect(() => {
    setHydratedProfiles([]);
  }, [machine]);

  // Silently hydrate available profiles (and live advisor config) when state snapshot hasn't provided them yet
  const propProfiles = useMemo(() => normalizeProfileSummaries(profiles), [profiles]);
  useEffect(() => {
    if (propProfiles.length > 0) return;
    if (!tauriBridge.isTauri() && !tauriBridge.isRemoteModeActive()) return;
    let cancelled = false;
    void (async () => {
      try {
        let res = await tauriBridge.pmExec(
          buildAdviseConfigShowArgv({ projectSlug: resolvedSlug || undefined, machine }),
          machine,
          pm?.repo || null,
        );
        if (cancelled || !mountedRef.current) return;
        if (res.code !== 0 && resolvedSlug && !isUnsupportedAdviseConfig(res)) {
          res = await tauriBridge.pmExec(
            buildAdviseConfigShowArgv({ machine }),
            machine,
            pm?.repo || null,
          );
          if (cancelled || !mountedRef.current) return;
        }
        if (res.code !== 0) return;
        const parsed = parseAdviseConfigResponse(res.stdout);
        if (parsed) {
          setLiveConfig(parsed);
          if (parsed.available_profiles.length > 0) {
            setHydratedProfiles(parsed.available_profiles);
          }
        }
      } catch {
        /* ignore optional hydration error */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [propProfiles.length, resolvedSlug, machine, pm?.repo]);

  const effectiveGlobal = useMemo(
    () => (liveConfig ? liveConfig.global : normalizeAdvisorConfig(globalAdvisor)),
    [liveConfig, globalAdvisor],
  );

  const effectivePmState = useMemo(
    () =>
      liveConfig
        ? advisorResponseToPmState(liveConfig)
        : normalizePmAdvisorState(pm?.advisor, effectiveGlobal),
    [liveConfig, pm?.advisor, effectiveGlobal],
  );

  const availableProfiles = useMemo<ProfileSummary[]>(() => {
    const base = liveConfig?.available_profiles?.length
      ? liveConfig.available_profiles
      : propProfiles.length > 0
        ? propProfiles
        : hydratedProfiles;
    const knownNames = new Set(base.map((p) => p.name));
    const extras: ProfileSummary[] = [];
    for (const candidate of [
      effectivePmState.profile,
      effectivePmState.override?.profile ?? '',
      effectiveGlobal.profile,
    ]) {
      const clean = String(candidate || '').trim();
      if (clean && !knownNames.has(clean)) {
        knownNames.add(clean);
        extras.push({ name: clean, kind: '', model: '', effort: '' });
      }
    }
    return [...base, ...extras];
  }, [liveConfig, propProfiles, hydratedProfiles, effectivePmState, effectiveGlobal]);

  const initialProfileSelection = useMemo(() => {
    if (scope === 'project' && hasProject) {
      const ov = effectivePmState.override;
      if (!ov || ov.profile === null) return VALUE_INHERIT;
      return ov.profile === '' ? VALUE_OFF : ov.profile;
    }
    return effectiveGlobal.profile ? effectiveGlobal.profile : VALUE_OFF;
  }, [scope, hasProject, effectivePmState.override, effectiveGlobal.profile]);

  const initialMaxCalls = useMemo(() => {
    if (scope === 'project' && hasProject) {
      return effectivePmState.override?.max_calls ?? effectivePmState.max_calls ?? effectiveGlobal.max_calls;
    }
    return effectiveGlobal.max_calls;
  }, [scope, hasProject, effectivePmState.override?.max_calls, effectivePmState.max_calls, effectiveGlobal.max_calls]);

  const [selectedProfile, setSelectedProfile] = useState<string>(initialProfileSelection);
  const [maxCalls, setMaxCalls] = useState<number>(initialMaxCalls);

  useEffect(() => {
    setSelectedProfile(initialProfileSelection);
    setMaxCalls(initialMaxCalls);
  }, [initialProfileSelection, initialMaxCalls]);

  const isDirty = selectedProfile !== initialProfileSelection || maxCalls !== initialMaxCalls;
  const hasProjectOverride = hasProject && effectivePmState.override !== null;

  const flashSaved = useCallback(() => {
    setSavedFlash(true);
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setSavedFlash(false);
    }, 2200);
  }, []);

  const applySuccessResponse = useCallback(
    async (stdout: string, savedScope: AdvisorScope) => {
      const parsed = parseAdviseConfigResponse(stdout);
      if (parsed && mountedRef.current) {
        if (parsed.available_profiles.length > 0) {
          setHydratedProfiles(parsed.available_profiles);
        }
        if (savedScope === 'project') {
          setLiveConfig(parsed);
          if (pm) {
            onPatchedPmAdvisor?.(advisorResponseToPmState(parsed));
          }
        } else {
          // Global-only `pm.py advise config` returns `project: null`; never clobber an existing
          // per-project override on `pm.advisor` — recompute locally while letting refresh sync.
          const existingOverride = effectivePmState.override;
          const nextPmState = recomputePmAdvisorWithGlobal(existingOverride, parsed.global);
          setLiveConfig({
            global: parsed.global,
            project: nextPmState.override,
            effective: {
              profile: nextPmState.profile,
              max_calls: nextPmState.max_calls,
              source: nextPmState.source,
            },
            available_profiles: parsed.available_profiles,
          });
          if (pm && !existingOverride) {
            onPatchedPmAdvisor?.(nextPmState);
          }
        }
      }
      await onRefreshState?.();
      if (mountedRef.current) {
        flashSaved();
      }
    },
    [pm, effectivePmState.override, onPatchedPmAdvisor, onRefreshState, flashSaved],
  );

  const handleSave = useCallback(async () => {
    if (saving || !isDirty) return;
    setSaving(true);
    setError(null);
    setSavedFlash(false);

    try {
      let lastRes: { code: number; stdout: string; stderr: string };

      if (scope === 'project' && hasProject && resolvedSlug) {
        if (selectedProfile === VALUE_INHERIT) {
          if (maxCalls === effectiveGlobal.max_calls) {
            lastRes = await tauriBridge.pmExec(
              buildAdviseConfigArgv({
                scope: 'project',
                projectSlug: resolvedSlug,
                machine,
                clear: true,
                json: true,
              }),
              machine,
              pm?.repo || null,
            );
          } else {
            // If project previously overrode profile, clear first so profile returns to global inheritance
            if (effectivePmState.override && effectivePmState.override.profile !== null) {
              const clearRes = await tauriBridge.pmExec(
                buildAdviseConfigArgv({
                  scope: 'project',
                  projectSlug: resolvedSlug,
                  machine,
                  clear: true,
                  json: true,
                }),
                machine,
                pm?.repo || null,
              );
              if (clearRes.code !== 0) {
                throw new Error(
                  isUnsupportedAdviseConfig(clearRes)
                    ? t(lang, 'advisorUnsupported')
                    : extractCommandError(clearRes, t(lang, 'advisorSaveFailed')),
                );
              }
            }
            lastRes = await tauriBridge.pmExec(
              buildAdviseConfigArgv({
                scope: 'project',
                projectSlug: resolvedSlug,
                machine,
                maxCalls,
                json: true,
              }),
              machine,
              pm?.repo || null,
            );
          }
        } else {
          const maxCallsChanged = maxCalls !== initialMaxCalls;
          const shouldSendMaxCalls =
            maxCallsChanged || effectivePmState.override?.max_calls != null;
          lastRes = await tauriBridge.pmExec(
            buildAdviseConfigArgv({
              scope: 'project',
              projectSlug: resolvedSlug,
              machine,
              profile: selectedProfile,
              previousMaxCalls: initialMaxCalls,
              maxCalls: shouldSendMaxCalls ? maxCalls : undefined,
              json: true,
            }),
            machine,
            pm?.repo || null,
          );
        }
      } else {
        lastRes = await tauriBridge.pmExec(
          buildAdviseConfigArgv({
            scope: 'global',
            machine,
            profile: selectedProfile,
            previousMaxCalls: initialMaxCalls,
            maxCalls,
            json: true,
          }),
          machine,
          pm?.repo || null,
        );
      }

      if (lastRes.code !== 0) {
        if (mountedRef.current) {
          setError(
            isUnsupportedAdviseConfig(lastRes)
              ? t(lang, 'advisorUnsupported')
              : extractCommandError(lastRes, t(lang, 'advisorSaveFailed')),
          );
        }
        return;
      }

      await applySuccessResponse(lastRes.stdout, scope === 'project' && hasProject ? 'project' : 'global');
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, [
    saving,
    isDirty,
    scope,
    hasProject,
    resolvedSlug,
    selectedProfile,
    maxCalls,
    effectiveGlobal.max_calls,
    effectivePmState.override,
    initialMaxCalls,
    machine,
    pm?.repo,
    lang,
    applySuccessResponse,
  ]);

  const handleResetToGlobal = useCallback(async () => {
    if (saving || !hasProject || !resolvedSlug) return;
    setSaving(true);
    setError(null);
    setSavedFlash(false);

    try {
      const res = await tauriBridge.pmExec(
        buildAdviseConfigArgv({
          scope: 'project',
          projectSlug: resolvedSlug,
          machine,
          clear: true,
          json: true,
        }),
        machine,
        pm?.repo || null,
      );

      if (res.code !== 0) {
        if (mountedRef.current) {
          setError(
            isUnsupportedAdviseConfig(res)
              ? t(lang, 'advisorUnsupported')
              : extractCommandError(res, t(lang, 'advisorSaveFailed')),
          );
        }
        return;
      }

      await applySuccessResponse(res.stdout, 'project');
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }, [saving, hasProject, resolvedSlug, machine, pm?.repo, lang, applySuccessResponse]);

  const scopeOptions = useMemo<SegmentedOption<AdvisorScope>[]>(() => {
    const globalLabel = machine
      ? t(lang, 'advisorScopeGlobalMachine', machine)
      : t(lang, 'advisorScopeGlobal');
    if (!hasProject) {
      return [{ id: 'global', label: globalLabel, testId: 'advisor-scope-global' }];
    }
    return [
      { id: 'project', label: t(lang, 'advisorScopeProject'), testId: 'advisor-scope-project' },
      { id: 'global', label: globalLabel, testId: 'advisor-scope-global' },
    ];
  }, [hasProject, lang, machine]);

  const isExplicitlyDisabled = hasProject && isProjectExplicitlyDisabled(effectivePmState);
  const isAdvisorOff = !effectivePmState.profile && !isExplicitlyDisabled;

  const effectiveSummary = useMemo(() => {
    if (effectivePmState.profile) {
      return `${effectivePmState.profile} · ${effectivePmState.max_calls}x`;
    }
    if (isExplicitlyDisabled) {
      return t(lang, 'advisorDisabledProject');
    }
    return t(lang, 'advisorOff');
  }, [effectivePmState, isExplicitlyDisabled, lang]);

  const sourceBadge = useMemo(() => {
    if (effectivePmState.source === 'project') {
      return { text: t(lang, 'advisorSourceProject'), variant: 'accent' as const };
    }
    if (effectivePmState.source === 'global') {
      return { text: t(lang, 'advisorSourceGlobal'), variant: 'neutral' as const };
    }
    if (isExplicitlyDisabled) {
      return { text: t(lang, 'advisorSourceProject'), variant: 'blocked' as const };
    }
    return { text: t(lang, 'advisorSourceNone'), variant: 'muted' as const };
  }, [effectivePmState, isExplicitlyDisabled, lang]);

  const globalProfileDisplay = effectiveGlobal.profile || t(lang, 'advisorOff');

  const options = [
    ...(scope === 'project' && hasProject ? [
      { value: VALUE_INHERIT, label: t(lang, 'advisorInheritGlobal', globalProfileDisplay), detail: '' },
      { value: VALUE_OFF, label: t(lang, 'advisorDisableProject'), detail: '' },
    ] : [{ value: VALUE_OFF, label: t(lang, 'advisorDisableGlobal'), detail: '' }]),
    ...availableProfiles.map(profile => ({
      value: profile.name,
      label: profile.name,
      detail: formatProfileMetadata(profile),
    })),
  ];
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === selectedProfile));
  const selectProfile = (value: string) => {
    setSelectedProfile(value);
    setError(null);
    setSavedFlash(false);
    setActiveOption(null);
  };

  return (
    <section
      data-testid={variant === 'mobile' ? 'mobile-advisor-config' : 'desktop-advisor-config'}
      className={[
        styles.section,
        variant === 'mobile' ? styles.mobile : styles.desktop,
        highlighted ? styles.highlighted : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* Header: Advisor Title + Effective Status & Source Badge */}
      <div className={styles.headerRow}>
        <div className={styles.titleWrap}>
          <Compass size={variant === 'mobile' ? 15 : 13.5} className={styles.titleIcon} />
          <span className={styles.title}>{t(lang, 'advisorTitle')}</span>
        </div>

        <div className={styles.statusCluster}>
          {!isAdvisorOff && (
            <span
              data-testid="advisor-effective-summary"
              className={[
                styles.effectiveLabel,
                !effectivePmState.profile ? styles.effectiveOff : '',
              ]
                .filter(Boolean)
                .join(' ')}
              title={effectiveSummary}
            >
              {effectiveSummary}
            </span>
          )}
          <Badge variant={sourceBadge.variant} size="xs" data-testid="advisor-source-badge">
            {sourceBadge.text}
          </Badge>
        </div>
      </div>

      {/* Scope Switcher: Project vs Global */}
      {hasProject && (
        <SegmentedControl<AdvisorScope>
          options={scopeOptions}
          value={scope}
          onChange={(next) => {
            setScope(next);
            setError(null);
            setSavedFlash(false);
          }}
          fullWidth
          ariaLabel={t(lang, 'advisorTitle')}
        />
      )}

      {/* Profile Selector */}
      <div className={styles.fieldGroup}>
        <label htmlFor={`advisor-profile-select-${variant}`} className={styles.label}>
          {t(lang, 'advisorProfileLabel')}
        </label>
        {variant === 'desktop' ? (
          <>
            <button
              ref={triggerRef}
              type="button"
              id={`advisor-profile-select-${variant}`}
              data-testid="advisor-profile-select"
              role="combobox"
              aria-controls={listId}
              aria-expanded={activeOption !== null}
              aria-activedescendant={activeOption === null ? undefined : `${listId}-${activeOption}`}
              disabled={saving}
              className={`${styles.select} ${styles.trigger}`}
              onClick={event => {
                event.currentTarget.focus();
                setActiveOption(activeOption === null ? selectedIndex : null);
              }}
              onBlur={() => setActiveOption(null)}
              onKeyDown={event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  setActiveOption(activeOption === null ? selectedIndex : Math.max(0,
                    Math.min(options.length - 1, activeOption + (event.key === 'ArrowDown' ? 1 : -1))));
                } else if (activeOption !== null) {
                  if (event.key === 'Escape') {
                    event.stopPropagation();
                    setActiveOption(null);
                  } else if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    if (options[activeOption]) selectProfile(options[activeOption].value);
                  } else if (event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    setActiveOption(event.key === 'Home' ? 0 : options.length - 1);
                  }
                }
              }}
            >
              <span>{options[selectedIndex].label}</span>
              <ChevronDown size={13} />
            </button>
            {activeOption !== null && (
              <div id={listId} role="listbox" aria-label={t(lang, 'advisorProfileLabel')} className={styles.listbox}>
                {options.map((option, i) => (
                  <div key={option.value} id={`${listId}-${i}`} role="option"
                    aria-selected={option.value === selectedProfile} data-active={activeOption === i}
                    title={[option.label, option.detail].filter(Boolean).join(' — ')}
                    className={styles.option}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => selectProfile(option.value)}>
                    <span>{option.label}</span>
                    <small>{option.detail}</small>
                    {option.value === selectedProfile && <Check size={12} aria-hidden="true" />}
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <select ref={selectRef} id={`advisor-profile-select-${variant}`} data-testid="advisor-profile-select"
            value={selectedProfile} disabled={saving} onChange={e => selectProfile(e.target.value)} className={styles.select}>
            {options.map(option => (
              <option key={option.value} value={option.value}>
                {[option.label, option.detail].filter(Boolean).join(' — ')}
              </option>
            ))}
          </select>
        )}
      </div>

      {/* Max Calls Stepper */}
      <div className={styles.fieldRow}>
        <span className={styles.label}>{t(lang, 'advisorMaxCallsLabel')}</span>
        <div className={styles.stepper}>
          <button
            type="button"
            data-testid="advisor-max-calls-dec"
            disabled={saving || maxCalls <= MIN_ADVISOR_MAX_CALLS}
            aria-label="Decrease max calls"
            className={styles.stepBtn}
            onClick={() => {
              setMaxCalls((v) => Math.max(MIN_ADVISOR_MAX_CALLS, v - 1));
              setError(null);
              setSavedFlash(false);
            }}
          >
            <Minus size={variant === 'mobile' ? 14 : 12} />
          </button>
          <span data-testid="advisor-max-calls-value" className={`${styles.stepValue} tabular-nums`}>
            {maxCalls}
          </span>
          <button
            type="button"
            data-testid="advisor-max-calls-inc"
            disabled={saving || maxCalls >= MAX_ADVISOR_MAX_CALLS}
            aria-label="Increase max calls"
            className={styles.stepBtn}
            onClick={() => {
              setMaxCalls((v) => Math.min(MAX_ADVISOR_MAX_CALLS, v + 1));
              setError(null);
              setSavedFlash(false);
            }}
          >
            <Plus size={variant === 'mobile' ? 14 : 12} />
          </button>
        </div>
      </div>

      {/* Error Message */}
      {error && (
        <div role="alert" data-testid="advisor-error" className={styles.errorBox}>
          <AlertCircle size={13.5} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{error}</span>
        </div>
      )}

      {/* Actions: Reset to Global + Saved Flash + Save */}
      <div className={styles.actionsRow}>
        <div className={styles.actionsLeft}>
          {scope === 'project' && hasProjectOverride && (
            <Button
              variant="ghost"
              size={variant === 'mobile' ? 'sm' : 'xs'}
              disabled={saving}
              data-testid="advisor-reset-btn"
              leftIcon={<RotateCcw size={11.5} />}
              className={variant === 'mobile' ? styles.mobileActionBtn : undefined}
              onClick={() => void handleResetToGlobal()}
            >
              {t(lang, 'advisorResetGlobal')}
            </Button>
          )}
          {savedFlash && !error && (
            <span data-testid="advisor-saved-badge" className={styles.savedTag}>
              <Check size={12} />
              <span>{t(lang, 'advisorSaved')}</span>
            </span>
          )}
        </div>

        <div className={styles.actionsRight}>
          <Button
            variant="solid"
            size={variant === 'mobile' ? 'sm' : 'xs'}
            loading={saving}
            disabled={!isDirty || saving}
            data-testid="advisor-save-btn"
            className={variant === 'mobile' ? styles.mobileActionBtn : undefined}
            onClick={() => void handleSave()}
          >
            {saving ? t(lang, 'advisorSaving') : t(lang, 'advisorSave')}
          </Button>
        </div>
      </div>
    </section>
  );
};

export default AdvisorConfigSection;
