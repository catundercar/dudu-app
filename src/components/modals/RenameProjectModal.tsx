import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Server } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord } from '../../bridge/types';
import {
  extractCommandError,
  isUnsupportedPmCommand,
  projectDisplayName,
  projectRenameArgv,
  resolveProjectSlug,
  t,
  validateProjectRename,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { Badge, Button, Input, ModalShell } from '../ui';
import styles from './RenameProjectModal.module.css';

export interface RenameProjectModalProps {
  /** Optional explicit target PM (e.g. opened locally from ProjectHeader). When omitted, reads `renameTargetPm` from AppContext. */
  pm?: PmRecord | null;
  onClose?: () => void;
}

export const RenameProjectModal: React.FC<RenameProjectModalProps> = ({
  pm: propPm,
  onClose: propOnClose,
}) => {
  const {
    renameTargetPm,
    setRenameTargetPm,
    mergedState,
    lang,
    patchPmRecord,
    refreshAll,
    refreshRemote,
  } = useApp();

  const controlled = propPm !== undefined;
  const targetPm = controlled ? propPm : renameTargetPm;

  const [value, setValue] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  const currentDisplayName = targetPm ? projectDisplayName(targetPm) || targetPm.name : '';
  const targetPmKey = targetPm?.name ?? null;
  const targetPmRef = useRef<PmRecord | null>(targetPm);
  targetPmRef.current = targetPm;

  useEffect(() => {
    const pm = targetPmRef.current;
    if (!targetPmKey || !pm) return;
    setValue(projectDisplayName(pm) || pm.name);
    setBusy(false);
    setErrorMsg('');
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [targetPmKey]);

  const handleClose = useCallback(() => {
    if (busy) return;
    if (controlled) {
      propOnClose?.();
    } else {
      setRenameTargetPm(null);
    }
  }, [busy, controlled, propOnClose, setRenameTargetPm]);

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (!targetPm || busy) return;

      const check = validateProjectRename(value, targetPm, mergedState.pms, lang);
      if (!check.ok) {
        setErrorMsg(check.error);
        return;
      }
      if (check.unchanged) {
        handleClose();
        return;
      }

      const slug = resolveProjectSlug(targetPm);
      if (!slug) {
        setErrorMsg(t(lang, 'renameEmpty'));
        return;
      }

      setBusy(true);
      setErrorMsg('');
      try {
        const res = await tauriBridge.pmExec(
          projectRenameArgv(slug, check.name),
          targetPm.machine || null,
        );
        if (res.code !== 0) {
          if (targetPm.machine && isUnsupportedPmCommand(res)) {
            setErrorMsg(t(lang, 'remoteRenameUnsupported', targetPm.machine));
          } else {
            setErrorMsg(extractCommandError(res));
          }
          setBusy(false);
          return;
        }

        let nextName = check.name;
        try {
          const parsed = JSON.parse(res.stdout || '{}') as { display_name?: string };
          if (typeof parsed.display_name === 'string' && parsed.display_name.trim()) {
            nextName = parsed.display_name.trim();
          }
        } catch {
          /* plain stdout fallback */
        }

        patchPmRecord(targetPm, { display_name: nextName });
        if (targetPm.machine) {
          await refreshRemote();
        } else {
          await refreshAll();
        }

        setBusy(false);
        if (controlled) {
          propOnClose?.();
        } else {
          setRenameTargetPm(null);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setBusy(false);
      }
    },
    [
      targetPm,
      busy,
      value,
      mergedState.pms,
      lang,
      handleClose,
      patchPmRecord,
      refreshRemote,
      refreshAll,
      controlled,
      propOnClose,
      setRenameTargetPm,
    ],
  );

  if (!targetPm) return null;

  const trimmed = value.trim();
  const canSubmit = Boolean(trimmed) && trimmed !== currentDisplayName.trim() && !busy;

  return (
    <ModalShell
      open={Boolean(targetPm)}
      onClose={handleClose}
      maxWidth={420}
      closeLabel={t(lang, 'close')}
      closeOnBackdrop={!busy}
      closeOnEsc={!busy}
      testId="rename-project-modal"
      title={
        <span className={styles.titleRow}>
          <span>{t(lang, 'renameTitle', currentDisplayName)}</span>
          {targetPm.machine ? (
            <Badge variant="muted" size="xs" mono>
              <Server size={10} aria-hidden="true" />
              <span>{targetPm.machine}</span>
            </Badge>
          ) : null}
        </span>
      }
      footer={
        <div className={styles.footerActions}>
          <Button variant="ghost" size="sm" onClick={handleClose} disabled={busy}>
            {t(lang, 'cancel')}
          </Button>
          <Button
            variant="solid"
            size="sm"
            loading={busy}
            disabled={!canSubmit}
            data-testid="rename-project-submit"
            onClick={() => {
              void handleSubmit();
            }}
          >
            {busy ? t(lang, 'savingName') : t(lang, 'saveName')}
          </Button>
        </div>
      }
    >
      <form className={styles.body} onSubmit={(e) => void handleSubmit(e)}>
        <p className={styles.hint}>{t(lang, 'renameHint')}</p>
        <Input
          ref={inputRef}
          size="md"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (errorMsg) setErrorMsg('');
          }}
          placeholder={t(lang, 'renamePlaceholder')}
          aria-label={t(lang, 'renamePlaceholder')}
          data-testid="rename-project-input"
          disabled={busy}
          error={Boolean(errorMsg)}
        />
        {errorMsg ? (
          <div role="alert" data-testid="rename-project-error" className={styles.errorBox}>
            {errorMsg}
          </div>
        ) : null}
      </form>
    </ModalShell>
  );
};

export default RenameProjectModal;
